package execution

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"

	dpdiagnostics "github.com/sunqirui1987/xhub/internal/dataplane/diagnostics"
	llmdialogue "github.com/sunqirui1987/xhub/internal/llm/dialogue"
)

// TestProtocolValidationEnvelope 验证三种原生错误包络都带字段，且未知类型不泄露凭据；内存记录器无需清理。
func TestProtocolValidationEnvelope(t *testing.T) {
	for _, path := range []string{"/v1/chat/completions", "/v1/messages", "/v1beta/models/model:generateContent"} {
		w := httptest.NewRecorder()
		writeProtocolValidation(w, path, "fixture-source", &llmdialogue.RequestFieldError{Field: "tools[0].type", Message: "unsupported type sk-fixture-secret"})
		var body struct {
			Type  string `json:"type"`
			Error struct {
				Param   string `json:"param"`
				Message string `json:"message"`
				Status  string `json:"status"`
			} `json:"error"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		if w.Code != 400 || w.Header().Get("X-XHub-Error-Stage") != "request_validation" ||
			w.Header().Get("x-litellm-call-id") == "" || !strings.Contains(body.Error.Message, "tools[0].type") ||
			strings.Contains(body.Error.Message, "sk-fixture-secret") {
			t.Fatalf("%s 字段、关联 ID 或脱敏不正确: %s", path, w.Body)
		}
		switch path {
		case "/v1/chat/completions":
			if body.Error.Param != "tools[0].type" {
				t.Fatal("OpenAI 错误未保留 param")
			}
		case "/v1/messages":
			if body.Type != "error" {
				t.Fatal("Anthropic 错误包络改变")
			}
		default:
			if body.Error.Status != "INVALID_ARGUMENT" {
				t.Fatal("Gemini 错误包络改变")
			}
		}
	}
}

// TestRecordProtocolRejection 使用参数 t 验证共享记录步骤只设置响应头，保留总体原因和唯一字段。
// 前置两个不同目标拒绝同一字段；无返回值，若提前写正文、隐藏原因或泄露路由快照则失败。内存记录器无需清理。
func TestRecordProtocolRejection(t *testing.T) {
	w := httptest.NewRecorder()
	problems := []dpdiagnostics.ProtocolProblem{
		dpdiagnostics.NewProtocolProblem("tools[0].type", "openai-chat", "unsupported tool"),
		dpdiagnostics.NewProtocolProblem("tools[0].type", "anthropic-messages", "unsupported tool"),
	}
	text, param := recordProtocolRejection(w, "request_validation", "openai-chat", "response deployment unavailable", problems, map[string]any{"deployment_id": "private-id"})
	if param != "tools[0].type" || !strings.Contains(text, "response deployment unavailable") || strings.Contains(text, "private-id") ||
		w.Header().Get("X-XHub-Error-Stage") != "request_validation" || w.Body.Len() != 0 {
		t.Fatalf("失败记录与错误写回职责不清: param=%q message=%q body=%q", param, text, w.Body)
	}
}

// TestProtocolRejectionMultipleFields 验证多个目标的字段全部显示，内部部署 ID 只留日志；内存记录器无需清理。
func TestProtocolRejectionMultipleFields(t *testing.T) {
	w := httptest.NewRecorder()
	problems := []dpdiagnostics.ProtocolProblem{
		dpdiagnostics.NewProtocolProblem("tools[0].type", "openai-chat", "use a function tool"),
		dpdiagnostics.NewProtocolProblem("thinking.display", "anthropic-messages", "unsupported display option"),
	}
	writeProtocolRejection(w, "/v1/responses", 400, "model_unavailable", "request_conversion", "openai-responses", "", problems,
		map[string]any{"deployment_id": "private-id"})
	for _, expected := range []string{"tools[0].type", "thinking.display", "anthropic-messages", `"param":null`} {
		if !strings.Contains(w.Body.String(), expected) {
			t.Fatalf("转换错误缺少 %s: %s", expected, w.Body)
		}
	}
	if strings.Contains(w.Body.String(), "private-id") {
		t.Fatal("内部目录泄露至客户端")
	}
}
