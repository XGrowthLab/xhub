package regression

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/gateway"
)

// TestReconciliationRefreshHTTP 验证真实API与PostgreSQL完成401刷新、独立加密、本人账号校验和重启读取。
// 仅使用本地授权模拟器；harness结束删除私有schema，HTTP服务器随测试关闭，不读取生产凭据。
func TestReconciliationRefreshHTTP(t *testing.T) {
	var refreshCalls atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/usage":
			if r.Header.Get("Authorization") != "Bearer regression-access-new" {
				w.WriteHeader(401)
				return
			}
			writeJSON(w, map[string]any{"code": 0, "data": map[string]any{"items": []any{}, "total": 0}})
		case "/api/v1/auth/refresh":
			refreshCalls.Add(1)
			var body map[string]string
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body["refresh_token"] != "regression-refresh-old" {
				t.Error("后台未提交已授权refresh")
			}
			writeJSON(w, map[string]any{"code": 0, "data": map[string]any{"access_token": "regression-access-new", "refresh_token": "regression-refresh-new", "token_type": "Bearer"}})
		case "/api/v1/auth/me":
			writeJSON(w, map[string]any{"code": 0, "data": map[string]any{"id": 7}})
		default:
			w.WriteHeader(404)
		}
	}))
	defer up.Close()
	h := newHarness(t)
	h.store.DB.SetMaxOpenConns(1)
	admin := h.adminSession()
	h.ok("POST", "/credentials", admin, map[string]any{"credential_name": "auth-connection"})
	source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Auth", "platform": "sub2api", "account_id": "7", "supplier_ids": []string{"auth-connection"}, "base_url": up.URL, "credential": "regression-access-old", "refresh_token": "regression-refresh-old", "usage_contract": "sub2api_f53641e5"}).json()
	id := source["id"].(string)
	if source["has_refresh_token"] != true || source["refresh_token"] != nil || source["authorization_status"] != "configured" {
		t.Fatalf("新授权公开契约错误:%+v", source)
	}
	verified := h.ok("POST", "/reconciliation/sources/"+id+"/verify", admin, nil).json()
	if verified["can_sync"] != true {
		t.Fatal("刷新后不可采集")
	}
	stored, e := h.store.GetKV("reconciliation_source", id)
	if e != nil {
		t.Fatal(e)
	}
	encoded, _ := json.Marshal(stored)
	for _, secret := range []string{"regression-access-old", "regression-access-new", "regression-refresh-old", "regression-refresh-new"} {
		if strings.Contains(string(encoded), secret) {
			t.Fatal("数据库保存了明文授权")
		}
	}
	if stored["sealed_credential"] == stored["sealed_refresh_token"] || stored["authorization_status"] != "configured" {
		t.Fatal("独立密文或状态错误")
	}
	restarted := gateway.New(h.gw.Cfg, h.store, h.db)
	server := httptest.NewServer(restarted.Handler())
	defer server.Close()
	original := h.server
	h.server = server
	h.ok("POST", "/reconciliation/sources/"+id+"/verify", admin, nil)
	h.server = original
	if refreshCalls.Load() != 1 {
		t.Fatal("重启后不应重复消费旧refresh")
	}
	list := h.ok("GET", "/reconciliation/sources", admin, nil).text()
	if strings.Contains(list, "sealed_") || strings.Contains(list, "regression-refresh") {
		t.Fatal("公开列表泄漏授权")
	}
	h.ok("DELETE", "/reconciliation/sources/"+id, admin, nil)
}

// TestReconciliationRefreshConcurrentHTTP 验证真实数据库租约阻止重复刷新，网络不占配置锁，管理员换密钥后迟到响应不可覆盖。
// 前置两个并发后台请求和可暂停的本地刷新服务；结束释放等待、关闭服务器、自动清理独立schema。
func TestReconciliationRefreshConcurrentHTTP(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	var refreshCalls atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/usage":
			if r.Header.Get("Authorization") != "Bearer manual-access" {
				w.WriteHeader(401)
				return
			}
			writeJSON(w, map[string]any{"code": 0, "data": map[string]any{"items": []any{}, "total": 0}})
		case "/api/v1/auth/refresh":
			if refreshCalls.Add(1) == 1 {
				close(started)
			}
			<-release
			writeJSON(w, map[string]any{"code": 0, "data": map[string]any{"access_token": "late-access", "refresh_token": "late-refresh"}})
		case "/api/v1/auth/me":
			writeJSON(w, map[string]any{"code": 0, "data": map[string]any{"id": 7}})
		default:
			w.WriteHeader(404)
		}
	}))
	defer up.Close()
	released := false
	defer func() {
		if !released {
			close(release)
		}
	}()
	h := newHarness(t)
	h.store.DB.SetMaxOpenConns(1)
	admin := h.adminSession()
	h.ok("POST", "/credentials", admin, map[string]any{"credential_name": "auth-concurrent"})
	source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Concurrent Auth", "platform": "sub2api", "account_id": "7", "supplier_ids": []string{"auth-concurrent"}, "base_url": up.URL, "credential": "old-access", "refresh_token": "old-refresh"}).json()
	id := source["id"].(string)
	completed := make(chan int, 1)
	go func() { completed <- h.do("POST", "/reconciliation/sources/"+id+"/verify", admin, nil).status }()
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("刷新没有进入锁外网络阶段")
	}
	busy := h.do("POST", "/reconciliation/sources/"+id+"/verify", admin, nil)
	if busy.status != 409 || !strings.Contains(busy.text(), "reconciliation_refresh_busy") {
		t.Fatalf("竞争必须立即返回busy:%s", busy.describe())
	}
	source["name"] = "Metadata during refresh"
	changed := h.ok("PUT", "/reconciliation/sources/"+id, admin, source).json()
	if changed["authorization_status"] != "refreshing" || changed["has_refresh_token"] != true {
		t.Fatal("元数据保存丢失refresh租约")
	}
	source["credential"], source["refresh_token"] = "manual-access", "manual-refresh"
	h.ok("PUT", "/reconciliation/sources/"+id, admin, source)
	close(release)
	released = true
	select {
	case code := <-completed:
		if code != 401 {
			t.Fatalf("迟到刷新应被配置围栏拒绝:%d", code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("迟到刷新未结束")
	}
	h.ok("POST", "/reconciliation/sources/"+id+"/verify", admin, nil)
	if refreshCalls.Load() != 1 {
		t.Fatal("同来源同时消费了多次refresh")
	}
	h.ok("DELETE", "/reconciliation/sources/"+id, admin, nil)
}

// TestReconciliationRefreshFailureHTTP 验证真实事务提交失效状态后仍返回401，重复验证不重用已失败refresh。
// 使用单连接池和本地失败服务，避免内存夹具掩盖回滚问题；私有schema和HTTP服务器自动清理。
func TestReconciliationRefreshFailureHTTP(t *testing.T) {
	var calls atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/auth/refresh" {
			calls.Add(1)
		}
		w.WriteHeader(401)
		_, _ = w.Write([]byte("provider-secret-must-not-escape"))
	}))
	defer up.Close()
	h := newHarness(t)
	h.store.DB.SetMaxOpenConns(1)
	admin := h.adminSession()
	h.ok("POST", "/credentials", admin, map[string]any{"credential_name": "failed-auth"})
	source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Failed auth", "platform": "sub2api", "account_id": "7", "supplier_ids": []string{"failed-auth"}, "base_url": up.URL, "credential": "old-access", "refresh_token": "old-refresh"}).json()
	id := source["id"].(string)
	for i := 0; i < 2; i++ {
		got := h.do("POST", "/reconciliation/sources/"+id+"/verify", admin, nil)
		if got.status != 401 || !strings.Contains(got.text(), "reconciliation_reauthorization_required") || strings.Contains(got.text(), "provider-secret") {
			t.Fatalf("失败授权返回不正确:%s", got.describe())
		}
	}
	stored, e := h.store.GetKV("reconciliation_source", id)
	if e != nil {
		t.Fatal(e)
	}
	if stored["authorization_status"] != "reauthorization_required" || stored["has_refresh_token"] != false || stored["has_credential"] != false || calls.Load() != 1 {
		t.Fatal("事务回滚了失效状态或重复消费refresh")
	}
	h.ok("DELETE", "/reconciliation/sources/"+id, admin, nil)
}
