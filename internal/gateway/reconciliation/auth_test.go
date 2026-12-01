package reconciliation

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// authFixture 创建只有合成授权的来源；调用方关闭本地HTTP服务，内存存储随测试释放。
func authFixture(t *testing.T, base string) (*Service, Source) {
	t.Helper()
	svc := &Service{Store: memoryStore{}, Key: "auth-test-master"}
	src := fixtureSource()
	src.Platform = "sub2api"
	src.BaseURL = base
	src.Credential = "access-old"
	src.RefreshToken = "refresh-old"
	saved, e := svc.Save(t.Context(), "", src)
	if e != nil {
		t.Fatal(e)
	}
	return svc, saved
}

// requireAuthError 比较稳定授权错误，避免测试接受任意失败而隐藏业务边界错误。
func requireAuthError(t *testing.T, e error, code string) {
	t.Helper()
	if e == nil || e.Error() != "reconciliation_"+code {
		t.Fatalf("授权错误期望%s，实际%v", code, e)
	}
}

// TestRefreshSecretLifecycle 验证两个独立密文、跨字段AAD、公开脱敏、元数据保留和显式替换；无外部服务。
func TestRefreshSecretLifecycle(t *testing.T) {
	svc, src := authFixture(t, "https://fixture.invalid")
	_, row, _ := svc.Source(src.ID)
	raw, _ := json.Marshal(row)
	if strings.Contains(string(raw), "access-old") || strings.Contains(string(raw), "refresh-old") {
		t.Fatal("授权明文进入存储")
	}
	if !src.HasRefreshToken || src.RefreshToken != "" || src.AuthorizationStatus != "configured" {
		t.Fatalf("公开授权状态错误:%+v", src)
	}
	if _, e := svc.credential(src.ID, map[string]any{"sealed_credential": row["sealed_refresh_token"]}); e == nil {
		t.Fatal("refresh密文不能被当作access解开")
	}
	src.Name = "renamed"
	saved, e := svc.Save(t.Context(), src.ID, src)
	if e != nil || !saved.HasRefreshToken {
		t.Fatal("普通修改丢失refresh")
	}
	saved.Credential = "manual-access"
	saved, e = svc.Save(t.Context(), src.ID, saved)
	if e != nil || saved.HasRefreshToken {
		t.Fatal("换access必须清掉旧refresh")
	}
	saved.RefreshToken = "manual-refresh"
	saved, e = svc.Save(t.Context(), src.ID, saved)
	if e != nil || !saved.HasRefreshToken {
		t.Fatal("显式refresh替换失败")
	}
	saved.BaseURL = "https://new.invalid"
	saved, e = svc.Save(t.Context(), src.ID, saved)
	if e != nil || saved.HasRefreshToken || saved.HasCredential {
		t.Fatal("新地址仍持有旧站令牌")
	}
	if _, e = svc.Save(t.Context(), src.ID, Source{Name: "bad", Platform: "newapi", AccountID: "7", SupplierIDs: []string{"a"}, RefreshToken: "refresh", BaseURL: "https://new.invalid"}); e == nil {
		t.Fatal("NewAPI不能配置Sub2刷新令牌")
	}
}

// TestRefreshSuccessfulRotation 验证401触发一次轮换、本人身份核验、重启后新pair继续可用；关闭测试HTTP，无真实密钥。
func TestRefreshSuccessfulRotation(t *testing.T) {
	var refreshCalls, usageCalls atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/usage":
			usageCalls.Add(1)
			if r.Header.Get("Authorization") != "Bearer access-new" {
				w.WriteHeader(401)
				return
			}
			_, _ = w.Write([]byte(`{"code":0,"data":{"items":[],"total":0}}`))
		case "/api/v1/auth/refresh":
			refreshCalls.Add(1)
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["refresh_token"] != "refresh-old" || r.Header.Get("Authorization") != "" {
				t.Error("刷新凭据错误")
			}
			_, _ = w.Write([]byte(`{"code":0,"data":{"access_token":"access-new","refresh_token":"refresh-new","token_type":"Bearer"}}`))
		case "/api/v1/auth/me":
			if r.Header.Get("Authorization") != "Bearer access-new" {
				t.Error("本人接口未使用新授权")
			}
			_, _ = w.Write([]byte(`{"code":0,"data":{"id":7}}`))
		default:
			w.WriteHeader(404)
		}
	}))
	defer up.Close()
	svc, src := authFixture(t, up.URL)
	cap, e := svc.Verify(t.Context(), src.ID)
	if e != nil || !cap.CanSync {
		t.Fatalf("轮换后验证失败:%v", e)
	}
	restarted := &Service{Store: svc.Store, Key: svc.Key}
	if _, e = restarted.Verify(t.Context(), src.ID); e != nil {
		t.Fatal(e)
	}
	if refreshCalls.Load() != 1 || usageCalls.Load() != 3 {
		t.Fatalf("不应重复消费refresh:refresh=%d usage=%d", refreshCalls.Load(), usageCalls.Load())
	}
	_, row, _ := svc.Source(src.ID)
	token, e := svc.credential(src.ID, row)
	if e != nil || token != "access-new" {
		t.Fatal("新access未持久化")
	}
	token, e = svc.credential(src.ID+":refresh", map[string]any{"sealed_credential": row["sealed_refresh_token"]})
	if e != nil || token != "refresh-new" {
		t.Fatal("旋转后的refresh未持久化")
	}
}

// TestRefreshFailurePaths 验证失败包络、错误账号、再次401和重定向均终止轮换并要求重新授权；每案本地HTTP自动关闭。
func TestRefreshFailurePaths(t *testing.T) {
	for _, name := range []string{"refresh_401", "malformed", "missing_refresh", "same_refresh", "numeric_access", "wrong_account", "retry_401", "redirect"} {
		t.Run(name, func(t *testing.T) {
			var calls atomic.Int32
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/v1/usage":
					w.WriteHeader(401)
				case "/api/v1/auth/refresh":
					calls.Add(1)
					switch name {
					case "refresh_401":
						w.WriteHeader(401)
						_, _ = w.Write([]byte("private-provider-error"))
					case "malformed":
						_, _ = w.Write([]byte("bad"))
					case "missing_refresh":
						_, _ = w.Write([]byte(`{"code":0,"data":{"access_token":"new"}}`))
					case "same_refresh":
						_, _ = w.Write([]byte(`{"code":0,"data":{"access_token":"new","refresh_token":"refresh-old"}}`))
					case "numeric_access":
						_, _ = w.Write([]byte(`{"code":0,"data":{"access_token":123,"refresh_token":"new-refresh"}}`))
					case "redirect":
						w.Header().Set("Location", "/leak")
						w.WriteHeader(302)
					default:
						_, _ = w.Write([]byte(`{"code":0,"data":{"access_token":"new","refresh_token":"new-refresh"}}`))
					}
				case "/api/v1/auth/me":
					if name == "wrong_account" {
						_, _ = w.Write([]byte(`{"code":0,"data":{"id":8}}`))
					} else {
						_, _ = w.Write([]byte(`{"code":0,"data":{"id":7}}`))
					}
				default:
					t.Error("不能跟随未知刷新路径")
				}
			}))
			defer up.Close()
			svc, src := authFixture(t, up.URL)
			_, e := svc.Verify(t.Context(), src.ID)
			requireAuthError(t, e, "reauthorization_required")
			_, e = svc.Verify(t.Context(), src.ID)
			requireAuthError(t, e, "reauthorization_required")
			if calls.Load() != 1 {
				t.Fatal("失败后再次消费旧refresh")
			}
			stored, row, _ := svc.Source(src.ID)
			if stored.HasCredential || stored.HasRefreshToken || stored.AuthorizationStatus != "reauthorization_required" || textValue(row["refresh_lease_id"]) != "" {
				t.Fatal("失败授权或租约仍可复用")
			}
		})
	}
}

// TestRefreshLeaseAndFencing 验证租约竞争立即失败、外部操作不占锁、手动替换围栏和崩溃超时不可重放；内存夹具不联网。
func TestRefreshLeaseAndFencing(t *testing.T) {
	svc, src := authFixture(t, "https://fixture.invalid")
	claim, _, e := svc.claimRefresh(t.Context(), src, "access-old")
	if e != nil {
		t.Fatal(e)
	}
	_, _, e = svc.claimRefresh(t.Context(), src, "access-old")
	requireAuthError(t, e, "refresh_busy")
	_, e = svc.currentAccess(t.Context(), src)
	requireAuthError(t, e, "refresh_busy")
	src.Name = "metadata-during-refresh"
	updated, e := svc.Save(t.Context(), src.ID, src)
	if e != nil || updated.AuthorizationStatus != "refreshing" {
		t.Fatal("元数据更新丢失正在刷新状态")
	}
	updated.Credential = "manual-new"
	updated.RefreshToken = "manual-refresh"
	updated, e = svc.Save(t.Context(), src.ID, updated)
	if e != nil {
		t.Fatal(e)
	}
	e = svc.finishRefresh(t.Context(), src, claim, "late-access", "late-refresh", nil)
	requireAuthError(t, e, "reauthorization_required")
	_, row, _ := svc.Source(src.ID)
	token, _ := svc.credential(src.ID, row)
	if token != "manual-new" {
		t.Fatal("迟到响应覆盖管理员授权")
	}
	claim, _, e = svc.claimRefresh(t.Context(), updated, "manual-new")
	if e != nil {
		t.Fatal(e)
	}
	_, row, _ = svc.Source(src.ID)
	row["refresh_lease_until"] = time.Now().Add(-time.Second).Format(time.RFC3339Nano)
	if e = svc.storeAuth(src.ID, row); e != nil {
		t.Fatal(e)
	}
	_, _, e = svc.claimRefresh(t.Context(), updated, "manual-new")
	requireAuthError(t, e, "reauthorization_required")
	e = svc.finishRefresh(t.Context(), updated, claim, "too-late", "too-late-refresh", nil)
	requireAuthError(t, e, "reauthorization_required")
}

// TestRefreshAlreadyChangedAccessAndCancellation 验证已旋转令牌复用新值、来源删除围栏及取消上下文仍落下失效状态；无外部进程。
func TestRefreshAlreadyChangedAccessAndCancellation(t *testing.T) {
	svc, src := authFixture(t, "https://fixture.invalid")
	claim, current, e := svc.claimRefresh(t.Context(), src, "outdated-caller-token")
	if e != nil || claim.Lease != "" || current != "access-old" {
		t.Fatal("最新access不应再次轮换")
	}
	claim, _, e = svc.claimRefresh(t.Context(), src, "access-old")
	if e != nil {
		t.Fatal(e)
	}
	if e = svc.Delete(src.ID); e != nil {
		t.Fatal(e)
	}
	requireAuthError(t, svc.finishRefresh(t.Context(), src, claim, "late", "late-refresh", nil), "not_found")
	svc, src = authFixture(t, "https://fixture.invalid")
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	_, e = svc.refreshAccess(ctx, src, "access-old")
	requireAuthError(t, e, "reauthorization_required")
	stored, _, _ := svc.Source(src.ID)
	if stored.AuthorizationStatus != "reauthorization_required" {
		t.Fatal("取消后不应允许旧refresh重放")
	}
}

// TestSourceUsageContract 验证默认未知、合法版本与平台对应关系；所有数据在内存创建和释放。
func TestSourceUsageContract(t *testing.T) {
	for _, tc := range []struct {
		platform, contract string
		valid              bool
	}{{"newapi", "", true}, {"newapi", "unknown", true}, {"newapi", "newapi_04dfcbb7", true}, {"sub2api", "sub2api_f53641e5", true}, {"newapi", "sub2api_f53641e5", false}, {"sub2api", "newapi_04dfcbb7", false}, {"newapi", "guess", false}} {
		t.Run(tc.platform+tc.contract, func(t *testing.T) {
			svc := Service{Store: memoryStore{}}
			src := fixtureSource()
			src.Platform = tc.platform
			src.UsageContract = tc.contract
			saved, e := svc.Save(t.Context(), "", src)
			if (e == nil) != tc.valid {
				t.Fatalf("契约校验错误:%v", e)
			}
			if e == nil && saved.UsageContract == "" {
				t.Fatal("缺失契约应公开unknown")
			}
		})
	}
}
