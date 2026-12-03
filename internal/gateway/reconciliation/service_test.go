package reconciliation

import (
	"context"
	"database/sql"
	"encoding/json"
	"github.com/sunqirui1987/xhub/internal/store"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/iam"
)

// memoryStore 只替代单元测试的持久化边界；真实数据库契约由后台 regression 覆盖。
type memoryStore map[string]map[string]any

// AppendAudit 将审计元数据写入隔离内存；真实事务回滚、身份与单连接行为由 PostgreSQL 测试验证。
func (m memoryStore) AppendAudit(_ context.Context, actor iam.Actor, event iam.Audit) error {
	key, err := id()
	if err != nil {
		return err
	}
	body, err := encode(map[string]any{"actor": actor, "event": event})
	if err != nil {
		return err
	}
	return m.PutKV("audit", key, body)
}

// ListKV 返回类型内独立对象，用于验证来源及批次排序和脱敏。
func (m memoryStore) ListKV(k string) ([]map[string]any, error) {
	out := []map[string]any{}
	for key, v := range m {
		if strings.HasPrefix(key, k+":") {
			out = append(out, v)
		}
	}
	return out, nil
}

// GetKV 返回指定对象或 sql.ErrNoRows，调用方不得将不存在当成功。
func (m memoryStore) GetKV(k, id string) (map[string]any, error) {
	if v, ok := m[k+":"+id]; ok {
		return v, nil
	}
	return nil, sql.ErrNoRows
}

// GetKVs 在隔离内存只读取给定类别和主键，模拟生产批量查询；无匹配项返回空映射，取消则失败。
// 摘要测试通过包装器验证调用次数与范围；生产 SQL 与事务一致性另由真实数据库回归覆盖。
func (m memoryStore) GetKVs(ctx context.Context, kind string, ids []string) (map[string]map[string]any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	out := map[string]map[string]any{}
	for _, id := range ids {
		if row, ok := m[kind+":"+id]; ok {
			out[id] = row
		}
	}
	return out, nil
}

// GetKVsBounded 模拟真实数据库先检查正文预算再返回结果；只读指定内存键，超限不返回部分证据。
func (m memoryStore) GetKVsBounded(ctx context.Context, kind string, ids []string, valueBytes, totalBytes int) (map[string]map[string]any, error) {
	rows, err := m.GetKVs(ctx, kind, ids)
	if err != nil {
		return nil, err
	}
	total := 0
	for _, row := range rows {
		body, err := encode(row)
		if err != nil {
			return nil, err
		}
		total += len(body)
		if len(body) > valueBytes || total > totalBytes {
			return nil, failure("storage", 500)
		}
	}
	return rows, nil
}

// PutKV 将序列化记录解码入内存，模拟重启后读取而非共享结构体指针。
func (m memoryStore) PutKV(k, id, b string) error {
	var v map[string]any
	d := json.NewDecoder(strings.NewReader(b))
	d.UseNumber()
	if e := d.Decode(&v); e != nil {
		return e
	}
	m[k+":"+id] = v
	return nil
}

// DeleteKV 只清理目标键，保留历史批次。
func (m memoryStore) DeleteKV(k, id string) error { delete(m, k+":"+id); return nil }

// CreateKVIfAbsent 模拟原子幂等写入；单元测试串行，数据库并发另由真实测试负责。
func (m memoryStore) CreateKVIfAbsent(_ context.Context, k, id, b string) (bool, error) {
	if _, ok := m[k+":"+id]; ok {
		return false, nil
	}
	return true, m.PutKV(k, id, b)
}

// fixtureSource 构造固定账号及连接，避免测试依赖真实用户、目录和外部凭据。
func fixtureSource() Source {
	return Source{Name: "fixture", Platform: "newapi", AccountID: "7", SupplierIDs: []string{"supplier-a"}, Timezone: "UTC"}
}

// fixtureRecord 构造可核对原始消费行，用量和金额均为合成值。
func fixtureRecord() map[string]any {
	return map[string]any{"user_id": "7", "token_id": "3", "type": "2", "request_id": "upstream-1", "created_at": "2026-12-01T01:00:00Z", "model_name": "fixture-model", "quota": "500"}
}

// TestSourceCredentials 验证创建、更新、解密、跨来源篡改、脱敏和删除；内存夹具无需外部清理。
func TestSourceCredentials(t *testing.T) {
	ctx := context.Background()
	st := memoryStore{}
	svc := Service{Store: st, Key: "fixture-encryption-key"}
	src := fixtureSource()
	src.BaseURL = "https://example.invalid"
	src.Credential = "private-fixture-secret"
	saved, e := svc.Save(ctx, "", src)
	if e != nil {
		t.Fatal(e)
	}
	if saved.Credential != "" || !saved.HasCredential {
		t.Fatalf("来源泄漏或未保存凭据: %+v", saved)
	}
	row, _ := st.GetKV(sourceKind, saved.ID)
	raw, _ := json.Marshal(row)
	if strings.Contains(string(raw), src.Credential) {
		t.Fatal("数据库不得保存明文")
	}
	token, e := svc.credential(saved.ID, row)
	if e != nil || token != src.Credential {
		t.Fatal("凭据解密失败")
	}
	if _, e = svc.credential("different-source", row); e == nil {
		t.Fatal("密文不得跨来源复用")
	}
	saved.Name = "updated"
	updated, e := svc.Save(ctx, saved.ID, saved)
	if e != nil || !updated.HasCredential {
		t.Fatal("空凭据补丁不得抹掉秘密")
	}
	rows, e := svc.Sources()
	if e != nil || len(rows) != 1 || rows[0].Credential != "" {
		t.Fatal("列表应脱敏")
	}
	if e = svc.Delete(saved.ID); e != nil {
		t.Fatal(e)
	}
	if _, _, e = svc.Source(saved.ID); e == nil {
		t.Fatal("已删除来源仍可读取")
	}
}

// TestSourceValidation 覆盖地址、模型平台、时区、必要账号和加密条件，失败不应保存记录。
func TestSourceValidation(t *testing.T) {
	for _, name := range []string{"platform", "account", "supplier", "url", "timezone", "encryption"} {
		t.Run(name, func(t *testing.T) {
			st := memoryStore{}
			svc := Service{Store: st}
			src := fixtureSource()
			switch name {
			case "platform":
				src.Platform = "unknown"
			case "account":
				src.AccountID = ""
			case "supplier":
				src.SupplierIDs = nil
			case "url":
				src.BaseURL = "https://secret:password@example.invalid"
			case "timezone":
				src.Timezone = "Not/AZone"
			case "encryption":
				src.BaseURL = "https://example.invalid"
				src.Credential = "fixture"
			}
			if _, e := svc.Save(context.Background(), "", src); e == nil || len(st) != 0 {
				t.Fatal("非法来源不应保存")
			}
		})
	}
}

// TestDecimalParsing 验证正常、小额和失败值；十进制差额不使用浮点误差容忍。
func TestDecimalParsing(t *testing.T) {
	for _, tc := range []struct {
		v  string
		ok bool
	}{{"0", true}, {"0.00000001", true}, {"1e-8", true}, {"-1.2", true}, {"1/2", false}, {"NaN", false}, {"", false}, {"1e9999", false}} {
		t.Run(tc.v, func(t *testing.T) {
			v, e := decimal(tc.v)
			if (e == nil) != tc.ok {
				t.Fatalf("金额校验 %q: %v", tc.v, e)
			}
			if e == nil && strings.Contains(amountText(v), "e") {
				t.Fatal("金额须以普通十进制展示")
			}
		})
	}
}

// TestRunMatching 验证来源范围、金额差、缺失、歧义及重复导入幂等；所有用量为内存合成。
func TestRunMatching(t *testing.T) {
	for _, name := range []string{"equal", "different", "missing_amount", "missing_id", "wrong_account", "wrong_key", "outside_time", "duplicate", "no_local"} {
		t.Run(name, func(t *testing.T) {
			src := fixtureSource()
			src.ID = "source"
			src.UpstreamKeyIDs = []string{"3"}
			record := fixtureRecord()
			local := []LocalRecord{{RequestID: "call-1", Supplier: "supplier-a", Model: "fixture-model", Amount: "0.001", UpstreamID: "upstream-1"}}
			records := []map[string]any{record}
			want := "amounts_equal"
			switch name {
			case "different":
				record["quota"] = "501"
				want = "difference"
			case "missing_amount":
				delete(record, "quota")
				want = "unsupported"
			case "missing_id":
				delete(record, "request_id")
				want = "unsupported"
			case "wrong_account":
				record["user_id"] = "8"
				want = "unsupported"
			case "wrong_key":
				record["token_id"] = "4"
				want = "unsupported"
			case "outside_time":
				record["created_at"] = "2026-11-30T01:00:00Z"
				want = "unsupported"
			case "duplicate":
				other := fixtureRecord()
				other["quota"] = "501"
				records = append(records, other)
				want = "ambiguous"
			case "no_local":
				local = nil
				want = "unmatched_supplier"
			}
			from, _ := time.Parse(time.RFC3339, "2026-12-01T00:00:00Z")
			run := compare(src, records, local, "500000", from, from.Add(24*time.Hour))
			if len(run.Findings) == 0 || run.Findings[0].Status != want {
				t.Fatalf("场景 %s 状态错误: %+v", name, run)
			}
			if name == "equal" && (run.Totals.DifferenceUSD != "0" || len(run.Findings[0].Reasons) == 0) {
				t.Fatal("相同金额不能宣称全部计量已核验")
			}
		})
	}
}

// TestImportIdempotence 验证重复提交返回原批次，重建服务后可读；对账不写任何费用表。
func TestImportIdempotence(t *testing.T) {
	st := memoryStore{}
	svc := Service{Store: st, ReadLocal: func(context.Context, Source, time.Time, time.Time) ([]LocalRecord, error) {
		return []LocalRecord{}, nil
	}}
	src, e := svc.Save(context.Background(), "", fixtureSource())
	if e != nil {
		t.Fatal(e)
	}
	in := RunInput{From: "2026-12-01T00:00:00Z", To: "2026-12-02T00:00:00Z", QuotaPerUnit: "500000", Records: []map[string]any{fixtureRecord()}}
	one, e := svc.Execute(context.Background(), src.ID, in)
	if e != nil {
		t.Fatal(e)
	}
	// 模拟第二次导出重新编排展示 id，并混入同一事件的重叠行。
	in.Records[0]["id"] = "77"
	overlap := fixtureRecord()
	overlap["id"] = "1"
	in.Records = append(in.Records, overlap)
	two, e := svc.Execute(context.Background(), src.ID, in)
	if e != nil || one.ID != two.ID || one.CreatedAt != two.CreatedAt {
		t.Fatal("重复导入必须幂等")
	}
	if !contains(one.Limitations, "import_event_deduplication") || !contains(two.Limitations, "import_event_deduplication") {
		t.Fatal("重复导入必须保留内容去重不证明原始事件唯一的限制")
	}
	if one.CollectionComplete || one.Status != "incomplete" {
		t.Fatal("单个导入文件不证明全账期完整")
	}
	other := Service{Store: st}
	rows, e := other.Runs(src.ID)
	if e != nil || len(rows) != 1 || len(rows[0].Findings) != 0 {
		t.Fatal("重启后批次摘要不正确")
	}
}

// TestConnectorNewAPITerminator 验证真实 HTTP 契约的终结行、条数、拒绝授权和重定向；测试服务自动关闭。
func TestConnectorNewAPITerminator(t *testing.T) {
	for _, name := range []string{"valid", "truncated", "wrong_count", "unauthorized", "redirect"} {
		t.Run(name, func(t *testing.T) {
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/status" {
					_, _ = w.Write([]byte(`{"success":true,"data":{"quota_per_unit":500000}}`))
					return
				}
				if r.Header.Get("Authorization") != "Bearer fixture" {
					t.Error("授权头未正确发送")
				}
				switch name {
				case "unauthorized":
					w.WriteHeader(401)
					return
				case "redirect":
					w.Header().Set("Location", "/other")
					w.WriteHeader(302)
					return
				}
				_, _ = w.Write([]byte(`{"user_id":7,"request_id":"a","quota":500}` + "\n"))
				if name == "truncated" {
					return
				}
				count := "1"
				if name == "wrong_count" {
					count = "2"
				}
				_, _ = w.Write([]byte(`{"success":true,"data":{"count":` + count + `}}` + "\n"))
			}))
			defer up.Close()
			svc := Service{Store: memoryStore{}, Key: "key"}
			src := fixtureSource()
			src.BaseURL = up.URL
			src.Credential = "fixture"
			src, e := svc.Save(context.Background(), "", src)
			if e != nil {
				t.Fatal(e)
			}
			_, row, _ := svc.Source(src.ID)
			rows, unit, complete, e := svc.collect(context.Background(), src, row, time.Now().Add(-time.Hour), time.Now())
			if name == "valid" {
				if e != nil || !complete || len(rows) != 1 || unit != "500000" {
					t.Fatalf("完整导出解析失败: %v", e)
				}
			} else if e == nil {
				t.Fatal("不完整或错误响应不能标成功")
			}
		})
	}
}

// TestSub2Pagination 验证真实 HTTP 分页总数变化和稳定结束；测试不需要生产 JWT。
func TestSub2Pagination(t *testing.T) {
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("timezone") != "UTC" {
			t.Error("未传账期时区")
		}
		_, _ = w.Write([]byte(`{"code":0,"data":{"items":[{"id":1,"request_id":"client:a","actual_cost":0.001}],"total":1}}`))
	}))
	defer up.Close()
	svc := Service{Store: memoryStore{}, Key: "key"}
	src := fixtureSource()
	src.Platform = "sub2api"
	src.BaseURL = up.URL
	src.Credential = "jwt"
	src, e := svc.Save(context.Background(), "", src)
	if e != nil {
		t.Fatal(e)
	}
	_, row, _ := svc.Source(src.ID)
	rows, _, complete, e := svc.collect(context.Background(), src, row, time.Now().Add(-time.Hour), time.Now())
	if e != nil || !complete || len(rows) != 1 {
		t.Fatalf("Sub2 本人列表解析失败: %v", e)
	}
}

// TestDateRanges 验证日期输入的来源时区、夏令时 23/25 小时天及错误；纯函数无数据清理。
func TestDateRanges(t *testing.T) {
	for _, tc := range []struct {
		day   string
		hours float64
	}{{"2026-03-08", 23}, {"2026-11-01", 25}, {"2026-12-01", 24}} {
		t.Run(tc.day, func(t *testing.T) {
			from, to, e := parseRange("America/New_York", tc.day, tc.day)
			if e != nil || to.Sub(from).Hours() != tc.hours {
				t.Fatalf("日历范围 %s 应为 %v 小时: %v", tc.day, tc.hours, e)
			}
		})
	}
	for _, tc := range [][2]string{{"2026-12-02", "2026-12-01"}, {"invalid", "invalid"}, {"2026-10-01", "2026-12-01"}} {
		if _, _, e := parseRange("UTC", tc[0], tc[1]); e == nil {
			t.Fatalf("非法账期不能成功: %v", tc)
		}
	}
}

// WithKVLock 单元夹具串行调用回调；跨连接竞争由 PostgreSQL regression 覆盖。
func (m memoryStore) WithKVLock(_ context.Context, _ string, fn func(Store) error) error {
	return fn(m)
}

// TestEvidencePrecision 验证二十四位小数和各 TTL/表达式计费依据不被证据白名单丢失，秘密仍排除。
// 纯合成记录，无外部数据；循环小数单位应返回无法精确换算，不冒充有限金额。
func TestEvidencePrecision(t *testing.T) {
	value := "0.123456789012345678901234"
	n, e := decimal(value)
	if e != nil || amountText(n) != value {
		t.Fatalf("金额不得截断: %s", amountText(n))
	}
	for _, v := range []string{"100", "0", "-100", "1e-24"} {
		n, e := decimal(v)
		if e != nil {
			t.Fatal(e)
		}
		round, e := decimal(amountText(n))
		if e != nil || round.Cmp(n) != 0 {
			t.Fatalf("金额格式化改变数值: %s", v)
		}
	}
	raw := map[string]any{"actual_cost": json.Number(value), "cache_creation_12h_tokens": json.Number("123"), "credential": "secret", "other": `{"expr_b64":"fixture","cache_creation_tokens_30m":12,"billing_tokens":{"cc12h":123,"credential":"secret"}}`}
	got := evidence(raw)
	if got["actual_cost"] != value || got["cache_creation_12h_tokens"] != "123" || got["credential"] != nil {
		t.Fatalf("证据字段或精度错误: %+v", got)
	}
	other := got["other"].(map[string]any)
	if other["expr_b64"] != "fixture" || other["billing_tokens"].(map[string]any)["cc12h"] != "123" {
		t.Fatalf("缓存或公式证据遗漏: %+v", other)
	}
	if _, e = normalizedAmount(fixtureSource(), map[string]any{"quota": "1"}, "3"); e == nil {
		t.Fatal("循环小数不能自动量化")
	}
}

// TestDuplicateScopeIsolation 验证相同流水重复抓取可去重，而其他账号的同 ID 不得制造匹配歧义。
// 全部使用内存账单，无外部依赖或清理；同账号同 ID 不同金额仍由其他用例验证为冲突。
func TestDuplicateScopeIsolation(t *testing.T) {
	src := fixtureSource()
	src.ID = "source"
	one := fixtureRecord()
	foreign := fixtureRecord()
	foreign["user_id"] = "8"
	from, _ := time.Parse(time.RFC3339, "2026-12-01T00:00:00Z")
	local := []LocalRecord{{RequestID: "local", Supplier: "supplier-a", Amount: "0.001", UpstreamID: "upstream-1"}}
	run := compare(src, []map[string]any{one, one, foreign}, local, "500000", from, from.AddDate(0, 0, 1))
	if run.RecordCount != 1 || run.MatchedCount != 1 || run.Findings[0].Status != "amounts_equal" || run.Totals.SupplierUSD != "0.001" {
		t.Fatalf("重复或范围外流水污染核对: %+v", run)
	}
}

// TestCredentialOriginChange 验证空凭据只在相同账号和地址保留，切换地址/平台/账号必须清空原授权。
// 使用纯内存加密夹具，不访问外部地址，不保存实际密钥。
func TestCredentialOriginChange(t *testing.T) {
	for _, name := range []string{"base_url", "platform", "account_id"} {
		t.Run(name, func(t *testing.T) {
			svc := Service{Store: memoryStore{}, Key: "fixture"}
			src := fixtureSource()
			src.BaseURL = "https://old.invalid"
			src.Credential = "secret"
			saved, e := svc.Save(context.Background(), "", src)
			if e != nil {
				t.Fatal(e)
			}
			switch name {
			case "base_url":
				saved.BaseURL = "https://new.invalid"
			case "platform":
				saved.Platform = "sub2api"
			case "account_id":
				saved.AccountID = "8"
			}
			updated, e := svc.Save(context.Background(), saved.ID, saved)
			if e != nil || updated.HasCredential {
				t.Fatalf("更换 %s 后不得保留原授权: %v", name, e)
			}
			_, row, _ := svc.Source(saved.ID)
			if row["sealed_credential"] != "" {
				t.Fatal("旧密文未清理")
			}
		})
	}
}

// TestEventFingerprint 验证 NewAPI 展示序号变化不重复计费、同请求证据冲突仍被识别，以及来源和平台隔离。
// 纯内存夹具不调用外部服务，不写数据库；原始证据哈希必须区分两次抓取且不得修改输入。
func TestEventFingerprint(t *testing.T) {
	src := fixtureSource()
	src.ID = "source"
	one, two := fixtureRecord(), fixtureRecord()
	one["id"], two["id"] = "1", "9"
	if eventFingerprint(src, one) != eventFingerprint(src, two) || evidence(one)["evidence_sha256"] == evidence(two)["evidence_sha256"] || one["id"] != "1" {
		t.Fatal("NewAPI 展示序号应只改变原始证据哈希，不改变事件指纹或输入")
	}
	from, _ := time.Parse(time.RFC3339, "2026-12-01T00:00:00Z")
	local := []LocalRecord{{RequestID: "call-1", Supplier: "supplier-a", Model: "fixture-model", Amount: "0.001", UpstreamID: "upstream-1"}}
	run := compare(src, []map[string]any{one, two}, local, "500000", from, from.Add(24*time.Hour))
	if run.RecordCount != 1 || run.MatchedCount != 1 || len(run.Findings) != 1 || run.Findings[0].Status != "amounts_equal" || run.Totals.SupplierUSD != "0.001" {
		t.Fatalf("NewAPI 重叠导入被重复计数: %+v", run)
	}
	two["quota"] = "501"
	run = compare(src, []map[string]any{one, two}, local, "500000", from, from.Add(24*time.Hour))
	if run.Findings[0].Status != "ambiguous" || run.MatchedCount != 0 {
		t.Fatal("同请求不同金额必须保留冲突")
	}
	delete(one, "request_id")
	delete(two, "request_id")
	run = compare(src, []map[string]any{one}, nil, "500000", from, from.Add(24*time.Hour))
	if run.Findings[0].Status != "unsupported" || !contains(run.Findings[0].Reasons, "missing_request_id") {
		t.Fatal("没有稳定请求 ID 不能使用展示序号制造关联")
	}
	two["quota"] = one["quota"]
	src.Platform = "sub2api"
	if eventFingerprint(src, one) == eventFingerprint(src, two) {
		t.Fatal("Sub2API 持久账单 ID 不能丢弃")
	}
	other := src
	other.AccountID = "other-account"
	if eventFingerprint(src, one) == eventFingerprint(other, one) {
		t.Fatal("账号之间不能共享事件身份")
	}
}

// TestAttemptEvidenceStatuses 验证已采集尝试、旧日志与未确认结果分别报告能力，不把缺金额当作零。
// 纯内存对账覆盖正常、未知和失败边界，无外部服务或数据清理。
func TestAttemptEvidenceStatuses(t *testing.T) {
	from, _ := time.Parse(time.RFC3339, "2026-12-01T00:00:00Z")
	for _, name := range []string{"legacy", "finalized", "unconfirmed"} {
		t.Run(name, func(t *testing.T) {
			local := LocalRecord{RequestID: "call", Supplier: "supplier-a", Model: "fixture-model", Amount: "0.001", UpstreamID: "upstream-1"}
			if name != "legacy" {
				local.AttemptID = "attempt"
				local.AttemptOrdinal = 1
				local.AttemptFinalized = name == "finalized"
			}
			if name == "unconfirmed" {
				local.Amount = ""
			}
			run := compare(fixtureSource(), []map[string]any{fixtureRecord()}, []LocalRecord{local}, "500000", from, from.Add(24*time.Hour))
			reasons := run.Findings[0].Reasons
			if contains(reasons, "attempt_history_incomplete") != (name == "legacy") || contains(reasons, "attempt_result_unconfirmed") != (name == "unconfirmed") {
				t.Fatalf("尝试能力被错误声明: %s %+v", name, reasons)
			}
			if name == "unconfirmed" && (run.Findings[0].Status == "amounts_equal" || run.Totals.UnknownAmounts != 1) {
				t.Fatal("未确认结果不能伪装零金额一致")
			}
		})
	}
}

// ReadRunSummaries 为内存单元夹具模拟摘要分页；真实数据库投影/原子性由 store 与后台回归验证。
func (m memoryStore) ReadRunSummaries(_ context.Context, q store.RunSummaryQuery) ([]map[string]any, error) {
	rows, err := m.ListKV(runKind)
	if err != nil {
		return nil, err
	}
	type entry struct {
		row       map[string]any
		order, id string
	}
	entries := []entry{}
	for _, row := range rows {
		if q.Source != "" && textValue(row["source_id"]) != q.Source {
			continue
		}
		key, e := runOrderKey(textValue(row["created_at"]))
		if e != nil {
			return nil, e
		}
		id := textValue(row["id"])
		if q.BeforeTime != "" && (key > q.BeforeTime || (key == q.BeforeTime && id >= q.BeforeID)) {
			continue
		}
		copy := map[string]any{}
		for k, v := range row {
			if k != "findings" {
				copy[k] = v
			}
		}
		entries = append(entries, entry{copy, key, id})
	}
	sort.Slice(entries, func(i, j int) bool {
		if entries[i].order == entries[j].order {
			return entries[i].id > entries[j].id
		}
		return entries[i].order > entries[j].order
	})
	out := []map[string]any{}
	for _, entry := range entries {
		if len(out) >= q.Limit {
			break
		}
		out = append(out, entry.row)
	}
	return out, nil
}
