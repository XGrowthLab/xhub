package regression

import (
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const versionUpdatePath = "/admin/version-update"

// TestVersionUpdateAdminBoundary 使用 PostgreSQL 网关和 Unix HTTP 夹具验证权限、输入契约及脱敏错误。
// 平台管理员可升级和设置渠道，普通成员、主密钥和非法目标均被拦截。清理独立 schema、socket 和监听器。
func TestVersionUpdateAdminBoundary(t *testing.T) {
	directory, err := os.MkdirTemp("/tmp", "xhub-updater-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(directory) })
	socket := filepath.Join(directory, "agent.sock")
	ln, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	seen := make(chan map[string]string, 1)
	var sourceBuild atomic.Bool
	var prepareFailure atomic.Bool
	agent := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/status":
			if prepareFailure.Load() {
				_, _ = w.Write([]byte(`{"enabled":true,"stage":"failed","error":"prepare_failed","preparation":{"service":"console","reason":"registry_auth","stderr":"private host error","command":"private pull"}}`))
				return
			}
			if sourceBuild.Load() {
				_, _ = w.Write([]byte(`{"enabled":true,"current_build":{"revision":"` + strings.Repeat("1", 40) + `","main":true,"path":"secret"}}`))
				return
			}
			_, _ = w.Write([]byte(`{"enabled":true,"stage":"idle","current":"v0.1.0-beta.1","host_path":"secret","candidate":{"version":"v0.1.0-beta.2","revision":"` + strings.Repeat("1", 40) + `","compatible":true,"database_expansion":true,"sql":"secret"}}`))
		case "/apply":
			var target map[string]string
			if err := json.NewDecoder(r.Body).Decode(&target); err != nil {
				w.WriteHeader(400)
				return
			}
			seen <- target
			w.WriteHeader(202)
			_, _ = w.Write([]byte("{\"enabled\":true,\"stage\":\"pulling\"}"))
		case "/channel":
			var target map[string]string
			if err := json.NewDecoder(r.Body).Decode(&target); err != nil {
				w.WriteHeader(400)
				return
			}
			seen <- target
			_, _ = w.Write([]byte("{\"enabled\":true,\"channel\":\"beta\",\"channel_switch_enabled\":true}"))
		case "/rollback":
			w.WriteHeader(503)
			_, _ = w.Write([]byte("private host write error"))
		default:
			w.WriteHeader(409)
		}
	})}
	t.Cleanup(func() { _ = agent.Close() })
	go func() { _ = agent.Serve(ln) }()
	t.Setenv("XHUB_UPDATE_SOCKET", socket)
	h := newHarness(t)
	admin := h.adminSession()
	tenant := h.newTenant(t, admin, "updates")
	member := h.signIn(t, tenant)
	version := map[string]any{"version": "v0.1.0-beta.2", "revision": strings.Repeat("1", 40)}
	channel := map[string]any{"channel": "beta"}
	for _, tc := range []struct {
		token  string
		status int
	}{{"", 401}, {member, 403}, {h.master, 403}} {
		r := h.do("POST", versionUpdatePath+"/apply", tc.token, version)
		if r.status != tc.status {
			t.Fatalf("permission denied request got %d, want %d", r.status, tc.status)
		}
		if r := h.do("POST", versionUpdatePath+"/channel", tc.token, channel); r.status != tc.status {
			t.Fatalf("channel permission denied request got %d, want %d", r.status, tc.status)
		}
	}
	r := h.do("GET", versionUpdatePath, admin, nil)
	if r.status != 200 || r.json()["current"] != "v0.1.0-beta.1" || r.json()["host_path"] != nil {
		t.Fatalf("unexpected version state: %+v", r)
	}
	candidate, _ := r.json()["candidate"].(map[string]any)
	if candidate["database_expansion"] != true || candidate["sql"] != nil {
		t.Fatalf("管理员页面的迁移提示缺失或暴露内部指令: %+v", r)
	}
	if resp := h.do("POST", versionUpdatePath+"/apply", admin, map[string]any{"version": version["version"], "revision": version["revision"], "database_expansion": true}); resp.status != 400 {
		t.Fatalf("客户端不能自行批准数据库变化: %d", resp.status)
	}
	prepareFailure.Store(true)
	failed := h.do("GET", versionUpdatePath, admin, nil)
	detail, _ := failed.json()["preparation"].(map[string]any)
	if failed.status != 200 || failed.json()["error"] != "prepare_failed" || len(detail) != 2 ||
		detail["service"] != "console" || detail["reason"] != "registry_auth" || strings.Contains(failed.text(), "private") {
		t.Fatalf("管理员应只看到镜像服务和拒绝类别：%s", failed.text())
	}
	if denied := h.do("GET", versionUpdatePath, member, nil); denied.status != 403 || strings.Contains(denied.text(), "registry_auth") {
		t.Fatalf("普通成员不应看到主机镜像诊断：%d", denied.status)
	}
	prepareFailure.Store(false)
	sourceBuild.Store(true)
	buildState := h.do("GET", versionUpdatePath, admin, nil)
	build, _ := buildState.json()["current_build"].(map[string]any)
	if buildState.status != 200 || buildState.json()["current"] != nil ||
		build["revision"] != strings.Repeat("1", 40) || build["main"] != true || len(build) != 2 {
		t.Fatalf("unexpected running build: %+v", buildState)
	}
	if r := h.do("GET", versionUpdatePath, member, nil); r.status != 403 {
		t.Fatalf("member version status got %d, want 403", r.status)
	}
	invalid := h.do("POST", versionUpdatePath+"/apply", admin, map[string]any{"image": "external"})
	if invalid.status != 400 {
		t.Fatalf("arbitrary image got %d", invalid.status)
	}
	if invalid := h.do("POST", versionUpdatePath+"/channel", admin, map[string]any{"channel": "other"}); invalid.status != 400 {
		t.Fatalf("invalid channel got %d", invalid.status)
	}
	if len(seen) != 0 {
		t.Fatal("rejected requests reached the update agent")
	}
	applied := h.do("POST", versionUpdatePath+"/apply", admin, version)
	if applied.status != 202 || applied.json()["stage"] != "pulling" {
		t.Fatalf("apply response: %+v", applied)
	}
	select {
	case request := <-seen:
		if request["version"] != version["version"] || request["revision"] != version["revision"] || request["actor"] == "" || len(request) != 3 {
			t.Fatalf("invalid host payload: %v", request)
		}
	case <-time.After(time.Second):
		t.Fatal("verified operation did not reach the agent")
	}
	changed := h.do("POST", versionUpdatePath+"/channel", admin, channel)
	if changed.status != 200 || changed.json()["channel"] != "beta" || changed.json()["channel_switch_enabled"] != true {
		t.Fatalf("channel response: %+v", changed)
	}
	select {
	case request := <-seen:
		if request["channel"] != "beta" || request["actor"] == "" || len(request) != 2 {
			t.Fatalf("invalid channel payload: %v", request)
		}
	case <-time.After(time.Second):
		t.Fatal("channel operation did not reach the agent")
	}
	if r := h.do("POST", versionUpdatePath+"/check", admin, map[string]any{}); r.status != 409 {
		t.Fatalf("concurrent operation got %d", r.status)
	}
	if unavailable := h.do("POST", versionUpdatePath+"/rollback", admin, map[string]any{"version": "v0.1.0-beta.1"}); unavailable.status != 503 ||
		!strings.Contains(unavailable.text(), "update_agent_unavailable") || strings.Contains(unavailable.text(), "private host") {
		t.Fatalf("host write failure should be handled without private details: %+v", unavailable)
	}
	_ = agent.Close()
	if r := h.do("GET", versionUpdatePath, admin, nil); r.status != 503 {
		t.Fatalf("offline executor got %d", r.status)
	}
}
