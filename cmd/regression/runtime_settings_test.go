package regression

import (
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/gateway"
)

// TestRuntimeSettingsContract 通过真实后台覆盖权限、持久化重读、非法整包拒绝及恢复默认。
// 前置私有 PostgreSQL schema；清理由 harness 完成，不改生产或共享设置。
func TestRuntimeSettingsContract(t *testing.T) {
	h := newHarness(t)
	admin := h.adminSession()
	user := h.provision(t, admin, "runtime-contract")
	endpoint := "/admin/runtime-settings"
	for _, key := range []string{"", user.session, user.key} {
		if r := h.do("PUT", endpoint, key, map[string]any{}); r.status != 401 && r.status != 403 {
			t.Fatalf("无管理权限写入未拒绝: %s", r.describe())
		}
	}
	original := h.ok("GET", endpoint, admin, nil).json()
	if original["stored"] != false {
		t.Fatal("新库不应存在运行覆盖")
	}
	policy := map[string]any{"max_attempts": 2, "timeout_seconds": 90, "failure_threshold": 0, "cooldown_seconds": 0}
	patch := map[string]any{"retry_policy": policy, "usage_spool_max_bytes": 2 << 30}
	h.ok("PUT", endpoint, admin, patch)
	for _, invalid := range []map[string]any{{"usage_spool_max_bytes": 1}, {"retry_policy": map[string]any{"timeout_seconds": 90}}, {"arbitrary": true}, {"retry_policy": map[string]any{"max_attempts": 1, "timeout_seconds": 0, "failure_threshold": 0, "cooldown_seconds": 0}}} {
		if r := h.do("PUT", endpoint, admin, invalid); r.status != 400 {
			t.Fatalf("非法覆盖未拒绝: %s", r.describe())
		}
	}
	r := h.ok("GET", endpoint, admin, nil).json()
	if r["retry_policy"].(map[string]any)["timeout_seconds"] != float64(90) {
		t.Fatal("非法更新破坏已保存设置")
	}
	// 新建第二个服务器对象共享本测试库，证明配置不依赖原进程内存；独立关闭监听器，不清空库。
	other := gateway.New(h.gw.Cfg, h.store, h.db)
	server := httptest.NewServer(other.Handler())
	defer server.Close()
	oldServer := h.server
	h.server = server
	persisted := h.ok("GET", endpoint, admin, nil).json()
	h.server = oldServer
	if persisted["spool"].(map[string]any)["max_bytes"] != float64(2<<30) {
		t.Fatal("新实例未读取持久容量")
	}
	for _, path := range []string{"/config/field/update", "/config/field/delete"} {
		if r := h.do("POST", path, admin, map[string]any{"config_type": "runtime_settings", "field_name": "defaults", "field_value": patch}); r.status != 400 {
			t.Fatalf("通用配置接口绕过校验: %s", r.describe())
		}
	}
	// 模拟存储中残留非法数据：读取必须明确失败，管理员仍能通过完整有效覆盖恢复。
	if err := h.store.PutConfig("runtime_settings", "defaults", "invalid-fixture"); err != nil {
		t.Fatal(err)
	}
	if got := h.do("GET", endpoint, admin, nil); got.status != 503 {
		t.Fatalf("损坏配置不得伪装成默认设置: %s", got.describe())
	}
	h.ok("PUT", endpoint, admin, map[string]any{"retry_policy": nil, "usage_spool_max_bytes": nil})
	if got := h.ok("GET", endpoint, admin, nil).json()["retry_policy"].(map[string]any)["timeout_seconds"]; got != float64(600) {
		t.Fatalf("未恢复内置超时: %v", got)
	}
}

// TestRuntimeSettingsTimeout 通过真实HTTP出站验证系统默认与模板覆盖，并确认短超时确实取消等待。
// 使用本地慢上游、隔离身份与数据库；所有服务和数据由测试关闭清理。
func TestRuntimeSettingsTimeout(t *testing.T) {
	var calls atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		select {
		case <-time.After(200 * time.Millisecond):
			w.Header().Set("Content-Type", "application/json")
			writeJSON(w, chatAnswer("runtime-timeout", nil))
		case <-r.Context().Done():
			return
		}
	}))
	defer up.Close()
	dep := chatDeployment("runtime-timeout")
	dep.LiteLLMParams["api_base"] = up.URL
	h := newHarness(t, dep)
	admin := h.adminSession()
	owner := h.openScope(t, admin, "runtime-timeout")
	h.ok("PUT", "/admin/runtime-settings", admin, map[string]any{"retry_policy": map[string]any{"max_attempts": 1, "timeout_seconds": 0.05, "failure_threshold": 0, "cooldown_seconds": 0}})
	if r := h.do("POST", "/v1/chat/completions", owner.key, chatRequest("runtime-timeout", "Check the configured timeout.")); r.status != 502 {
		t.Fatalf("系统短超时未在真实出站生效: %s", r.describe())
	}
	explicit := routeTemplate(t, h, admin, "explicit-timeout", routeTemplateBody([]any{}, 1, 2, 0, 0))
	bindTemplate(t, h, admin, "key", owner.keyID, explicit)
	h.ok("POST", "/v1/chat/completions", owner.key, chatRequest("runtime-timeout", "Check the template override."))
	inherited := routeTemplate(t, h, admin, "inherit-timeout", map[string]any{"model_routes": []any{}})
	bindTemplate(t, h, admin, "key", owner.keyID, inherited)
	if r := h.do("POST", "/v1/chat/completions", owner.key, chatRequest("runtime-timeout", "Check inheritance.")); r.status != 502 {
		t.Fatalf("模板未恢复继承: %s", r.describe())
	}
	h.ok("PUT", "/admin/runtime-settings", admin, map[string]any{})
	h.ok("POST", "/v1/chat/completions", owner.key, chatRequest("runtime-timeout", "Check reset."))
	if calls.Load() != 4 {
		t.Fatalf("实际出站次数错误: %d", calls.Load())
	}
	h.flushSpend()
}

// TestRuntimeSettingsCapacity 通过真实出站与文件持久化验证扩容、缩容、在途恢复启动容量及旧请求结算。
// 一笔请求占16MiB，私有队列从16MiB扩至48MiB（包含失败日志余量）；finally释放上游、关闭队列并删除临时目录/schema。
func TestRuntimeSettingsCapacity(t *testing.T) {
	t.Setenv("XHUB_USAGE_SPOOL_DIR", t.TempDir())
	t.Setenv("XHUB_USAGE_SPOOL_MAX_BYTES", "16777216")
	started := make(chan struct{}, 4)
	release := make(chan struct{})
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		started <- struct{}{}
		<-release
		w.Header().Set("Content-Type", "application/json")
		writeJSON(w, chatAnswer("runtime-capacity", nil))
	}))
	defer up.Close()
	dep := chatDeployment("runtime-capacity")
	dep.LiteLLMParams["api_base"] = up.URL
	h := newHarness(t, dep)
	defer close(release)
	admin := h.adminSession()
	owner := h.openScope(t, admin, "runtime-capacity")
	done := make(chan int, 2)
	// start 发送独立真实HTTP请求并等到上游收到；参数为提示词，失败超时定位准入，结束统一释放。
	start := func(prompt string) {
		t.Helper()
		go func() {
			r := h.do("POST", "/v1/chat/completions", owner.key, chatRequest("runtime-capacity", prompt))
			done <- r.status
		}()
		select {
		case <-started:
		case <-time.After(5 * time.Second):
			t.Fatal("请求没有到达本地上游")
		}
	}
	start("Keep the first request open.")
	if r := h.do("POST", "/v1/chat/completions", owner.key, chatRequest("runtime-capacity", "Check full capacity.")); r.status != 503 {
		t.Fatalf("满队列未拒绝: %s", r.describe())
	}
	h.ok("PUT", "/admin/runtime-settings", admin, map[string]any{"usage_spool_max_bytes": 48 << 20})
	start("Keep the second request open.")
	h.ok("PUT", "/admin/runtime-settings", admin, map[string]any{"usage_spool_max_bytes": 16 << 20})
	if r := h.do("POST", "/v1/chat/completions", owner.key, chatRequest("runtime-capacity", "Check reduced capacity.")); r.status != 503 {
		t.Fatalf("缩容未限制新请求: %s", r.describe())
	}
	// 写盘容量曾扩到 48 MiB 以保护在途请求，撤销在线设置时仍应按启动的一个槽准入。
	reset := h.ok("PUT", "/admin/runtime-settings", admin, map[string]any{}).json()["spool"].(map[string]any)
	if reset["source"] != "startup" || reset["max_bytes"] != float64(16<<20) || reset["empty_capacity"] != float64(1) {
		t.Fatalf("恢复启动容量时误用了扩容后的写盘上限: %v", reset)
	}
	if r := h.do("POST", "/v1/chat/completions", owner.key, chatRequest("runtime-capacity", "Check restored startup capacity.")); r.status != 503 {
		t.Fatalf("恢复启动上限后仍有两笔在途，应拒绝新请求: %s", r.describe())
	}
	release <- struct{}{}
	release <- struct{}{}
	for range 2 {
		if status := <-done; status != 200 {
			t.Fatalf("缩容破坏在途交付: %d", status)
		}
	}
	h.flushSpend()
	state := h.ok("GET", "/admin/runtime-settings", admin, nil).json()["spool"].(map[string]any)["status"].(map[string]any)
	if state["Pending"] != float64(0) || state["Reserved"] != float64(0) {
		t.Fatalf("账单未结算或泄漏预留: %v", state)
	}
}
