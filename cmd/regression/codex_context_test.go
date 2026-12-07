package regression

import (
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"testing"
)

// TestCodexResponsesContext 对照真实 Codex 缺 call_id 的合成项与已有工具配对，验证标准入口及透传。
// 使用隔离 PostgreSQL、严格 HTTP 上游；检查修复后上下文只有用户权限、原工具历史仍可调用、未知结果原样报错。
// harness 回收数据库与 HTTP 服务；不需要外部账号。
func TestCodexResponsesContext(t *testing.T) {
	const missing = "function_call_output requires call_id on HTTP requests"
	received := make(chan []map[string]any, 16)
	h, owner, admin, id := historyHarness(t, "responses", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request struct {
			Input  []map[string]any `json:"input"`
			Stream bool             `json:"stream"`
		}
		if r.URL.Path != "/v1/responses" || json.NewDecoder(r.Body).Decode(&request) != nil {
			http.Error(w, "unexpected upstream request", http.StatusBadRequest)
			return
		}
		received <- request.Input
		for _, item := range request.Input {
			if item["type"] == "function_call_output" && item["call_id"] == nil {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(400)
				writeJSON(w, map[string]any{"error": map[string]any{"message": missing, "type": "invalid_request_error"}})
				return
			}
		}
		writeAgentResponse(w, nativeAgentResponse("resp_context", "Context accepted.", false, nil), request.Stream)
	}))
	h.ok("POST", "/model/update", admin, map[string]any{"id": id, "model_info": map[string]any{"transport": "bypass_openai_responses", "endpoint_types": []string{"responses", "bypass:openai-responses"}}})
	context := map[string]any{"type": "function_call_output", "namespace": "agent", "name": "codex_apps_open_page", "id": "fco_context_fixture", "output": `{"page_id":null}`}
	call := map[string]any{"type": "function_call", "name": "read", "call_id": "call_read", "arguments": "{}"}
	result := map[string]any{"type": "function_call_output", "call_id": "call_read", "output": "File contents"}
	for _, native := range []bool{false, true} {
		h.ok("POST", "/config/update", admin, map[string]any{"general_settings": map[string]any{"native_responses": map[string]any{"enabled": native, "user_ids": []string{owner.userID}}}})
		for _, path := range []string{"/responses", "/v1/responses", "/bypass/openai/v1/responses"} {
			t.Run(fmt.Sprintf("%s/native=%v", path, native), func(t *testing.T) {
				body := map[string]any{"model": "history-model", "store": false, "input": []any{context, call, result}}
				got := h.do("POST", path, owner.key, body)
				var out []map[string]any
				select {
				case out = <-received:
				default:
					t.Fatalf("请求未到达上游: %s", got.describe())
				}
				if got.status != 200 {
					t.Fatalf("Codex 入站项缺少 call_id 时，上游应收到兼容消息；出站第一个项目=%v，响应=%s", out[0], got.describe())
				}
				if len(out) != 3 || out[0]["role"] != "user" || out[0]["type"] != "message" ||
					!reflect.DeepEqual(out[1], call) || !reflect.DeepEqual(out[2], result) {
					t.Fatalf("上下文权限或真实工具关联被改变: %#v", out)
				}
				content := out[0]["content"].([]any)[0].(map[string]any)["text"].(string)
				_, encoded, ok := strings.Cut(content, "\n")
				var data map[string]string
				if !ok || json.Unmarshal([]byte(encoded), &data) != nil || data["output"] != context["output"] {
					t.Fatalf("出站未保留原始上下文: %s", content)
				}
			})
		}
	}
	unpaired := map[string]any{"type": "function_call_output", "namespace": "agent", "name": "read_private_file", "output": "Unmatched tool output"}
	body := map[string]any{"model": "history-model", "store": false, "input": []any{unpaired}}
	got := h.do("POST", "/bypass/openai/v1/responses", owner.key, body)
	var out []map[string]any
	select {
	case out = <-received:
	default:
		t.Fatalf("未知结果未到达上游: %s", got.describe())
	}
	if len(out) != 1 || !reflect.DeepEqual(out[0], unpaired) || got.status != 400 || !strings.Contains(got.text(), missing) {
		t.Fatalf("未知函数结果需保持真实上游错误: %s，出站=%v", got.describe(), out)
	}
}
