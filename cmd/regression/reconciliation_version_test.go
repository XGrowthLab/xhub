package regression

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// TestReconciliationVersionHTTP 验证两平台连接诊断的真实路由、版本字段、失败响应、权限和持久化边界。
// 前置独立 PostgreSQL schema 与本地账单服务；版本缺失不伪造认证，凭据与解析契约保持，结束清理来源和 schema。
func TestReconciliationVersionHTTP(t *testing.T) {
	for _, platform := range []string{"newapi", "sub2api"} {
		t.Run(platform, func(t *testing.T) {
			var mode atomic.Int32
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/api/status", "/api/v1/settings/public":
					if r.Header.Get("Authorization") != "" {
						t.Error("公开版本请求不得附带账单授权")
					}
					if mode.Load() == 1 {
						w.WriteHeader(http.StatusNotFound)
						return
					}
					writeJSON(w, map[string]any{"success": true, "code": 0, "data": map[string]any{"version": "v1.2.3"}})
				case "/api/log/self", "/api/v1/usage":
					if mode.Load() == 2 {
						w.WriteHeader(http.StatusForbidden)
						_, _ = w.Write([]byte("private-error-body"))
						return
					}
					if r.Header.Get("Authorization") != "Bearer regression-version-access" {
						t.Error("账单读取未使用已保存授权")
					}
					writeJSON(w, map[string]any{"success": true, "code": 0, "data": map[string]any{"items": []any{map[string]any{"user_id": 7}}, "total": 1}})
				default:
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer up.Close()
			h := newHarness(t)
			admin := h.adminSession()
			h.ok("POST", "/credentials", admin, map[string]any{"credential_name": "version-connection"})
			source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{
				"name": "Version diagnostic", "platform": platform, "account_id": "7", "supplier_ids": []string{"version-connection"},
				"base_url": up.URL, "credential": "regression-version-access", "usage_contract": "unknown",
			}).json()
			id := source["id"].(string)
			path := "/reconciliation/sources/" + id + "/verify"
			if denied := h.do("POST", path, "", nil); denied.status != http.StatusUnauthorized {
				t.Fatal("匿名用户不能验证账单来源", denied.describe())
			}
			before, err := h.store.GetKV("reconciliation_source", id)
			if err != nil {
				t.Fatal(err)
			}
			beforeJSON, _ := json.Marshal(before)
			got := h.ok("POST", path, admin, nil).json()
			versionPath := "/api/status"
			if platform == "sub2api" {
				versionPath = "/api/v1/settings/public"
			}
			if got["can_sync"] != true || got["sample_count"] != float64(1) || got["upstream_version"] != "v1.2.3" || got["upstream_version_source"] != versionPath {
				t.Fatal("公开连接诊断契约错误", got)
			}
			mode.Store(1)
			unknown := h.ok("POST", path, admin, nil).json()
			if unknown["can_sync"] != true || unknown["upstream_version"] != nil || unknown["upstream_version_source"] != nil {
				t.Fatal("公开版本隐藏时必须保留账单能力且不输出虚构版本", unknown)
			}
			mode.Store(2)
			failed := h.do("POST", path, admin, nil)
			if failed.status != http.StatusBadGateway || strings.Contains(failed.text(), "private-error-body") {
				t.Fatal("账单授权失败必须返回稳定错误，不能回显上游内容", failed.describe())
			}
			after, err := h.store.GetKV("reconciliation_source", id)
			if err != nil {
				t.Fatal(err)
			}
			afterJSON, _ := json.Marshal(after)
			if string(beforeJSON) != string(afterJSON) {
				t.Fatal("探测成功和失败均不能自动写入来源版本、授权或解析契约")
			}
			h.ok("DELETE", "/reconciliation/sources/"+id, admin, nil)
			if missing := h.do("POST", path, admin, nil); missing.status != http.StatusNotFound {
				t.Fatal("删除后的来源不应继续返回旧诊断", missing.describe())
			}
			// 文件导入来源没有账单授权，公开契约只能说明可导入，不能返回已验证同步。
			blank := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "File only", "platform": platform, "account_id": "7", "supplier_ids": []string{"version-connection"}, "base_url": up.URL}).json()
			blankID := blank["id"].(string)
			noAuth := h.ok("POST", "/reconciliation/sources/"+blankID+"/verify", admin, nil).json()
			if noAuth["can_sync"] != false || noAuth["can_import"] != true || noAuth["upstream_version"] != nil {
				t.Fatal("未配置账单授权不能伪装连接成功", noAuth)
			}
			h.ok("DELETE", "/reconciliation/sources/"+blankID, admin, nil)
			h.ok("DELETE", "/credentials/version-connection", admin, nil)
		})
	}
}
