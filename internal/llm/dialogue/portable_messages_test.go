package dialogue

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
)

// TestPortableMessagesForChat 验证已完成 Messages 历史转 Chat 时只清理旧签名。
// t 使用已配对的工具和后续用户消息，核对正文、工具参数与 ID、当前配置及原生回放；仅内存对象，无资源清理。
func TestPortableMessagesForChat(t *testing.T) {
	const input = `{
	  "model":"public","max_tokens":128,
	  "messages":[
	    {"role":"user","content":"Look up the value."},
	    {"role":"assistant","content":[
	      {"type":"text","text":"Checking."},
	      {"type":"thinking","thinking":"Private reasoning.","signature":"source-signature"},
	      {"type":"tool_use","id":"call_a","name":"lookup","input":{"key":"alpha"}},
	      {"type":"tool_use","id":"call_b","name":"lookup","input":{"key":"beta"}}
	    ]},
	    {"role":"user","content":[
	      {"type":"tool_result","tool_use_id":"call_a","content":"Value A."},
	      {"type":"tool_result","tool_use_id":"call_b","content":"Value B."}
	    ]},
	    {"role":"assistant","content":[{"type":"redacted_thinking","data":"source-redaction"},{"type":"text","text":"Both values found."}]},
	    {"role":"user","content":"Summarize the previous answer."}
	  ]
	}`
	var request map[string]any
	if err := json.Unmarshal([]byte(input), &request); err != nil {
		t.Fatal(err)
	}
	dialogue, err := ParseDialogue("anthropic-messages", request)
	if err != nil {
		t.Fatal(err)
	}
	chat, err := EncodeDialogue(dialogue, "openai-chat", "target")
	if err != nil {
		t.Fatal(err)
	}
	want := `[{"role":"user","content":"Look up the value."},{"role":"assistant","content":"Checking.","tool_calls":[
	  {"id":"call_a","type":"function","function":{"name":"lookup","arguments":"{\"key\":\"alpha\"}"}},
	  {"id":"call_b","type":"function","function":{"name":"lookup","arguments":"{\"key\":\"beta\"}"}}
	]},{"role":"tool","tool_call_id":"call_a","content":"Value A."},{"role":"tool","tool_call_id":"call_b","content":"Value B."},
	{"role":"assistant","content":"Both values found."},{"role":"user","content":"Summarize the previous answer."}]`
	var wantMessages []any
	if err := json.Unmarshal([]byte(want), &wantMessages); err != nil {
		t.Fatal(err)
	}
	if chat["model"] != "target" || !reflect.DeepEqual(chat["messages"], wantMessages) {
		t.Fatalf("正文、工具调用或结果被丢弃或拆错：%#v", chat)
	}
	if _, err := EncodeDialogue(dialogue, "openai-responses", "target"); err == nil {
		t.Fatal("Responses 候选仍不得迁移这份签名")
	}
	native, err := EncodeDialogue(dialogue, "anthropic-messages", "target")
	if err != nil || !reflect.DeepEqual(native["messages"], request["messages"]) {
		t.Fatalf("Chat 投影改动了原生签名历史：%v", err)
	}

	request["thinking"] = map[string]any{"type": "adaptive"}
	dialogue, err = ParseDialogue("anthropic-messages", request)
	if err != nil {
		t.Fatal(err)
	}
	chat, err = EncodeDialogue(dialogue, "openai-chat", "target")
	if err != nil || chat["reasoning_effort"] != "medium" {
		t.Fatalf("当前请求的自适应推理配置未沿用既有映射：%v, %v", chat, err)
	}
	request["thinking"] = map[string]any{"type": "enabled", "budget_tokens": 1024}
	dialogue, err = ParseDialogue("anthropic-messages", request)
	if err != nil {
		t.Fatal(err)
	}
	var field *RequestFieldError
	if _, err = EncodeDialogue(dialogue, "openai-chat", "target"); !errors.As(err, &field) || field.Field != "thinking.budget_tokens" {
		t.Fatalf("当前请求不兼容的推理预算应返回字段错误：%v", err)
	}
}

// TestPortableMessagesRejectsUnsafeHistory 验证当前工具轮、未配对结果、纯签名消息和 Responses 封装不可丢弃。
// 参数 t 构造完整 Messages 请求并走公开编码函数，确认错误定位原字段且不包含签名值；无外部资源。
func TestPortableMessagesRejectsUnsafeHistory(t *testing.T) {
	const user = `{"role":"user","content":"Continue."}`
	const call = `{"type":"tool_use","id":"call_a","name":"lookup","input":{}}`
	const signature = `{"type":"thinking","thinking":"Private reasoning.","signature":"private-signature"}`
	const redacted = `{"type":"redacted_thinking","data":"private-redaction"}`
	const text = `{"type":"text","text":"Found it."}`
	const result = `{"role":"user","content":[{"type":"tool_result","tool_use_id":"call_a","content":"Result."}]}`
	for _, tc := range []struct{ name, assistant, suffix, field string }{
		{"active tool result", signature + "," + call, "," + result, "messages[1].content[0].signature"},
		{"result plus adjacent user text", signature + "," + call, "," + result + "," + user, "messages[1].content[0].signature"},
		{"missing result", signature + "," + call, "," + user, "messages[1].content[0].signature"},
		{"unknown result", signature + "," + call, "," + strings.Replace(result, "call_a", "unknown", 1) + "," + user, "messages[1].content[0].signature"},
		{"assistant prefill", text + "," + redacted, "", "messages[1].content[1].data"},
		{"empty trailing user", signature + "," + text, `,{"role":"user","content":""}`, "messages[1].content[0].signature"},
		{"only redacted content", redacted, "," + user, "messages[1].content[0].data"},
		{"foreign envelope", strings.Replace(signature, "private-signature", ResponsesReasoningSignaturePrefix+"ciphertext", 1) + "," + text, "," + user, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			raw := `{"messages":[` + user + `,{"role":"assistant","content":[` + tc.assistant + `]}` + tc.suffix + `]}`
			var body map[string]any
			if err := json.Unmarshal([]byte(raw), &body); err != nil {
				t.Fatal(err)
			}
			d, err := ParseDialogue("anthropic-messages", body)
			if err != nil {
				t.Fatal(err)
			}
			if _, err = EncodeDialogue(d, "openai-chat", "target"); err == nil || strings.Contains(err.Error(), "private-") {
				t.Fatalf("请求未被安全拒绝：%v", err)
			}
			var field *RequestFieldError
			if tc.field != "" && (!errors.As(err, &field) || field.Field != tc.field) {
				t.Fatalf("错误未定位原请求字段 %s：%v", tc.field, err)
			}
		})
	}
}
