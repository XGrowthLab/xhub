package regression

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// TestChatProjectedResponseHistory 使用真实网关、私有数据库和 Chat 上游验证工具续聊及错误回查。
// 参数 t 为测试上下文，无返回值。JSON 与 SSE 均须支持无损字符串，拒绝歧义参数，不重试或留下错误游标。
// 通过日志接口核实失败原因，harness 自动回收账单、用户及模型，子测试结束关闭供应商。
func TestChatProjectedResponseHistory(t *testing.T) {
	for _, stream := range []bool{false, true} {
		t.Run(fmt.Sprintf("stream=%t", stream), func(t *testing.T) {
			var n atomic.Int32
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body map[string]any
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Error(err)
					w.WriteHeader(400)
					return
				}
				switch n.Add(1) {
				case 1:
					writeChatAgentResponse(w, "chatcmpl_read", "", "read", `"Open the file."`, stream)
				case 2:
					messages, _ := body["messages"].([]any)
					raw := string(mustJSON(messages))
					if !strings.Contains(raw, "Open the file.") || !strings.Contains(raw, `"tool_call_id":"call_chat"`) || !strings.Contains(raw, "Tool result.") || body["previous_response_id"] != nil {
						t.Errorf("续接未还原公开调用和工具结果: %s", raw)
					}
					writeChatAgentResponse(w, "chatcmpl_done", "Finished.", "", "", stream)
				case 3:
					writeChatAgentResponse(w, "chatcmpl_invalid", "", "read", `{"other":"OK"}`, stream)
				default:
					t.Error("工具转换失败或错误游标不应再次调用上游")
					w.WriteHeader(500)
				}
			}))
			defer up.Close()
			dep := chatDeployment("bridge-history")
			// 与实际保存的部署一致，固定部署 ID 才允许网关发布 previous_response_id 的归属。
			dep.ModelInfo["id"] = "bridge-history-deployment"
			dep.LiteLLMParams["api_base"] = up.URL + "/v1"
			dep.ModelInfo["endpoint_types"] = []string{"responses"}
			h := newHarness(t, dep)
			admin := h.adminSession()
			owner := h.openScope(t, admin, "history-owner")
			body := map[string]any{"model": dep.ModelName, "stream": stream, "input": "Open the file.", "tools": []any{map[string]any{"type": "custom", "name": "read"}}}
			first := h.ok("POST", "/v1/responses", owner.key, body)
			if !strings.Contains(first.text(), `"input":"Open the file."`) || !strings.Contains(first.text(), `"call_id":"call_chat"`) || !strings.Contains(first.text(), "custom_tool_call") {
				t.Fatalf("工具参数或关联标识损坏: %s", first.describe())
			}
			var previous string
			if stream {
				for _, line := range strings.Split(first.text(), "\n") {
					var event struct {
						Type     string `json:"type"`
						Response struct {
							ID string `json:"id"`
						} `json:"response"`
					}
					if strings.HasPrefix(line, "data: ") && json.Unmarshal([]byte(line[6:]), &event) == nil && event.Type == "response.completed" {
						previous = event.Response.ID
					}
				}
			} else {
				previous = stringField(first.json(), "id")
			}
			if previous == "" {
				t.Fatalf("工具回复没有有效完成 ID: %s", first.describe())
			}
			body["previous_response_id"] = previous
			body["input"] = []any{map[string]any{"type": "custom_tool_call_output", "call_id": "call_chat", "output": "Tool result."}}
			second := h.ok("POST", "/v1/responses", owner.key, body)
			if !strings.Contains(second.text(), "Finished.") {
				t.Fatalf("工具未能续接: %s", second.describe())
			}
			delete(body, "previous_response_id")
			body["input"] = "Reject ambiguity."
			bad := h.do("POST", "/v1/responses", owner.key, body)
			if !strings.Contains(bad.text(), "unsupported_response_bridge") || !strings.Contains(bad.text(), "custom tool") || strings.Contains(bad.text(), "history unavailable") || strings.Contains(bad.text(), "response.completed") ||
				(stream && !strings.Contains(bad.text(), "response.failed")) || (!stream && bad.status != 502) {
				t.Fatalf("错误的工具回复应明确终止并保留转换原因: %s", bad.describe())
			}
			h.flushSpend()
			log := h.ok("GET", "/spend/logs/ui/"+bad.header("x-litellm-call-id"), admin, nil)
			if !strings.Contains(log.text(), "custom tool") || strings.Contains(log.text(), "conversation history unavailable") {
				t.Fatalf("日志未保留转换原因: %s", log.describe())
			}
			body["previous_response_id"] = "chatcmpl_invalid"
			if continuation := h.do("POST", "/v1/responses", owner.key, body); continuation.status != 400 || n.Load() != 3 {
				t.Fatalf("错误的工具项获得续接归属或重复出站: %s", continuation.describe())
			}
		})
	}
}
