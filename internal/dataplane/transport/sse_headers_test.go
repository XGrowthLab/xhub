package transport

import (
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
)

// TestBypassSSECacheHeaders 验证原生SSE正常和错误响应都保留缓存限制并禁止代理重组；JSON不被修改。
// 前置内存供应商响应，分别覆盖WriteThrough错误正文与直接头复制，无外部服务和持久数据。
func TestBypassSSECacheHeaders(t *testing.T) {
	for _, status := range []int{200, 500} {
		for _, contentType := range []string{"text/event-stream; charset=utf-8", "application/json"} {
			t.Run(http.StatusText(status)+contentType, func(t *testing.T) {
				w := httptest.NewRecorder()
				WriteThrough(w, ForwardResponse{StatusCode: status, Header: http.Header{"Content-Type": {contentType}, "Cache-Control": {"private, no-store"}}, Body: []byte("event: error\ndata: {}\n\n")})
				want := "private, no-store"
				if contentType != "application/json" {
					want += ", no-transform"
				}
				if w.Code != status || w.Header().Get("Cache-Control") != want {
					t.Fatalf("原生状态/缓存头被改变: status=%d header=%v", w.Code, w.Header())
				}
			})
		}
	}
}

// TestWriteThroughErrorCorrelationIDs 验证收到错误时保留多值查单头，并覆盖成功和上游缺头边界。
// 参数 t 为测试上下文；前置内存响应，通过 WriteThrough 写出后核对头，无服务或数据需要清理。
func TestWriteThroughErrorCorrelationIDs(t *testing.T) {
	upstream := http.Header{}
	upstream.Add("X-Client-Request-Id", "vendor-first")
	upstream.Add("X-Client-Request-Id", "vendor-second")
	upstream.Set("X-Amz-Cf-Id", "edge-id==")
	upstream.Set("Set-Cookie", "session=private")
	for _, tc := range []struct {
		name   string
		status int
		header http.Header
		client []string
		edge   []string
	}{
		{"502", http.StatusBadGateway, upstream, []string{"vendor-first", "vendor-second"}, []string{"edge-id=="}},
		{"504", http.StatusGatewayTimeout, http.Header{"X-Amz-Cf-Id": {"edge-id=="}}, nil, []string{"edge-id=="}},
		{"success", http.StatusOK, upstream, nil, nil},
		{"below error boundary", 399, upstream, nil, nil},
		{"first error status", http.StatusBadRequest, upstream, []string{"vendor-first", "vendor-second"}, []string{"edge-id=="}},
		{"unset status", 0, upstream, nil, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			WriteThrough(w, ForwardResponse{StatusCode: tc.status, Header: tc.header})
			if got := w.Header().Values("X-Client-Request-Id"); !slices.Equal(got, tc.client) {
				t.Errorf("供应商客户端请求 ID 不符: got %q, want %q", got, tc.client)
			}
			if got := w.Header().Values("X-Amz-Cf-Id"); !slices.Equal(got, tc.edge) {
				t.Errorf("CloudFront 请求 ID 不符: got %q, want %q", got, tc.edge)
			}
			if w.Header().Get("Set-Cookie") != "" {
				t.Error("上游 Cookie 不得传给调用方")
			}
		})
	}
}
