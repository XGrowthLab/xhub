package regression

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// TestModelContractNativeSearchPolicy 验证三种透传禁用搜索时，在出站前以原协议拒绝，且本人能通过调用 ID 查询原因。
// 参数 t 管理独立 PostgreSQL、本地供应商与个人密钥，测试不采集正文；覆盖嵌套声明、跨租户隔离、五层费用、
// 固定父响应、同名普通工具及只读计数。无返回值，失败定位到对应协议；专属 schema 和上游由夹具回收。
func TestModelContractNativeSearchPolicy(t *testing.T) {
	for _, tc := range []struct {
		name, path, transport, endpoint, field string
		search                                 map[string]any
	}{
		{"responses", "/bypass/openai/v1/responses", "bypass_openai_responses", "bypass:openai-responses", "tools[0].type", map[string]any{"tools": []any{map[string]any{"type": "web_search"}}}},
		{"responses additional tools", "/bypass/openai/v1/responses", "bypass_openai_responses", "bypass:openai-responses", "input[1].tools[1].type", map[string]any{"input": []any{map[string]any{"role": "user", "content": "Search for Go."}, map[string]any{"type": "additional_tools", "tools": []any{map[string]any{"type": "function", "name": "lookup"}, map[string]any{"type": "web_search_preview"}}}}}},
		{"responses forced", "/bypass/openai/v1/responses", "bypass_openai_responses", "bypass:openai-responses", "tool_choice.type", map[string]any{"tool_choice": map[string]any{"type": "web_search"}}},
		{"chat", "/bypass/openai/v1/chat/completions", "bypass_openai_chat", "bypass:openai-chat", "web_search_options", map[string]any{"web_search_options": map[string]any{}}},
		{"messages", "/bypass/anthropic/v1/messages", "bypass_anthropic_messages", "bypass:anthropic-messages", "tools[0].type", map[string]any{"tools": []any{map[string]any{"type": "web_search_20250305"}}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				w.Header().Set("Content-Type", "application/json")
				if strings.HasSuffix(r.URL.Path, "/count_tokens") {
					io.WriteString(w, `{"input_tokens":8}`)
					return
				}
				if tc.name == "responses" {
					writeJSON(w, nativeAgentResponse("resp_native_search", "Search policy test", false, nil))
					return
				}
				io.WriteString(w, `{"id":"resp","status":"completed","output":[],"usage":{"input_tokens":8,"output_tokens":1}}`)
			}))
			t.Cleanup(up.Close)
			dep := hardBudgetDeployment("disabled-native-search")
			dep.ModelInfo["id"] = "disabled-search-route"
			dep.LiteLLMParams["api_base"] = up.URL
			dep.ModelInfo["transport"] = tc.transport
			dep.ModelInfo["endpoint_types"] = []string{tc.endpoint, "responses"}
			dep.ModelInfo["web_search_support"] = "unsupported"
			dep.ModelInfo["web_search_fallback"] = "reject"
			h := openHarness(t, false, dep)
			admin := h.adminSession()
			owner := h.openScope(t, admin, dep.ModelName)
			h.setKeyBudget(t, admin, owner.key, 1)
			body := map[string]any{"model": dep.ModelName, "input": "Search for Go.", "messages": []any{map[string]any{"role": "user", "content": "Search for Go."}}, "max_tokens": 32}
			for k, v := range tc.search {
				body[k] = v
			}
			before := h.moneyOf(t, owner)
			blocked := h.do("POST", tc.path, owner.key, body)
			doc := blocked.json()
			failure, _ := doc["error"].(map[string]any)
			if blocked.status != 400 || failure["type"] != "unsupported_capability" || failure["reason"] != "protocol_unsupported" || calls.Load() != 0 || !h.moneyOf(t, owner).same(before) {
				t.Fatalf("禁用搜索应明确拒绝且不调用上游或扣费: status=%d calls=%d error=%v", blocked.status, calls.Load(), failure)
			}
			protocol := strings.TrimPrefix(tc.endpoint, "bypass:")
			id := blocked.header("x-litellm-call-id")
			detail := logDetail(t, h, owner.session, id)
			metadata, _ := detail["metadata"].(map[string]any)
			diagnostic, _ := metadata["upstream_response"].(map[string]any)
			rejection, _ := diagnostic["protocol"].(map[string]any)
			if stage := blocked.header("X-XHub-Error-Stage"); stage != "request_validation" || rejection["stage"] != stage || rejection["source_protocol"] != protocol {
				t.Errorf("原生拒绝缺少一致的校验阶段或入口协议: header=%q protocol=%v", stage, rejection)
			}
			problems, _ := rejection["problems"].([]any)
			if diagnostic["status_code"] != float64(0) || diagnostic["routing"] == nil || detail["status"] != "error" || detail["body_capture_status"] != "disabled" || firstFloat(detail, "spend") != 0 {
				t.Fatalf("原生拒绝缺少路由证据、未出站标记或零费用日志: status=%v spend=%v capture=%v", diagnostic["status_code"], detail["spend"], detail["body_capture_status"])
			}
			var problem map[string]any
			if len(problems) == 1 {
				problem, _ = problems[0].(map[string]any)
			}
			message := stringField(failure, "message")
			if problem["field"] != tc.field || problem["target_protocol"] != protocol || !strings.Contains(stringField(problem, "details"), "web_search") ||
				!strings.Contains(message, tc.field) || !strings.Contains(message, protocol) || !strings.Contains(message, "before sending it upstream") {
				t.Errorf("客户端错误与可见日志缺少定位信息: message=%q problems=%v", message, problems)
			}
			if strings.Contains(message+string(mustJSON(rejection)), "Search for Go.") || strings.Contains(message, up.URL) {
				t.Fatal("协议诊断包含输入正文或私有上游地址")
			}
			if tc.name == "messages" {
				if _, present := failure["param"]; doc["type"] != "error" || present {
					t.Fatalf("Messages 原生错误包络改变: %v", doc)
				}
			} else if failure["param"] != tc.field || failure["code"] != "400" {
				t.Errorf("OpenAI 原生错误的 param 或 code 不正确: %v", doc)
			}
			if tc.name == "chat" {
				other := h.openScope(t, admin, "unrelated-native-search")
				if denied := h.do("GET", "/spend/logs/ui/"+id, other.session, nil); denied.status != 404 {
					t.Fatalf("其他租户能读取原生拒绝日志: %d", denied.status)
				}
			}
			// 普通同名客户端函数不属于托管搜索，必须原样允许透传。
			ordinary := map[string]any{"model": dep.ModelName, "messages": []any{map[string]any{"role": "user", "content": "Hello"}}, "input": "Hello", "max_tokens": 32, "tools": []any{map[string]any{"type": "function", "name": "web_search", "function": map[string]any{"name": "web_search"}}}}
			allowed := h.do("POST", tc.path, owner.key, ordinary)
			if allowed.status != 200 || calls.Load() != 1 {
				t.Fatalf("普通函数被误拒绝: status=%d calls=%d", allowed.status, calls.Load())
			}
			if tc.name == "responses" {
				// 原生续接锁定首轮实际部署，搜索不兼容仍保持原有 409，不能切换目标或重放。
				body["previous_response_id"] = allowed.json()["id"]
				previous := h.moneyOf(t, owner)
				pinned := h.do("POST", tc.path, owner.key, body)
				if pinned.status != 409 || pinned.header("X-XHub-Error-Stage") != "request_validation" || !strings.Contains(pinned.text(), tc.field) ||
					!strings.Contains(pinned.text(), "unavailable") || calls.Load() != 1 || !h.moneyOf(t, owner).same(previous) {
					t.Fatalf("固定父响应拒绝的状态、原因、费用或上游次数有误: %s calls=%d", pinned.describe(), calls.Load())
				}
			}
			if tc.name == "messages" {
				count := h.do("POST", "/bypass/anthropic/v1/messages/count_tokens", owner.key, body)
				if count.status != 200 || calls.Load() != 2 {
					t.Fatalf("只读 Token 计数被误拒绝: status=%d calls=%d", count.status, calls.Load())
				}
			}
		})
	}
}
