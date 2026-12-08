package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

// browserQuotaApprovalControl 在独立浏览器夹具中触发真实审批通知投递；生产程序不包含本测试控制路由。
// dispatch 接收请求上下文并执行生产扫描器；只接受明确启用的 POST，不读取或改写申请和额度。
func browserQuotaApprovalControl(w http.ResponseWriter, r *http.Request, dispatch func(context.Context) error, enabled bool) bool {
	if r.URL.Path != "/quota-approvals/dispatch" {
		return false
	}
	if !enabled {
		http.NotFound(w, r)
		return true
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return true
	}
	if err := dispatch(r.Context()); err != nil {
		http.Error(w, "approval notification dispatch failed", http.StatusServiceUnavailable)
		return true
	}
	_ = json.NewEncoder(w).Encode(map[string]bool{"dispatched": true})
	return true
}

// TestBrowserQuotaApprovalControl 验证测试专用投递开关、请求方法和失败响应；内存回调计数，无数据库或待清理资源。
// 正常 POST 仅调用一次扫描器，禁用或错误路径不触发投递，扫描失败保持可观察的 503。
func TestBrowserQuotaApprovalControl(t *testing.T) {
	for _, tc := range []struct {
		name, method, path string
		enabled, fail      bool
		status, calls      int
		handled            bool
	}{
		{"dispatch", "POST", "/quota-approvals/dispatch", true, false, 200, 1, true},
		{"disabled", "POST", "/quota-approvals/dispatch", false, false, 404, 0, true},
		{"method", "GET", "/quota-approvals/dispatch", true, false, 405, 0, true},
		{"failure", "POST", "/quota-approvals/dispatch", true, true, 503, 1, true},
		{"other", "POST", "/other", true, false, 200, 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := 0
			// dispatch 只统计本用例的调用和故障，不向外部服务发送任何消息。
			dispatch := func(context.Context) error {
				calls++
				if tc.fail {
					return errors.New("isolated dispatch failure")
				}
				return nil
			}
			w := httptest.NewRecorder()
			handled := browserQuotaApprovalControl(w, httptest.NewRequest(tc.method, tc.path, nil), dispatch, tc.enabled)
			if handled != tc.handled || w.Code != tc.status || calls != tc.calls {
				t.Fatalf("审批投递控制行为错误: handled=%v status=%d calls=%d", handled, w.Code, calls)
			}
		})
	}
}
