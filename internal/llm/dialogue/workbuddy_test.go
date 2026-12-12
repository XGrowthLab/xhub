package dialogue

import (
	"reflect"
	"strings"
	"testing"
)

// TestWorkBuddySkipRunHistory 验证旧问答及工具结果可单独携带布尔标记，也能和 cli 跟踪字段共存。
// 参数 t 为测试上下文；对照无标记请求检查两种桥接的全部输出及原生历史，纯内存夹具无需清理。
func TestWorkBuddySkipRunHistory(t *testing.T) {
	messages := []any{
		map[string]any{"role": "user", "content": "Look up the status.", "skipRun": true},
		map[string]any{"role": "assistant", "content": "", "tool_calls": []any{
			map[string]any{"id": "call_lookup", "type": "function", "function": map[string]any{"name": "lookup", "arguments": "{}"}},
		}, "skipRun": false},
		map[string]any{"role": "tool", "tool_call_id": "call_lookup", "content": "active", "skipRun": true},
		map[string]any{"role": "assistant", "content": "The project is active.", "agent": "cli", "skipRun": true},
		map[string]any{"role": "user", "content": "Summarize the previous answer."},
	}
	body := map[string]any{"model": "example", "messages": messages}
	original, err := cloneObject(body)
	if err != nil {
		t.Fatal(err)
	}
	actual, err := ParseDialogue("openai-chat", body)
	if err != nil {
		t.Fatalf("WorkBuddy 历史问答或工具消息被拒绝: %v", err)
	}
	native, err := EncodeDialogue(actual, "openai-chat", "example")
	if err != nil || !reflect.DeepEqual(native["messages"], original["messages"]) || !reflect.DeepEqual(body, original) {
		t.Fatalf("原生请求或调用方的消息被修改: %v", err)
	}
	for _, m := range messages {
		delete(m.(map[string]any), "skipRun")
	}
	want, err := ParseDialogue("openai-chat", body)
	if err != nil {
		t.Fatal(err)
	}
	for _, protocol := range []string{"openai-responses", "anthropic-messages"} {
		out, err := EncodeDialogue(actual, protocol, "example")
		if err != nil {
			t.Fatalf("带标记历史转换到 %s 失败: %v", protocol, err)
		}
		baseline, err := EncodeDialogue(want, protocol, "example")
		if err != nil || !reflect.DeepEqual(out, baseline) || strings.Contains(string(mustEncode(out)), "skipRun") {
			t.Fatalf("%s 的历史、工具配对和无标记请求不一致: %v, got=%v want=%v", protocol, err, out, baseline)
		}
	}
}

// TestWorkBuddySkipRunBoundaries 通过 Chat 请求校验标记的角色、类型和作用域，不允许借此吞掉其他能力。
// 参数 t 为测试上下文；错误须定位原消息路径且不回显输入内容，所有数据均为内存夹具。
func TestWorkBuddySkipRunBoundaries(t *testing.T) {
	for _, tc := range []struct {
		message map[string]any
		field   string
	}{
		{map[string]any{"role": "user", "skipRun": "private-marker"}, "skipRun"},
		{map[string]any{"role": "assistant", "agent": "cli", "skipRun": nil}, "skipRun"},
		{map[string]any{"role": "user", "skipRun": 1}, "skipRun"},
		{map[string]any{"role": "system", "skipRun": true}, "skipRun"},
		{map[string]any{"role": "user", "skipRun": true, "unknownFlag": true}, "unknownFlag"},
		{map[string]any{"role": "user", "skipRun": true, "stepSeq": 1}, "stepSeq"},
	} {
		tc.message["content"] = "Earlier request."
		_, err := ParseDialogue("openai-chat", map[string]any{"messages": []any{tc.message, map[string]any{"role": "user", "content": "Continue."}}})
		if err == nil || !strings.Contains(err.Error(), "messages[0]."+tc.field) || strings.Contains(err.Error(), "private-marker") {
			t.Fatalf("无效历史标记未被正确定位: %v, 错误=%v", tc.message, err)
		}
	}
}

// TestWorkBuddyChatTrackingBridge 使用实际客户端的消息字段复现 Chat 转 Responses 失败；
// 验证客户端跟踪字段不会泄漏或改变正文、同协议原始请求保留，未知及错误字段仍拒绝；无需外部数据或清理。
func TestWorkBuddyChatTrackingBridge(t *testing.T) {
	body := map[string]any{"model": "example", "messages": []any{
		map[string]any{"role": "user", "content": "hello", "startsNewUserRequest": true, "agent": "cli", "conversationRequestId": "req-1"},
		map[string]any{"role": "assistant", "content": "hello back", "conversationRequestId": "req-1", "messageId": "msg-1", "stepSeq": 1, "model": "example", "requestModelId": "example", "requestModelName": "example", "traceId": "trace-1", "rawUsage": map[string]any{"prompt_tokens": 1}, "agent": "cli", "usage": map[string]any{"completion_tokens": 1}},
	}}
	d, err := ParseDialogue("openai-chat", body)
	if err != nil {
		t.Fatalf("真实 WorkBuddy 消息应可解析: %v", err)
	}
	out, err := EncodeDialogue(d, "openai-responses", "example")
	if err != nil {
		t.Fatalf("WorkBuddy 消息应能转换为 Responses: %v", err)
	}
	if strings.Contains(string(mustEncode(out)), "conversationRequestId") || strings.Contains(string(mustEncode(out)), `"agent"`) {
		t.Fatal("客户端跟踪字段不应作为上游模型能力外发")
	}
	if !strings.Contains(string(mustEncode(out)), "hello back") {
		t.Fatal("转换丢失对话正文")
	}
	native, err := EncodeDialogue(d, "openai-chat", "example")
	if err != nil || !strings.Contains(string(mustEncode(native)), "conversationRequestId") {
		t.Fatal("同协议原始请求应保留")
	}
}

// TestWorkBuddyChatTrackingRejectsUnknown 验证带未知字段或伪造跟踪信息不能静默丢弃；无需外部数据或清理。
func TestWorkBuddyChatTrackingRejectsUnknown(t *testing.T) {
	for _, extra := range []map[string]any{{"agent": "cli", "business": "must-keep"}, {"agent": 7}, {"agent": "other", "startsNewUserRequest": true}, {"startsNewUserRequest": true}, {"agent": "cli", "stepSeq": -1}, {"agent": "cli", "usage": "invalid"}, {"agent": "cli", "conversationRequestId": 123}} {
		m := map[string]any{"role": "user", "content": "hello"}
		for k, v := range extra {
			m[k] = v
		}
		if _, err := ParseDialogue("openai-chat", map[string]any{"messages": []any{m}}); err == nil {
			t.Fatalf("不应静默接收未知跟踪字段: %v", extra)
		}
	}
}
