package regression

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// TestModelContractInlinePDFRealGateway 验证三种入口经真实网关、隔离数据库与 Chat 上游保持 PDF 字节并结算。
// 参数 t 为回归上下文；覆盖同步、流式、工具、权限和上游拒绝。仅使用合成文件与临时密钥，harness 清理数据库和服务。
func TestModelContractInlinePDFRealGateway(t *testing.T) {
	data := base64.StdEncoding.EncodeToString([]byte("%PDF-1.4\n" + strings.Repeat("synthetic", 1024) + "\n%%EOF"))
	var calls atomic.Int32
	var reject atomic.Bool
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var body map[string]any
		if json.NewDecoder(r.Body).Decode(&body) != nil {
			t.Error("上游无法解析 JSON")
			w.WriteHeader(400)
			return
		}
		encoded, _ := json.Marshal(body["messages"])
		if !strings.Contains(string(encoded), `"file_data":"data:application/pdf;base64,`+data+`"`) || !strings.Contains(string(encoded), `"filename":"fixture.pdf"`) {
			t.Error("PDF 文件或名称未完整到达上游")
			w.WriteHeader(400)
			return
		}
		if reject.Load() {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":{"message":"PDF input unavailable","type":"invalid_request_error"}}`)
			return
		}
		if body["tools"] != nil {
			if !strings.Contains(string(mustJSON(body["tools"])), `"name":"summarize_file"`) {
				t.Error("PDF 请求的工具名丢失")
			}
			writeChatAgentResponse(w, "chatcmpl_pdf", "", "summarize_file", `{}`, body["stream"] == true)
			return
		}
		writeChatAgentResponse(w, "chatcmpl_pdf", "PDF_OK", "", "", body["stream"] == true)
	}))
	t.Cleanup(up.Close)
	dep := hardBudgetDeployment("pdf-bridge")
	dep.LiteLLMParams["api_base"] = up.URL
	h := newHarness(t, dep)
	admin := h.adminSession()
	owner := h.openScope(t, admin, "pdf-owner")
	control := map[string]any{"model": dep.ModelName, "messages": []any{map[string]any{"role": "user", "content": []any{
		map[string]any{"type": "text", "text": "Read this PDF."},
		map[string]any{"type": "file", "file": map[string]any{"filename": "fixture.pdf", "file_data": "data:application/pdf;base64," + data}},
	}}}}
	h.setKeyBudget(t, admin, owner.key, 0)
	if r := h.do("POST", "/v1/chat/completions", owner.key, control); r.status != 403 || calls.Load() != 0 {
		t.Fatalf("PDF 请求绕过了零预算: %d", r.status)
	}
	if r := h.do("POST", "/v1/chat/completions", "sk-invalid", control); r.status != 401 || calls.Load() != 0 {
		t.Fatalf("PDF 请求绕过了密钥校验: %d", r.status)
	}
	h.setKeyBudget(t, admin, owner.key, 1)
	h.ok("PUT", "/account/log-capture", owner.session, map[string]any{"enabled": true})
	schema := map[string]any{"type": "object", "properties": map[string]any{}}
	function := map[string]any{"name": "summarize_file", "parameters": schema}
	for _, tc := range []struct {
		path, field, terminal string
		part, tool            map[string]any
	}{
		{"/v1/chat/completions", "messages", "[DONE]",
			map[string]any{"type": "file", "file": map[string]any{"filename": "fixture.pdf", "file_data": "data:application/pdf;base64," + data}},
			map[string]any{"type": "function", "function": function}},
		{"/v1/responses", "input", "response.completed",
			map[string]any{"type": "input_file", "filename": "fixture.pdf", "file_data": "data:application/pdf;base64," + data},
			map[string]any{"type": "function", "name": "summarize_file", "parameters": schema}},
		{"/v1/messages", "messages", "message_stop",
			map[string]any{"type": "document", "title": "fixture.pdf", "source": map[string]any{"type": "base64", "media_type": "application/pdf", "data": data}},
			map[string]any{"name": "summarize_file", "input_schema": schema}},
	} {
		for _, stream := range []bool{false, true} {
			for _, tool := range []bool{false, true} {
				t.Run(fmt.Sprintf("%s/stream=%t/tool=%t", tc.path, stream, tool), func(t *testing.T) {
					before := calls.Load()
					body := map[string]any{"model": dep.ModelName, "stream": stream, tc.field: []any{map[string]any{"role": "user", "content": []any{tc.part}}}}
					if tc.path == "/v1/messages" {
						body["max_tokens"] = 64
					}
					expected := "PDF_OK"
					if tool {
						expected = "summarize_file"
						body["tools"] = []any{tc.tool}
					}
					got := h.do("POST", tc.path, owner.key, body)
					if got.status != 200 || !strings.Contains(got.text(), expected) || calls.Load() != before+1 || (!stream && parseFloatOrZero(got.header("x-litellm-response-cost")) <= 0) {
						t.Fatalf("%s 文件调用或计费失败: %s", tc.path, got.describe())
					}
					if stream && !strings.Contains(got.text(), tc.terminal) {
						t.Fatalf("%s 文件请求缺失流式终态 %q", tc.path, tc.terminal)
					}
					detail := logDetail(t, h, owner.session, got.header("x-litellm-call-id"))
					if detail["status"] != "success" || detail["api_key"] != owner.keyID || detail["spend"] != 8*testInputRate+2*testOutputRate {
						t.Fatalf("PDF 请求的账单身份或费用异常: %v %v", detail["status"], detail["spend"])
					}
					encoded, _ := json.Marshal(detail)
					if detail["body_capture_status"] != "saved" || strings.Contains(string(encoded), data) || !strings.Contains(string(encoded), "file content omitted") {
						t.Fatalf("%s 正文记录未安全省略文件内容", tc.path)
					}
				})
			}
		}
	}
	before := calls.Load()
	bad := map[string]any{"model": dep.ModelName, "messages": []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "file", "file": map[string]any{"filename": "bad.pdf", "file_data": "data:application/pdf;base64,???"}}}}}}
	got := h.do("POST", "/v1/chat/completions", owner.key, bad)
	if got.status < 400 || calls.Load() != before {
		t.Fatalf("无效文件未在外发前拒绝: %s", got.describe())
	}
	reject.Store(true)
	denied := h.do("POST", "/v1/chat/completions", owner.key, control)
	if denied.status != 400 || !strings.Contains(denied.text(), "PDF input unavailable") || calls.Load() != before+1 {
		t.Fatalf("上游 PDF 拒绝未如实返回或调用次数不符: %s", denied.describe())
	}
	bill := logDetail(t, h, owner.session, denied.header("x-litellm-call-id"))
	if bill["status"] != "error" || bill["spend"] != float64(0) {
		t.Fatalf("上游明确拒绝 PDF 时不应记成功或扣费: %v %v", bill["status"], bill["spend"])
	}
}
