package regression

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
)

// parallelToolExchange 构造两次并行工具调用及其完整历史，供真实网关测试复现结果按不同次序抵达。
// path、model 指定客户端入口和部署，stream 与 reversed 指定传输和次序；返回请求与期望出站的结果 ID 顺序。
// ID 与函数名称不使用相同前缀，夹具须按 ID 还原答案。所有内容均为合成数据，无需外部清理。
func parallelToolExchange(path, model string, stream, reversed bool) (map[string]any, []string) {
	user := map[string]any{"role": "user", "content": "Report both values by function name."}
	var calls, results []any
	var order []string
	for _, item := range []struct{ id, name, value string }{{"call_73", "alpha", "blue"}, {"call_24", "beta", "gold"}} {
		order = append(order, item.id)
		if path == "/v1/chat/completions" {
			calls = append(calls, map[string]any{"type": "function", "id": item.id, "function": map[string]any{"name": item.name, "arguments": "{}"}})
			results = append(results, map[string]any{"role": "tool", "tool_call_id": item.id, "content": item.value})
		} else {
			calls = append(calls, map[string]any{"type": "function_call", "call_id": item.id, "name": item.name, "arguments": "{}"})
			results = append(results, map[string]any{"type": "function_call_output", "call_id": item.id, "output": item.value})
		}
	}
	if reversed {
		slices.Reverse(results)
		slices.Reverse(order)
	}
	body := map[string]any{"model": model, "stream": stream}
	if path == "/v1/chat/completions" {
		body["messages"] = append([]any{user, map[string]any{"role": "assistant", "content": nil, "tool_calls": calls}}, results...)
	} else {
		body["input"] = append(append([]any{user}, calls...), results...)
	}
	return body, order
}

// TestParallelToolResultsToResponses 验证 Chat 桥接和两条 Responses 原生入口分别保留工具配对与结果顺序。
// 参数 t 为回归上下文；HTTP 上游用实际出站内容生成答案，核对 JSON/SSE 终态与五级账单，测试结束释放服务和 PG schema。
func TestParallelToolResultsToResponses(t *testing.T) {
	var calls atomic.Int32
	var order atomic.Value
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := calls.Add(1)
		var body map[string]any
		if r.URL.Path != "/v1/responses" || json.NewDecoder(r.Body).Decode(&body) != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		names, values := map[string]string{}, map[string]string{}
		var ids []string
		for _, item := range listField(body, "input") {
			id := stringField(item, "call_id")
			switch item["type"] {
			case "function_call":
				names[id] = stringField(item, "name")
			case "function_call_output":
				ids = append(ids, id)
				values[names[id]] = stringField(item, "output")
			}
		}
		order.Store(ids)
		answer := "alpha=" + values["alpha"] + " beta=" + values["beta"]
		writeAgentResponse(w, nativeAgentResponse(fmt.Sprintf("resp_pair_%d", n), answer, false, nil), body["stream"] == true)
	}))
	t.Cleanup(up.Close)
	dep := chatDeployment("parallel-results")
	dep.LiteLLMParams["api_base"] = up.URL + "/v1"
	dep.ModelInfo["transport"] = "bypass_openai_responses"
	dep.ModelInfo["endpoint_types"] = []string{"chat", "responses", "bypass:openai-responses"}
	h := newHarness(t, dep)
	owner := h.openScope(t, h.adminSession(), "parallel-results-owner")
	for _, path := range []string{"/v1/responses", "/bypass/openai/v1/responses", "/v1/chat/completions"} {
		for _, stream := range []bool{false, true} {
			for _, reversed := range []bool{false, true} {
				t.Run(fmt.Sprintf("%s/stream=%t/reversed=%t", path, stream, reversed), func(t *testing.T) {
					before, count := h.moneyOf(t, owner), calls.Load()
					body, wantOrder := parallelToolExchange(path, dep.ModelName, stream, reversed)
					got := h.do("POST", path, owner.key, body)
					if got.status != 200 || !strings.Contains(got.text(), "alpha=blue beta=gold") || calls.Load() != count+1 {
						t.Fatalf("并行工具 ID 对应的实际结果或调用次数错误: 调用=%d %s", calls.Load()-count, got.describe())
					}
					if path != "/v1/chat/completions" && !slices.Equal(order.Load().([]string), wantOrder) {
						t.Fatalf("原生出站结果顺序错误: got=%v want=%v", order.Load(), wantOrder)
					}
					terminal := "response.completed"
					if path == "/v1/chat/completions" {
						terminal = "[DONE]"
					}
					if stream && !strings.Contains(got.text(), terminal) {
						t.Fatalf("未收到流式终态 %s", terminal)
					}
					bill := logDetail(t, h, owner.session, got.header("x-litellm-call-id"))
					const cost = 8*testInputRate + 2*testOutputRate
					if bill["status"] != "success" || bill["api_key"] != owner.keyID || bill["spend"] != cost || !h.moneyOf(t, owner).grewBy(before, cost) {
						t.Fatalf("并行结果续聊未按一次用量结算: status=%v spend=%v", bill["status"], bill["spend"])
					}
				})
			}
		}
	}
}

// TestMessagesRefusalAndDisplayAccounting 区分 Messages 上游的有效拒绝终态与参数拒绝，避免把空内容当成免费成功。
// 参数 t 为回归上下文。display 测试值为合成示例，不假设故障客户端实际提交了该字段；
// 用本地上游核对收到的参数、请求次数和 JSON/SSE，真实 PG 核对每层费用，结束时回收隔离服务与数据。
func TestMessagesRefusalAndDisplayAccounting(t *testing.T) {
	const declined = "Request declined."
	const invalid = "thinking.display: Input should be 'summarized', 'omitted'"
	var calls atomic.Int32
	var display atomic.Value
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var body map[string]any
		if r.URL.Path != "/v1/messages" || json.NewDecoder(r.Body).Decode(&body) != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		thinking, _ := body["thinking"].(map[string]any)
		value := stringField(thinking, "display")
		display.Store(value)
		if value == "vendor-experiment" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			writeJSON(w, map[string]any{"type": "error", "error": map[string]any{"type": "invalid_request_error", "message": invalid}})
			return
		}
		details := map[string]any{"type": "refusal", "category": "cyber", "explanation": declined}
		message := map[string]any{"id": "msg_supplier", "type": "message", "role": "assistant", "model": body["model"], "content": []any{}, "usage": map[string]any{"input_tokens": 8, "output_tokens": 0}}
		if body["stream"] != true {
			message["stop_reason"], message["stop_details"] = "refusal", details
			writeJSON(w, message)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		for _, event := range []map[string]any{
			{"type": "message_start", "message": message},
			{"type": "message_delta", "delta": map[string]any{"stop_reason": "refusal", "stop_details": details}, "usage": map[string]any{"output_tokens": 0}},
			{"type": "message_stop"},
		} {
			fmt.Fprintf(w, "event: %s\ndata: %s\n\n", event["type"], mustJSON(event))
		}
	}))
	t.Cleanup(up.Close)
	dep := chatDeployment("messages-contract")
	dep.LiteLLMParams["api_base"] = up.URL + "/v1"
	dep.LiteLLMParams["custom_llm_provider"] = "anthropic"
	dep.ModelInfo["transport"] = "bypass_anthropic_messages"
	dep.ModelInfo["endpoint_types"] = []string{"chat", "messages", "responses", "bypass:anthropic-messages"}
	h := newHarness(t, dep)
	owner := h.openScope(t, h.adminSession(), "messages-contract-owner")
	for _, tc := range []struct{ path, display, terminal string }{
		{"/v1/messages", "summarized", "message_stop"},
		{"/bypass/anthropic/v1/messages", "omitted", "message_stop"},
		{"/v1/chat/completions", "", "[DONE]"},
		{"/v1/responses", "", "response.completed"},
		{"/v1/messages", "vendor-experiment", ""},
		{"/bypass/anthropic/v1/messages", "vendor-experiment", ""},
	} {
		for _, stream := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s/%s/stream=%t", tc.path, tc.display, stream), func(t *testing.T) {
				before, count := h.moneyOf(t, owner), calls.Load()
				body := chatRequest(dep.ModelName, "Reply with a greeting.")
				body["max_tokens"] = 64
				if tc.path == "/v1/responses" {
					body = map[string]any{"model": dep.ModelName, "input": "Reply with a greeting.", "max_output_tokens": 64}
				}
				if tc.display != "" {
					body["thinking"] = map[string]any{"type": "adaptive", "display": tc.display}
				}
				body["stream"] = stream
				got := h.do("POST", tc.path, owner.key, body)
				if calls.Load() != count+1 || display.Load() != tc.display {
					t.Fatalf("上游请求或 display 被改变: calls=%d display=%v %s", calls.Load()-count, display.Load(), got.describe())
				}
				status, cost := "success", float64(8*testInputRate)
				if tc.display == "vendor-experiment" {
					status, cost = "error", 0
					if got.status != 400 || !strings.Contains(got.text(), invalid) {
						t.Fatalf("上游 display 参数拒绝被隐藏: %s", got.describe())
					}
				} else if got.status != 200 || !strings.Contains(got.text(), declined) || !strings.Contains(got.text(), `"refusal"`) || (stream && !strings.Contains(got.text(), tc.terminal)) {
					t.Fatalf("有效拒绝的说明或终态丢失: %s", got.describe())
				}
				bill := logDetail(t, h, owner.session, got.header("x-litellm-call-id"))
				if bill["status"] != status || bill["api_key"] != owner.keyID || bill["spend"] != cost || !h.moneyOf(t, owner).grewBy(before, cost) {
					t.Fatalf("上游拒绝结算不符: status=%v spend=%v want=%s/%g", bill["status"], bill["spend"], status, cost)
				}
			})
		}
	}
}
