package regression

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// TestPortableMessagesHistorySwitch 验证同会话从原生 Messages 切到 Chat 部署可以续答，当前签名工具轮仍走原生。
// 参数 t 管理真实 HTTP、权限和隔离 PG，用含签名与工具的供应商夹具验证出站、拒绝日志、费用和清理。
func TestPortableMessagesHistorySwitch(t *testing.T) {
	const signature = "fixture-private-thinking-signature"
	const marker = "History checkpoint."
	const answer = "Confirmed from history."
	var chatCalls atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
			w.WriteHeader(400)
			return
		}
		raw := string(mustJSON(body))
		switch r.URL.Path {
		case "/v1/messages":
			content := []any{map[string]any{"type": "thinking", "thinking": "Internal reasoning.", "signature": signature}}
			if strings.Contains(raw, "Begin a tool call.") && !strings.Contains(raw, "tool_result") {
				content = append(content, map[string]any{"type": "tool_use", "id": "toolu_active", "name": "lookup", "input": map[string]any{}})
			} else {
				if strings.Contains(raw, "tool_result") && !strings.Contains(raw, signature) {
					t.Error("原生 Messages 续接时当前签名未保留")
				}
				content = append(content, map[string]any{"type": "text", "text": marker})
			}
			historyMessagesReply(w, content, false)
		case "/v1/chat/completions":
			chatCalls.Add(1)
			if strings.Contains(raw, signature) || strings.Contains(raw, "Internal reasoning.") || !strings.Contains(raw, marker) || body["model"] != "target-chat" {
				t.Error("Chat 的出站协议、模型或公开历史错误")
			}
			writeChatAgentResponse(w, "chat_switched", answer, "", "", body["stream"] == true)
		default:
			t.Errorf("未预期的出站路径 %s", r.URL.Path)
			w.WriteHeader(400)
		}
	}))
	t.Cleanup(up.Close)
	source, target := hardBudgetDeployment("source-messages"), hardBudgetDeployment("target-chat")
	source.ModelInfo["transport"] = "bypass_anthropic_messages"
	source.ModelInfo["endpoint_types"] = []string{"messages"}
	target.ModelInfo["endpoint_types"] = []string{"messages", "chat"}
	for _, params := range []map[string]any{source.LiteLLMParams, target.LiteLLMParams} {
		params["api_base"] = up.URL + "/v1"
	}
	h := newHarness(t, source, target)
	admin := h.adminSession()
	owner := h.openScope(t, admin, "portable-messages")
	headers := map[string]string{"X-Session-Id": "portable-messages-test"}
	firstUser := map[string]any{"role": "user", "content": "Return the checkpoint."}
	first := h.doHeaders("POST", "/v1/messages", owner.key, map[string]any{
		"model": source.ModelName, "max_tokens": 96, "messages": []any{firstUser},
	}, headers)
	if first.status != 200 || !strings.Contains(first.text(), signature) {
		t.Fatalf("测试源回复缺少签名：%s", first.describe())
	}
	history := []any{firstUser, map[string]any{"role": "assistant", "content": first.json()["content"]},
		map[string]any{"role": "user", "content": "Use the previous reply."}}
	for _, stream := range []bool{false, true} {
		beforeMoney, beforeCalls := h.moneyOf(t, owner), chatCalls.Load()
		got := h.doHeaders("POST", "/v1/messages", owner.key, map[string]any{
			"model": target.ModelName, "max_tokens": 96, "stream": stream, "messages": history,
		}, headers)
		if got.status != 200 || !strings.Contains(got.text(), answer) || chatCalls.Load() != beforeCalls+1 ||
			(stream && !strings.Contains(got.text(), "message_stop")) {
			t.Fatalf("切入 Chat 未返回完整 Messages 回答：%s", got.describe())
		}
		if !h.moneyOf(t, owner).grewBy(beforeMoney, 8*testInputRate+2*testOutputRate) {
			t.Fatal("切换后成功请求未单次按用量扣费")
		}
	}

	start := map[string]any{"role": "user", "content": "Begin a tool call."}
	firstTool := h.ok("POST", "/v1/messages", owner.key, map[string]any{
		"model": source.ModelName, "max_tokens": 96, "messages": []any{start},
	})
	toolHistory := []any{
		start, map[string]any{"role": "assistant", "content": firstTool.json()["content"]},
		map[string]any{"role": "user", "content": []any{map[string]any{"type": "tool_result", "tool_use_id": "toolu_active", "content": "Known value."}}},
	}
	before, beforeCalls := h.moneyOf(t, owner), chatCalls.Load()
	toolBody := map[string]any{"model": target.ModelName, "max_tokens": 96, "messages": toolHistory}
	blocked := h.do("POST", "/v1/messages", owner.key, toolBody)
	const field = "messages[1].content[0].signature"
	if blocked.status != 400 || blocked.header("X-XHub-Error-Stage") != "request_conversion" ||
		!strings.Contains(blocked.text(), field) || strings.Contains(blocked.text(), signature) ||
		chatCalls.Load() != beforeCalls || !h.moneyOf(t, owner).grewBy(before, 0) {
		t.Fatalf("当前工具轮未被安全拦截或拒绝发生了外发与扣费：%s", blocked.describe())
	}
	log := logDetail(t, h, owner.session, blocked.header("x-litellm-call-id"))
	if log["status"] != "error" || !strings.Contains(string(mustJSON(log["metadata"])), field) {
		t.Fatalf("拒绝日志缺少字段诊断或失败状态：%v", log)
	}
	toolBody["model"] = source.ModelName
	continued := h.ok("POST", "/v1/messages", owner.key, toolBody)
	if !strings.Contains(continued.text(), marker) {
		t.Fatalf("原生 Messages 无法继续当前工具轮：%s", continued.describe())
	}
	// 工具结果之后独立追加用户消息已开始新轮，不能再将它与旧工具结果合并判断。
	toolBody["model"] = target.ModelName
	toolBody["messages"] = append(append([]any(nil), toolHistory...), map[string]any{"role": "user", "content": marker + " Summarize the tool result."})
	before, beforeCalls = h.moneyOf(t, owner), chatCalls.Load()
	completed := h.ok("POST", "/v1/messages", owner.key, toolBody)
	if !strings.Contains(completed.text(), answer) || chatCalls.Load() != beforeCalls+1 || !h.moneyOf(t, owner).grewBy(before, 8*testInputRate+2*testOutputRate) {
		t.Fatalf("已配对工具历史的新用户轮未正确续答或计费：%s", completed.describe())
	}
}
