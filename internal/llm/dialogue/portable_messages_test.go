package dialogue

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
)

// TestPortableMessagesForChat 验证已完成 Messages 历史转 Chat 时移除带签名推理块，保留公开正文及工具记录。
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

// TestMessagesHistoryIsComplete 直接核对工具轮的安全边界，覆盖合法新轮、多轮、缺失与错配。
// 参数 t 使用 JSON 内存历史；返回断言结果，不调用上游、不产生需清理的数据。
func TestMessagesHistoryIsComplete(t *testing.T) {
	const user = `{"role":"user","content":"Summarize."}`
	const call = `{"role":"assistant","content":[{"type":"tool_use","id":"a","name":"lookup","input":{}}]}`
	const result = `{"role":"user","content":[{"type":"tool_result","tool_use_id":"a","content":"Value."}]}`
	for _, tc := range []struct {
		name, history string
		want          bool
	}{
		{"empty", `[]`, false},
		{"new user turn", `[` + user + `]`, true},
		{"completed tool then new user", `[` + user + `,` + call + `,` + result + `,` + user + `]`, true},
		{"two completed tool rounds", `[` + user + `,` + call + `,` + result + `,` + call + `,` + result + `,` + user + `]`, true},
		{"system and developer", `[{"role":"system","content":"Be concise."},{"role":"developer","content":"Use tools."},` + user + `]`, true},
		{"active tool result", `[` + user + `,` + call + `,` + result + `]`, false},
		{"assistant while pending", `[` + call + `,{"role":"assistant","content":"Done."},` + result + `,` + user + `]`, false},
		{"empty call id", `[` + strings.Replace(call, `"id":"a"`, `"id":""`, 1) + `,` + user + `]`, false},
		{"duplicate pending call", `[{"role":"assistant","content":[{"type":"tool_use","id":"a"},{"type":"tool_use","id":"a"}]},` + user + `]`, false},
		{"call in user message", `[` + strings.Replace(call, `"assistant"`, `"user"`, 1) + `,` + user + `]`, false},
		{"result in assistant message", `[` + call + `,` + strings.Replace(result, `"user"`, `"assistant"`, 1) + `,` + user + `]`, false},
		{"unknown result", `[` + call + `,` + strings.Replace(result, `"a"`, `"missing"`, 1) + `,` + user + `]`, false},
		{"text before result", `[` + call + `,{"role":"user","content":[{"type":"text","text":"Continue."}]},` + result + `,` + user + `]`, false},
		{"text string while pending", `[` + call + `,` + user + `]`, false},
		{"result mixed into final user", `[` + call + `,{"role":"user","content":[{"type":"tool_result","tool_use_id":"a","content":"Value."},{"type":"text","text":"Summarize."}]}]`, false},
		{"unknown role", `[{"role":"unknown","content":"Text."},` + user + `]`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var history []any
			if err := json.Unmarshal([]byte(tc.history), &history); err != nil {
				t.Fatal(err)
			}
			if got := messagesHistoryIsComplete(history); got != tc.want {
				t.Fatalf("工具轮边界判断不符：got %v, want %v", got, tc.want)
			}
		})
	}
}

// TestPortableMessagesAdjacentUserTurn 验证已返回工具结果后独立新用户轮可以切到 Chat，系统指令和工具结果均保留。
// 参数 t 仅解析内存历史，核对完整出站和原生重放不变；不创建外部资源。
func TestPortableMessagesAdjacentUserTurn(t *testing.T) {
	for _, role := range []string{"system", "developer"} {
		t.Run(role, func(t *testing.T) {
			var body map[string]any
			if err := json.Unmarshal([]byte(`{"messages":[{"role":"`+role+`","content":"Be concise."},{"role":"user","content":"Look up."},{"role":"assistant","content":[{"type":"thinking","thinking":"Private reasoning.","signature":"source-signature"},{"type":"tool_use","id":"a","name":"lookup","input":{}}]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"a","content":"Value."}]},{"role":"user","content":"Summarize."}]}`), &body); err != nil {
				t.Fatal(err)
			}
			d, err := ParseDialogue("anthropic-messages", body)
			if err != nil {
				t.Fatal(err)
			}
			d.NativeResponses, d.DeferredResponses = true, true
			projected, err := portableMessagesForChat(d)
			if err != nil || !projected.NativeResponses || !projected.DeferredResponses {
				t.Fatalf("合法工具历史投影失败或执行标记丢失：%v", err)
			}
			chat, err := EncodeDialogue(d, "openai-chat", "target")
			if err != nil {
				t.Fatal(err)
			}
			messages := dialogueList(chat["messages"])
			if len(messages) != 5 || dialogueMap(messages[0])["role"] != role || dialogueMap(messages[3])["tool_call_id"] != "a" || dialogueMap(messages[3])["content"] != "Value." || dialogueMap(messages[4])["content"] != "Summarize." {
				t.Fatalf("新轮出站丢失系统指令、工具身份或正文：%#v", chat)
			}
			encoded, _ := json.Marshal(chat)
			if strings.Contains(string(encoded), "Private reasoning.") || strings.Contains(string(encoded), "source-signature") {
				t.Fatal("厂商签名或推理正文泄漏到 Chat")
			}
			native, err := EncodeDialogue(d, "anthropic-messages", "source")
			if err != nil || !reflect.DeepEqual(native["messages"], body["messages"]) {
				t.Fatalf("投影修改原生历史：%v", err)
			}
		})
	}
}

// TestPortableMessagesWithoutSignedBlock 验证无签名块时不重新解析请求，空投影也不触发越界；仅内存验证，无需清理。
func TestPortableMessagesWithoutSignedBlock(t *testing.T) {
	d := Dialogue{Native: map[string]any{"messages": []any{map[string]any{"role": "user", "content": "Hello."}}}}
	got, err := portableMessagesForChat(d)
	if err != nil || !reflect.DeepEqual(got, d) {
		t.Fatalf("无签名历史被修改：%v", err)
	}
}
