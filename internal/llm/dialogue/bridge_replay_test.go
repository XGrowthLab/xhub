package dialogue

import (
	"encoding/json"
	"strings"
	"testing"
)

// TestReplaySearchBillingBoundary 校验续聊带回的公开搜索记录，避免把历史误计为新请求或遗漏未建模动作。
// 参数 t 为单测上下文，无返回值。覆盖三种已完成动作和非法来源、查询、状态。只检查内存对象，不访问搜索服务，无需清理。
func TestReplaySearchBillingBoundary(t *testing.T) {
	for _, tc := range []struct {
		action string
		valid  bool
	}{
		{`{"type":"search","queries":["cache","cost"],"sources":[{"type":"url","url":"https://example.org"}]}`, true},
		{`{"type":"open_page","url":"https://example.org"}`, true},
		{`{"type":"find_in_page","pattern":"usage"}`, true},
		{`null`, false},
		{`{"type":"execute"}`, false},
		{`{"type":"search","billable":true}`, false},
		{`{"type":"search","query":3}`, false},
		{`{"type":"search","queries":"query"}`, false},
		{`{"type":"search","queries":[null]}`, false},
		{`{"type":"search","sources":{}}`, false},
		{`{"type":"search","sources":["source"]}`, false},
		{`{"type":"search","sources":[{"tool":"search"}]}`, false},
		{`{"type":"search","sources":[{"url":false}]}`, false},
	} {
		var action any
		if err := json.Unmarshal([]byte(tc.action), &action); err != nil {
			t.Fatal(err)
		}
		item := map[string]any{"id": "ws_replay", "type": "web_search_call", "status": "completed", "action": action}
		if ValidWebSearchHistory(item) != tc.valid {
			t.Fatalf("搜索历史的计费校验结果不符: %s", tc.action)
		}
		if tc.valid {
			item["status"] = "in_progress"
			if ValidWebSearchHistory(item) {
				t.Fatal("不能把尚未完成的搜索视为已结算历史")
			}
			item["status"] = "completed"
			item["usage"] = map[string]any{"requests": 1}
			if ValidWebSearchHistory(item) {
				t.Fatal("公开历史不能夹带用量")
			}
		}
	}
}

// TestChatReplayPrefixAndToolOwnership 验证 Chat 跨协议移除不可迁移密文时保留指令、公开摘要和配对工具。
// 参数 t 为单测上下文，无返回值。前置多轮内存会话，验证原文不变，非法工具归属、签名块和有状态请求均拒绝清理，无需外部资源。
func TestChatReplayPrefixAndToolOwnership(t *testing.T) {
	sys := map[string]any{"role": "system", "content": "Keep this prefix."}
	user := map[string]any{"role": "user", "content": "Continue."}
	cipher := map[string]any{"type": "reasoning", "id": "rs_old", "summary": []any{}, "encrypted_content": "private"}
	public := map[string]any{"type": "reasoning", "id": "rs_public", "summary": []any{map[string]any{"type": "summary_text", "text": "Keep this plan."}}}
	call := map[string]any{"id": "call_read"}
	assistant := map[string]any{"role": "assistant", "content": "Read it.", "reasoning_items": []any{cipher}}
	tool := map[string]any{"role": "assistant", "tool_calls": []any{call}, "reasoning_items": []any{cipher, public}}
	result := map[string]any{"role": "tool", "tool_call_id": "call_read", "content": "Done."}
	request := map[string]any{"messages": []any{sys, user, assistant, user, tool, result, user}}
	before, _ := json.Marshal(request)
	portable, ok := PortableChatHistory(request)
	raw, _ := json.Marshal(portable)
	after, _ := json.Marshal(request)
	if !ok || string(before) != string(after) || strings.Contains(string(raw), "private") || strings.Count(string(raw), "reasoning_items") != 1 || strings.Count(string(raw), "call_read") != 2 || !strings.Contains(string(raw), "Keep this prefix.") || !strings.Contains(string(raw), "Keep this plan.") {
		t.Fatalf("迁移历史丢失指令、摘要、工具配对或修改了原件: %s", raw)
	}
	request["previous_response_id"] = "resp_stateful"
	if _, ok := PortableChatHistory(request); ok {
		t.Fatal("有状态会话不能清理为独立历史")
	}
	for _, segment := range [][]any{
		{tool}, {tool, assistant}, {result}, {map[string]any{"role": "invalid"}},
		{map[string]any{"role": "assistant", "tool_calls": []any{call, call}}, result},
		{map[string]any{"role": "assistant", "content": []any{map[string]any{"type": "thinking"}}}},
	} {
		messages := append([]any{user, assistant}, segment...)
		if _, ok := PortableChatHistory(map[string]any{"messages": append(messages, user)}); ok {
			t.Fatalf("不安全的工具或推理历史被清理: %v", segment)
		}
	}
	if _, ok := PortableChatHistory(map[string]any{"messages": []any{sys, user}}); ok {
		t.Fatal("纯公开历史不需要清理或重试")
	}
}
