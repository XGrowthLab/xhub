package reconciliation

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"time"
)

const authLeaseDuration = 45 * time.Second

// authLock 返回来源专属锁名；所有KV操作绑定同一事务，网络刷新不在锁内执行。
func authLock(key string) string { return "reconciliation-auth:" + key }

// authorizationUpdate 合并来源更新与私有授权状态；调用方持有来源锁，返回独立密文字段。
// 身份变化或手动更换 access 会废弃旧 refresh/租约；仅修改元数据时保留正在轮换的状态。
func (s *Service) authorizationUpdate(key string, input *Source, old map[string]any) (map[string]any, error) {
	same := old["base_url"] == input.BaseURL && old["account_id"] == input.AccountID && old["platform"] == input.Platform
	fields := map[string]any{}
	for _, name := range []string{"sealed_credential", "sealed_refresh_token", "auth_revision", "refresh_lease_id", "refresh_lease_until"} {
		fields[name] = ""
		if same {
			fields[name] = textValue(old[name])
		}
	}
	status := "credential_required"
	if same {
		status = textValue(old["authorization_status"])
		if status == "" && fields["sealed_credential"] != "" {
			status = "configured"
		}
	}
	changed := !same || input.Credential != "" || input.RefreshToken != ""
	if input.RefreshToken != "" && (input.Platform != "sub2api" || input.BaseURL == "") {
		return nil, failure("invalid", 400)
	}
	if input.Credential != "" {
		if input.BaseURL == "" {
			return nil, failure("invalid", 400)
		}
		sealed, e := s.seal(key, input.Credential)
		if e != nil {
			return nil, e
		}
		fields["sealed_credential"], fields["sealed_refresh_token"] = sealed, ""
		status = "configured"
	}
	if input.RefreshToken != "" {
		if fields["sealed_credential"] == "" {
			return nil, failure("credential_required", 400)
		}
		// 使用不同 AAD，阻止同一来源的 access 密文被当作 refresh 密文解开。
		sealed, e := s.seal(key+":refresh", input.RefreshToken)
		if e != nil {
			return nil, e
		}
		fields["sealed_refresh_token"] = sealed
		status = "configured"
	}
	if changed || fields["auth_revision"] == "" {
		revision, e := id()
		if e != nil {
			return nil, e
		}
		fields["auth_revision"] = revision
		fields["refresh_lease_id"], fields["refresh_lease_until"] = "", ""
	}
	if fields["sealed_credential"] == "" && status != "reauthorization_required" {
		status = "credential_required"
	}
	input.Credential, input.RefreshToken = "", ""
	input.HasCredential, input.HasRefreshToken = fields["sealed_credential"] != "", fields["sealed_refresh_token"] != ""
	input.AuthorizationStatus = status
	return fields, nil
}

// lockAuthorization 统一短来源锁的错误边界；存储故障不能将数据库细节带到 API。
func (s *Service) lockAuthorization(ctx context.Context, key string, fn func(*Service) error) error {
	var result error
	e := s.Store.WithKVLock(ctx, authLock(key), func(tx Store) error {
		bound := *s
		bound.Store = tx
		result = fn(&bound)
		// “需重新授权”是已提交撤销的业务结果。返回给客户端之前必须提交，不能因401回滚撤销。
		if business, ok := result.(*Error); ok && business.Code != "reconciliation_storage" {
			return nil
		}
		return result
	})
	if e != nil {
		if _, ok := e.(*Error); !ok {
			return failure("storage", 500)
		}
		return e
	}
	return result
}

// sameAuthorizationOrigin 比较被冻结的目标身份，避免运行中的采集把新账号凭据发送到旧目标。
func sameAuthorizationOrigin(a, b Source) bool {
	return a.ID == b.ID && a.Platform == b.Platform && a.BaseURL == b.BaseURL && a.AccountID == b.AccountID
}

// authRow 读取来源最新授权副本并校验身份；独立副本防止失败写入污染测试或缓存中的原对象。
func (s *Service) authRow(src Source) (map[string]any, error) {
	current, raw, e := s.Source(src.ID)
	if e != nil {
		return nil, e
	}
	if !sameAuthorizationOrigin(current, src) {
		return nil, failure("reauthorization_required", 401)
	}
	row := make(map[string]any, len(raw))
	for k, v := range raw {
		row[k] = v
	}
	return row, nil
}

// storeAuth 保存完整来源对象中的授权变动；调用方持来源锁，公开布尔值与密文原子更新。
func (s *Service) storeAuth(key string, row map[string]any) error {
	row["has_credential"] = textValue(row["sealed_credential"]) != ""
	row["has_refresh_token"] = textValue(row["sealed_refresh_token"]) != ""
	body, e := encode(row)
	if e != nil {
		return e
	}
	if s.Store.PutKV(sourceKind, key, body) != nil {
		return failure("storage", 500)
	}
	return s.audit(context.Background(), "source.authorization", "reconciliation_source", key, map[string]any{"authorization_status": textValue(row["authorization_status"]), "has_credential": row["has_credential"], "has_refresh_token": row["has_refresh_token"]})
}

// requireReauthorization 清除可能已被消费的令牌和租约；网络结果不确定时不能自动再次使用旧 refresh。
func (s *Service) requireReauthorization(key string, row map[string]any) error {
	row["sealed_credential"], row["sealed_refresh_token"] = "", ""
	row["refresh_lease_id"], row["refresh_lease_until"] = "", ""
	row["authorization_status"] = "reauthorization_required"
	if e := s.storeAuth(key, row); e != nil {
		return e
	}
	return failure("reauthorization_required", 401)
}

// checkAuthorizationLease 在短锁内检查轮换租约；超时也不接管旧令牌，防止未知已消费状态造成重复轮换。
func (s *Service) checkAuthorizationLease(key string, row map[string]any) error {
	if textValue(row["authorization_status"]) == "reauthorization_required" {
		return failure("reauthorization_required", 401)
	}
	if textValue(row["refresh_lease_id"]) == "" {
		return nil
	}
	until, e := time.Parse(time.RFC3339Nano, textValue(row["refresh_lease_until"]))
	if e == nil && time.Now().Before(until) {
		return failure("refresh_busy", 409)
	}
	return s.requireReauthorization(key, row)
}

// currentAccess 供每次 Sub2API 账单读取取得最新令牌；其他请求轮换期间立即返回可重试状态。
func (s *Service) currentAccess(ctx context.Context, src Source) (string, error) {
	var token string
	e := s.lockAuthorization(ctx, src.ID, func(s *Service) error {
		row, e := s.authRow(src)
		if e != nil {
			return e
		}
		if e = s.checkAuthorizationLease(src.ID, row); e != nil {
			return e
		}
		token, e = s.credential(src.ID, row)
		return e
	})
	return token, e
}

// refreshClaim 是单次轮换的内存凭据；不序列化、不输出日志，Revision/Lease 用于迟到响应围栏。
type refreshClaim struct{ Revision, Lease, Token string }

// claimRefresh 为已拒绝 access 申请一次来源租约；若另一请求已经成功更新，直接返回新 access。
// 返回的 claim 仅能消费一次；来源租约持久化成功前绝不发送刷新网络请求。
func (s *Service) claimRefresh(ctx context.Context, src Source, rejected string) (refreshClaim, string, error) {
	var claim refreshClaim
	var current string
	e := s.lockAuthorization(ctx, src.ID, func(s *Service) error {
		row, e := s.authRow(src)
		if e != nil {
			return e
		}
		if e = s.checkAuthorizationLease(src.ID, row); e != nil {
			return e
		}
		token, e := s.credential(src.ID, row)
		if e != nil {
			return e
		}
		if token != rejected {
			current = token
			return nil
		}
		if src.Platform != "sub2api" || textValue(row["sealed_refresh_token"]) == "" {
			return s.requireReauthorization(src.ID, row)
		}
		refresh, e := s.credential(src.ID+":refresh", map[string]any{"sealed_credential": row["sealed_refresh_token"]})
		if e != nil {
			return e
		}
		lease, e := id()
		if e != nil {
			return e
		}
		revision := textValue(row["auth_revision"])
		if revision == "" {
			revision, e = id()
			if e != nil {
				return e
			}
			row["auth_revision"] = revision
		}
		row["refresh_lease_id"], row["refresh_lease_until"] = lease, time.Now().Add(authLeaseDuration).UTC().Format(time.RFC3339Nano)
		row["authorization_status"] = "refreshing"
		if e = s.storeAuth(src.ID, row); e != nil {
			return e
		}
		claim = refreshClaim{Revision: revision, Lease: lease, Token: refresh}
		return nil
	})
	return claim, current, e
}

// requestRefresh 消费已授权 Sub2API refresh 并通过本人身份接口核验账号；不持任何存储锁。
// 参数 claim 仅来自成功租约，返回新的令牌对；超时、重定向、异常包络或错账号均要求重新授权。
func (s *Service) requestRefresh(ctx context.Context, src Source, claim refreshClaim) (string, string, error) {
	body, _ := json.Marshal(map[string]string{"refresh_token": claim.Token})
	raw, status, e := s.requestHTTP(ctx, src, http.MethodPost, "/api/v1/auth/refresh", body, "", 1<<20)
	if e != nil || status != http.StatusOK {
		return "", "", failure("reauthorization_required", 401)
	}
	obj, e := object(raw)
	if e != nil || textValue(obj["code"]) != "0" {
		return "", "", failure("reauthorization_required", 401)
	}
	data, _ := obj["data"].(map[string]any)
	access, _ := data["access_token"].(string)
	refresh, _ := data["refresh_token"].(string)
	typ := textValue(data["token_type"])
	if access == "" || refresh == "" || refresh == claim.Token || len(access) > 16384 || len(refresh) > 16384 || (typ != "" && !strings.EqualFold(typ, "Bearer")) {
		return "", "", failure("reauthorization_required", 401)
	}
	raw, status, e = s.requestHTTP(ctx, src, http.MethodGet, "/api/v1/auth/me", nil, access, 1<<20)
	if e != nil || status != http.StatusOK {
		return "", "", failure("reauthorization_required", 401)
	}
	obj, e = object(raw)
	if e != nil || textValue(obj["code"]) != "0" {
		return "", "", failure("reauthorization_required", 401)
	}
	data, _ = obj["data"].(map[string]any)
	if textValue(data["id"]) != src.AccountID {
		return "", "", failure("reauthorization_required", 401)
	}
	return access, refresh, nil
}

// finishRefresh 在短来源锁中按配置版本及租约提交；管理员换密钥、删来源或超时后不得被迟到响应覆盖。
func (s *Service) finishRefresh(ctx context.Context, src Source, claim refreshClaim, access, refresh string, upstreamError error) error {
	return s.lockAuthorization(ctx, src.ID, func(s *Service) error {
		row, e := s.authRow(src)
		if e != nil {
			return e
		}
		if textValue(row["auth_revision"]) != claim.Revision || textValue(row["refresh_lease_id"]) != claim.Lease {
			return failure("reauthorization_required", 401)
		}
		until, e := time.Parse(time.RFC3339Nano, textValue(row["refresh_lease_until"]))
		if upstreamError != nil || e != nil || !time.Now().Before(until) {
			return s.requireReauthorization(src.ID, row)
		}
		sealed, e := s.seal(src.ID, access)
		if e != nil {
			return e
		}
		sealedRefresh, e := s.seal(src.ID+":refresh", refresh)
		if e != nil {
			return e
		}
		revision, e := id()
		if e != nil {
			return e
		}
		row["sealed_credential"], row["sealed_refresh_token"], row["auth_revision"] = sealed, sealedRefresh, revision
		row["refresh_lease_id"], row["refresh_lease_until"], row["authorization_status"] = "", "", "configured"
		return s.storeAuth(src.ID, row)
	})
}

// refreshAccess 执行 claim→锁外轮换→围栏保存；客户端取消后仍用短清理上下文记录已消费结果。
func (s *Service) refreshAccess(ctx context.Context, src Source, rejected string) (string, error) {
	claim, current, e := s.claimRefresh(ctx, src, rejected)
	if e != nil {
		return "", e
	}
	if current != "" {
		return current, nil
	}
	network, cancel := context.WithTimeout(ctx, 30*time.Second)
	access, refresh, upstreamError := s.requestRefresh(network, src, claim)
	cancel()
	persist, done := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer done()
	if e = s.finishRefresh(persist, src, claim, access, refresh, upstreamError); e != nil {
		return "", e
	}
	return access, nil
}

// invalidateAccess 仅撤销仍与被拒绝令牌相同的授权；防止迟到401清掉管理员或其他进程的新令牌。
func (s *Service) invalidateAccess(ctx context.Context, src Source, rejected string) error {
	persist, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	return s.lockAuthorization(persist, src.ID, func(s *Service) error {
		row, e := s.authRow(src)
		if e != nil {
			return e
		}
		token, e := s.credential(src.ID, row)
		if e != nil {
			return e
		}
		if token != rejected {
			return failure("reauthorization_required", 401)
		}
		if textValue(row["refresh_lease_id"]) != "" {
			return failure("refresh_busy", 409)
		}
		return s.requireReauthorization(src.ID, row)
	})
}
