package reconciliation

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
)

const sourceKind = "reconciliation_source"
const runKind = "reconciliation_run"
const maxRecords = 10000

// Error 携带稳定可国际化错误码，禁止把上游正文、URL 凭据或数据库错误传给客户端。
type Error struct {
	Code   string
	Status int
}

// Error 返回稳定错误码供日志和 HTTP 适配器处理，不返回秘密。
func (e *Error) Error() string { return e.Code }

// failure 构造对账专用错误；内部边界调用，无外部副作用。
func failure(code string, status int) error {
	return &Error{Code: "reconciliation_" + code, Status: status}
}

// Service 将账单连接器、持久化和本地账单读取组合；Key 是进程管理密钥，仅用于派生加密密钥。
type Service struct {
	// Actor 是请求内冻结的已鉴权身份；后台采集留空时审计记为 system，不能由 JSON 输入赋值。
	Actor            ResolutionActor
	Store            Store
	Key              string
	Client           *http.Client
	ReadLocal        LocalReader
	ResolveSuppliers func(context.Context, []string) ([]string, error)
}

// decode 将持久化 JSON 对象解码为类型；用于读取可信存储，错误不能被忽略为空成功。
func decode(row map[string]any, out any) error {
	b, e := json.Marshal(row)
	if e != nil {
		return failure("storage", 500)
	}
	if json.Unmarshal(b, out) != nil {
		return failure("storage", 500)
	}
	return nil
}

// encode 编码 JSON 对象以单次数据库写入保存，调用方只能传入本模块定义对象。
func encode(v any) (string, error) {
	b, e := json.Marshal(v)
	if e != nil {
		return "", failure("invalid", 400)
	}
	return string(b), nil
}

// id 为新资源生成独立随机标识；随机源故障返回错误，不使用可能冲突的时间戳。
func id() (string, error) {
	b := make([]byte, 16)
	if _, e := rand.Read(b); e != nil {
		return "", failure("storage", 500)
	}
	return hex.EncodeToString(b), nil
}

// publicSource 清除输入凭据；存储中密文不进入公开类型。
func publicSource(s Source) Source {
	s.Credential = ""
	s.RefreshToken = ""
	if s.UsageContract == "" {
		s.UsageContract = "unknown"
	}
	return s
}

// Sources 返回可公开来源列表，按创建时间排序；存储失败不会被伪装成无来源。
func (s *Service) Sources() ([]Source, error) {
	rows, e := s.Store.ListKV(sourceKind)
	if e != nil {
		return nil, failure("storage", 500)
	}
	out := []Source{}
	for _, row := range rows {
		var src Source
		if e = decode(row, &src); e != nil {
			return nil, e
		}
		out = append(out, publicSource(src))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt < out[j].CreatedAt })
	return out, nil
}

// Source 返回指定来源及其私有存储对象；仅服务内部可消费第二个返回值。
func (s *Service) Source(key string) (Source, map[string]any, error) {
	var src Source
	row, e := s.Store.GetKV(sourceKind, key)
	if errors.Is(e, sql.ErrNoRows) {
		return src, nil, failure("not_found", 404)
	}
	if e != nil {
		return src, nil, failure("storage", 500)
	}
	e = decode(row, &src)
	return publicSource(src), row, e
}

// Save 创建或替换来源元数据；仅地址、平台和账号均不变时空凭据保留旧密文，否则清空旧授权。
// secret 与来源原子写入同一私有记录；身份变更必须重新提供凭据，避免向新地址发送旧授权。
// 参数 key 为空表示创建；验证账号/Key/供应商映射及地址后持久化，返回脱敏来源。
func (s *Service) Save(ctx context.Context, key string, input Source) (Source, error) {
	input.SupplierIDs = unique(input.SupplierIDs)
	input.SupplierNames = append([]string{}, input.SupplierIDs...)
	// 供应商解析可能访问原Store连接池，必须在取得事务前完成；客户端不能补造快照名称。
	if s.ResolveSuppliers != nil {
		var err error
		input.SupplierNames, err = s.ResolveSuppliers(ctx, input.SupplierIDs)
		if err != nil {
			return Source{}, err
		}
	}
	var result Source
	err := s.Store.WithKVLock(ctx, "reconciliation-sources", func(tx Store) error {
		bound := *s
		bound.Store = tx
		write := func(inner Store) error {
			bound.Store = inner
			var e error
			result, e = bound.saveLocked(ctx, key, input)
			return e
		}
		if key == "" {
			return write(tx)
		}
		return tx.WithKVLock(ctx, authLock(key), write)
	})
	if err != nil {
		if _, ok := err.(*Error); !ok {
			return Source{}, failure("storage", 500)
		}
	}
	return result, err
}

// saveLocked 在配置锁内验证映射并保存，防止两个进程将同一连接同时分配给不同账号。
func (s *Service) saveLocked(ctx context.Context, key string, input Source) (Source, error) {
	input.Name = strings.TrimSpace(input.Name)
	input.AccountID = strings.TrimSpace(input.AccountID)
	if input.UsageContract == "" {
		input.UsageContract = "unknown"
	}
	if input.UsageContract != "unknown" && !(input.Platform == "newapi" && input.UsageContract == "newapi_04dfcbb7") && !(input.Platform == "sub2api" && input.UsageContract == "sub2api_f53641e5") {
		return Source{}, failure("invalid", 400)
	}
	if input.Name == "" || len(input.Name) > 128 || len(input.AccountID) > 64 || len(input.BaseURL) > 4096 || len(input.Credential) > 16384 || len(input.RefreshToken) > 16384 || len(input.SupplierIDs) > 100 || len(input.UpstreamKeyIDs) > 100 || (input.Platform != "newapi" && input.Platform != "sub2api") || input.AccountID == "" || len(input.SupplierIDs) == 0 {
		return Source{}, failure("invalid", 400)
	}
	if input.Timezone == "" {
		input.Timezone = "UTC"
	}
	if _, e := time.LoadLocation(input.Timezone); e != nil {
		return Source{}, failure("invalid", 400)
	}
	if input.BaseURL != "" {
		u, e := url.Parse(input.BaseURL)
		if e != nil || u.Host == "" || (u.Scheme != "https" && u.Scheme != "http") || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
			return Source{}, failure("invalid", 400)
		}
		input.BaseURL = strings.TrimRight(input.BaseURL, "/")
	}
	input.SupplierIDs = unique(input.SupplierIDs)
	if len(input.SupplierIDs) == 0 {
		return Source{}, failure("invalid", 400)
	}

	input.UpstreamKeyIDs = unique(input.UpstreamKeyIDs)
	old := map[string]any{}
	now := time.Now().UTC().Format(time.RFC3339Nano)
	if key != "" {
		previous, row, e := s.Source(key)
		if e != nil {
			return Source{}, e
		}
		old = row
		input.CreatedAt = previous.CreatedAt
	} else {
		var e error
		key, e = id()
		if e != nil {
			return Source{}, e
		}
		input.CreatedAt = now
	}
	// 同一连接不可被多个账单账号重复声明，防止相同本地账单被重复纳入多个来源。
	sources, e := s.Sources()
	if e != nil {
		return Source{}, e
	}
	for _, other := range sources {
		if other.ID == key {
			continue
		}
		for _, x := range input.SupplierIDs {
			for _, y := range other.SupplierIDs {
				if x == y {
					return Source{}, failure("scope_conflict", 409)
				}
			}
		}
	}
	input.ID = key
	input.UpdatedAt = now
	authorization, e := s.authorizationUpdate(key, &input, old)
	if e != nil {
		return Source{}, e
	}
	raw, _ := json.Marshal(input)
	var row map[string]any
	_ = json.Unmarshal(raw, &row)
	for name, value := range authorization {
		row[name] = value
	}
	body, e := encode(row)
	if e != nil {
		return Source{}, e
	}
	if e = s.Store.PutKV(sourceKind, key, body); e != nil {
		return Source{}, failure("storage", 500)
	}
	action := "source.update"
	if len(old) == 0 {
		action = "source.create"
	}
	if e = s.audit(ctx, action, "reconciliation_source", key, sourceAuditDetail(input)); e != nil {
		return Source{}, e
	}
	return input, nil
}

// unique 规范化标识数组；空项被过滤，返回稳定去重排序用于匹配和快照。
func unique(values []string) []string {
	m := map[string]bool{}
	for _, v := range values {
		v = strings.TrimSpace(v)
		if v != "" {
			m[v] = true
		}
	}
	out := []string{}
	for v := range m {
		out = append(out, v)
	}
	sort.Strings(out)
	return out
}

// Delete 删除来源连接凭据，保留已完成的不可变批次证据；不存在返回 404。
func (s *Service) Delete(key string) error {
	return s.Store.WithKVLock(context.Background(), "reconciliation-sources", func(tx Store) error {
		return tx.WithKVLock(context.Background(), authLock(key), func(inner Store) error { bound := *s; bound.Store = inner; return bound.deleteLocked(key) })
	})
}

// deleteLocked 在映射配置锁内删除来源；已保存批次仍保留来源快照，不删除账单证据。
func (s *Service) deleteLocked(key string) error {
	src, _, e := s.Source(key)
	if e != nil {
		return e
	}
	if e := (&Collector{Service: s}).StopSource(context.Background(), key); e != nil {
		return e
	}
	if e := s.Store.DeleteKV(sourceKind, key); e != nil {
		return failure("storage", 500)
	}
	return s.audit(context.Background(), "source.delete", "reconciliation_source", key, sourceAuditDetail(src))
}

// cipher 创建带模块域隔离的 AES-GCM；master_key 缺失不能退化为明文。
func (s *Service) cipher() (cipher.AEAD, error) {
	if s.Key == "" {
		return nil, failure("encryption_key_required", 400)
	}
	key := sha256.Sum256([]byte("xhub/reconciliation/credential/v1\x00" + s.Key))
	block, e := aes.NewCipher(key[:])
	if e != nil {
		return nil, failure("storage", 500)
	}
	return cipher.NewGCM(block)
}

// seal 加密来源凭据并以来源 ID 作为附加认证数据，禁止密文跨来源复制。
func (s *Service) seal(key, secret string) (string, error) {
	a, e := s.cipher()
	if e != nil {
		return "", e
	}
	nonce := make([]byte, a.NonceSize())
	if _, e = rand.Read(nonce); e != nil {
		return "", failure("storage", 500)
	}
	return base64.StdEncoding.EncodeToString(a.Seal(nonce, nonce, []byte(secret), []byte(key))), nil
}

// credential 解密内部密文，仅供对明确配置的来源发送授权头；失败只返回稳定错误。
func (s *Service) credential(key string, row map[string]any) (string, error) {
	if textValue(row["authorization_status"]) == "reauthorization_required" {
		return "", failure("reauthorization_required", 401)
	}
	raw, _ := row["sealed_credential"].(string)
	if raw == "" {
		return "", failure("credential_required", 400)
	}
	a, e := s.cipher()
	if e != nil {
		return "", e
	}
	b, e := base64.StdEncoding.DecodeString(raw)
	if e != nil || len(b) < a.NonceSize() {
		return "", failure("storage", 500)
	}
	v, e := a.Open(nil, b[:a.NonceSize()], b[a.NonceSize():], []byte(key))
	if e != nil {
		return "", failure("storage", 500)
	}
	return string(v), nil
}

// Runs 返回批次摘要，不返回大量行证据；来源被删除仍可通过 source_id 查看历史。
func (s *Service) Runs(source string) ([]Run, error) {
	rows, e := s.Store.ListKV(runKind)
	if e != nil {
		return nil, failure("storage", 500)
	}
	out := []Run{}
	for _, row := range rows {
		var run Run
		if e = decode(row, &run); e != nil {
			return nil, e
		}
		if source == "" || run.SourceID == source {
			run.Findings = nil
			out = append(out, run)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt > out[j].CreatedAt })
	return out, nil
}

// GetRun 读取不可变批次详情，用于页面和导出；缺失与存储错误分别返回。
func (s *Service) GetRun(key string) (Run, error) {
	var run Run
	row, e := s.Store.GetKV(runKind, key)
	if errors.Is(e, sql.ErrNoRows) {
		return run, failure("not_found", 404)
	}
	if e != nil {
		return run, failure("storage", 500)
	}
	e = decode(row, &run)
	return run, e
}
