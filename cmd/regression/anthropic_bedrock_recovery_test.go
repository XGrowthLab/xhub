package regression

import (
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
)

// TestAnthropicBedrockThinkingRecoveryAcrossEntrypoints 验证两个 Messages 入口对 Bedrock 包装的恢复契约。
// 参数 t 为回归上下文；真实 HTTP 网关和隔离 PostgreSQL 连接本地上游，覆盖同步/SSE、
// 活动工具保护、一次补发、第二次错误透传、查单头和成功单次扣费；harness 回收全部数据及服务。
func TestAnthropicBedrockThinkingRecoveryAcrossEntrypoints(t *testing.T) {
	const history = `[{"role":"user","content":"First question."},{"role":"assistant","content":[{"type":"thinking","thinking":"","signature":"OLD_SIGNATURE"},{"type":"redacted_thinking","data":"OLD_REDACTED"},{"type":"text","text":"Keep this answer."}]},{"role":"user","content":"Continue."}]`
	const active = `,{"role":"assistant","content":[{"type":"thinking","thinking":"Check again","signature":"ACTIVE_SIGNATURE"},{"type":"tool_use","id":"check_1","name":"check","input":{}}]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"check_1","content":"Healthy."}]}]`
	type scenario struct {
		name, operation, location string
		stream, active, unrelated bool
		finalStatus, wantCalls    int
	}
	for _, endpoint := range []string{"/v1/messages", "/bypass/anthropic/v1/messages"} {
		t.Run(endpoint, func(t *testing.T) {
			var selected atomic.Pointer[scenario]
			outbound := make(chan map[string]json.RawMessage, 4)
			h, owner, admin, _ := historyHarness(t, "messages", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body map[string]json.RawMessage
				if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
					t.Errorf("无法解析 Bedrock 出站请求: %v", err)
					w.WriteHeader(422)
					return
				}
				outbound <- body
				n := len(outbound)
				if r.URL.Path != "/v1/messages" || r.Header.Get("x-api-key") != "local-key" || string(body["thinking"]) != `{"type":"adaptive"}` {
					t.Errorf("恢复改变了路径、凭据或当前 thinking 配置: %s", r.URL.Path)
				}
				current := selected.Load()
				w.Header().Set("X-Oneapi-Request-Id", fmt.Sprintf("bedrock-attempt-%d", n))
				if n == 1 || current.finalStatus != http.StatusOK {
					message := current.location + ": Invalid `signature` in `thinking` block"
					if current.unrelated {
						message = "Invalid tool result: " + message
					}
					message = fmt.Sprintf("%s: operation error Bedrock Runtime: %s, https response error StatusCode: 400, RequestID: fixture-id, ValidationException: %s", current.operation, current.operation, message)
					status := http.StatusBadRequest
					if n == 2 {
						status, message = current.finalStatus, "Second attempt rejected."
					}
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(status)
					writeJSON(w, map[string]any{"type": "error", "error": map[string]any{"type": "<nil>", "message": message}})
					return
				}
				historyMessagesReply(w, []any{map[string]any{"type": "text", "text": "Recovered."}}, current.stream)
			}))
			for _, tc := range []scenario{
				{"sync masked", "InvokeModel", "***.***.content.0", false, false, false, 200, 2},
				{"sse masked", "InvokeModelWithResponseStream", "***.***.content.0", true, false, false, 200, 2},
				{"preserve active tool", "InvokeModelWithResponseStream", "messages.1.content.0", false, true, false, 200, 2},
				{"masked active tool", "InvokeModelWithResponseStream", "***.***.content.0", false, true, false, 400, 1},
				{"current active tool", "InvokeModel", "messages.3.content.0", false, true, false, 400, 1},
				{"second 400", "InvokeModel", "***.***.content.0", false, false, false, 400, 2},
				{"second 529", "InvokeModelWithResponseStream", "***.***.content.0", true, false, false, 529, 2},
				{"quoted signature error", "InvokeModel", "***.***.content.0", false, false, true, 400, 1},
			} {
				t.Run(tc.name, func(t *testing.T) {
					selected.Store(&tc)
					messages := history
					if tc.active {
						messages = strings.TrimSuffix(history, "]") + active
					}
					// 同一隔离网关连续运行时，各场景使用不同正文，避免命中已成功的响应缓存。
					messages = strings.Replace(messages, "Continue.", "Continue. Scenario: "+tc.name, 1)
					payload := fmt.Sprintf(`{"model":"history-model","max_tokens":128,"thinking":{"type":"adaptive"},"stream":%t,"messages":%s}`, tc.stream, messages)
					balance := h.moneyOf(t, owner)
					got := h.doRaw(http.MethodPost, endpoint, owner.key, "application/json", payload)
					if got.status != tc.finalStatus || len(outbound) != tc.wantCalls {
						t.Fatalf("Bedrock 恢复状态或出站次数不符: calls=%d want=%d response=%s", len(outbound), tc.wantCalls, got.describe())
					}
					var original, expected []map[string]any
					_ = json.Unmarshal((<-outbound)["messages"], &original)
					_ = json.Unmarshal([]byte(messages), &expected)
					if !reflect.DeepEqual(original, expected) {
						t.Fatal("首次出站修改了原生历史")
					}
					if tc.wantCalls == 2 {
						var retried []map[string]any
						_ = json.Unmarshal((<-outbound)["messages"], &retried)
						expected[1]["content"] = []any{map[string]any{"type": "text", "text": "Keep this answer."}}
						if !reflect.DeepEqual(retried, expected) {
							t.Fatalf("恢复未精确保留文本或活动工具链: %v", retried)
						}
					}
					wantSpend, wantStatus := 0.0, "error"
					if tc.finalStatus == 200 {
						blocks := historyReadMessages(t, got, tc.stream)
						if !reflect.DeepEqual(blocks, []any{map[string]any{"type": "text", "text": "Recovered."}}) {
							t.Fatalf("客户端未收到恢复后的完整结果: %v", blocks)
						}
						wantSpend, wantStatus = 8*testInputRate+2*testOutputRate, "success"
					} else {
						wantMessage := "ValidationException: "
						if tc.wantCalls == 2 {
							wantMessage = "Second attempt rejected."
						}
						if !strings.Contains(got.text(), wantMessage) || got.header("X-Oneapi-Request-Id") != fmt.Sprintf("bedrock-attempt-%d", tc.wantCalls) {
							t.Fatalf("最终错误正文或查单头没有原样保留: %s", got.describe())
						}
					}
					if !h.moneyOf(t, owner).grewBy(balance, wantSpend) {
						t.Fatalf("失败尝试不应扣费，成功只结算一次: expected=%g", wantSpend)
					}
					h.flushSpend()
					log := h.ok(http.MethodGet, "/spend/logs/ui/"+got.header("X-LiteLLM-Call-Id"), admin, nil).json()
					if amount, _ := floatField(log, "spend"); log["status"] != wantStatus || !nearlyEqual(amount, wantSpend) {
						t.Fatalf("恢复结果持久化或最终账单错误: %v", log)
					}
				})
			}
		})
	}
}
