package gateway

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// TestCORSExposesUpstreamRequestIDs 验证跨域调用可以从 HTTP 响应读取供应商与网关查单 ID。
// 参数 t 为测试上下文；使用内存请求验证正常 Origin 和缺省 Origin，无网络或持久化状态。
func TestCORSExposesUpstreamRequestIDs(t *testing.T) {
	request := httptest.NewRequest(http.MethodPost, "/v1/messages", nil)
	withoutOrigin := httptest.NewRecorder()
	setCORS(withoutOrigin, request)
	if exposed := withoutOrigin.Header().Get("Access-Control-Expose-Headers"); exposed != "" {
		t.Fatalf("无 Origin 请求不应写 CORS 头: %q", exposed)
	}

	request.Header.Set("Origin", "https://console.example.test")
	response := httptest.NewRecorder()
	setCORS(response, request)
	exposed := "," + strings.ReplaceAll(strings.ToLower(response.Header().Get("Access-Control-Expose-Headers")), " ", "") + ","
	for _, name := range []string{"x-litellm-call-id", "x-oneapi-request-id", "request-id", "x-request-id", "x-amzn-requestid", "x-client-request-id", "x-amz-cf-id"} {
		if !strings.Contains(exposed, ","+name+",") {
			t.Errorf("浏览器无法读取查单头 %s", name)
		}
	}
}

// TestCORSExposesBudgetExportMetadata 验证独立控制台能读取财务导出的文件名和快照版本；
// 前置仅内存请求，正常跨源和无Origin边界均不改变鉴权或公开原始文件，无资源需要清理。
func TestCORSExposesBudgetExportMetadata(t *testing.T) {
	for _, origin := range []string{"", "https://console.example.test"} {
		r := httptest.NewRequest(http.MethodGet, "/budget-cycles/export", nil)
		r.Header.Set("Origin", origin)
		w := httptest.NewRecorder()
		setCORS(w, r)
		exposed := "," + strings.ReplaceAll(strings.ToLower(w.Header().Get("Access-Control-Expose-Headers")), " ", "") + ","
		for _, name := range []string{"content-disposition", "x-export-id", "x-export-version", "x-export-created-at"} {
			if got := strings.Contains(exposed, ","+name+","); got != (origin != "") {
				t.Errorf("报表元数据跨源可见性错误：origin=%q header=%s exposed=%v", origin, name, got)
			}
		}
	}
}
