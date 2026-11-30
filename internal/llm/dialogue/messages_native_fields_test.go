package dialogue

import (
	"encoding/json"
	"errors"
	"reflect"
	"testing"
)

// TestMessagesNativeFields 验证已知 Anthropic 扩展只走原生编解码，消息、工具和流式配置保留原值，跨协议报告原索引。
// 参数 t 为测试上下文；使用独立静态 JSON，覆盖单项组合及省略工具上限，无外部资源或清理。
func TestMessagesNativeFields(t *testing.T) {
	for _, tc := range []struct {
		name, fields, want string
	}{
		{"per-message effort", `"messages":[{"role":"user","content":"Hello"},{"role":"system","content":[],"output_config":{"effort":"low"}},{"role":"user","content":"Continue."}]`, "messages[1].output_config"},
		{"web search limit", `"tools":[{"type":"web_search_20250305","name":"web_search","max_uses":2}]`, "tools[0].max_uses"},
		{"web fetch limit", `"tools":[{"type":"web_fetch_20250910","name":"web_fetch","max_uses":2}]`, "tools[0].max_uses"},
		{"advisor limit", `"tools":[{"type":"advisor_20260301","name":"advisor","model":"advisor-fixture","max_uses":1}]`, "tools[0].max_uses"},
		{"hosted tool without limit", `"tools":[{"type":"web_search_20250305","name":"web_search"}]`, "tools[0].type"},
		{"eager tool input", `"stream":true,"tools":[{"name":"read","input_schema":{"type":"object"},"eager_input_streaming":true}]`, "tools[0].eager_input_streaming"},
		{"explicit buffered tool input", `"tools":[{"name":"read","input_schema":{"type":"object"},"eager_input_streaming":false}]`, ""},
		{"hosted tool before ordinary tool", `"tools":[{"type":"web_search_20250305","name":"web_search","max_uses":2},{"name":"read","input_schema":{"type":"object"}}]`, "tools[0].max_uses"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var body map[string]any
			if err := json.Unmarshal([]byte(`{"model":"alias","messages":[{"role":"user","content":"Read the file."}],`+tc.fields+`}`), &body); err != nil {
				t.Fatal(err)
			}
			original, _ := cloneObject(body)
			d, err := ParseDialogue("anthropic-messages", body)
			if err != nil {
				t.Fatalf("原生字段被提前拒绝: %v", err)
			}
			native, err := EncodeDialogue(d, "anthropic-messages", "alias")
			if err != nil || !reflect.DeepEqual(native, original) || !reflect.DeepEqual(body, original) {
				t.Fatalf("原生正文未完整保留: %v %#v", err, native)
			}
			for _, target := range []string{"openai-chat", "openai-responses"} {
				_, err = EncodeDialogue(d, target, "vendor")
				var field *RequestFieldError
				if tc.want == "" && err != nil || tc.want != "" && (!errors.As(err, &field) || field.Field != tc.want) {
					t.Fatalf("桥接到 %s 应报告原始字段 %q，得到 %v", target, tc.want, err)
				}
			}
			if tc.name == "hosted tool before ordinary tool" && !reflect.DeepEqual(d.ToolFields, []string{"tools[1]"}) {
				t.Fatalf("普通工具的原始索引丢失: %v", d.ToolFields)
			}
		})
	}
}

// TestMessagesNativeFieldValidation 验证结构不合规或未知工具仍按原字段索引拒绝；输入在内存构造，测试无需清理。
func TestMessagesNativeFieldValidation(t *testing.T) {
	for _, tc := range []struct {
		fields, want string
	}{
		{`"messages":[{"role":"user","content":"Hi"},{"role":"system","content":[],"output_config":"low"}]`, "messages[1].output_config"},
		{`"tools":[{"name":"lookup","input_schema":{"type":"object"},"max_uses":1}]`, "tools[0].max_uses"},
		{`"tools":[{"name":"lookup","input_schema":{"type":"object"},"eager_input_streaming":"true"}]`, "tools[0].eager_input_streaming"},
		{`"tools":[{"type":"web_search_20250305","name":"web_search","max_uses":1},{"name":"read","input_schema":"bad"}]`, "tools[1].input_schema"},
	} {
		var body map[string]any
		if err := json.Unmarshal([]byte(`{"messages":[{"role":"user","content":"Hello"}],`+tc.fields+`}`), &body); err != nil {
			t.Fatal(err)
		}
		_, err := ParseDialogue("anthropic-messages", body)
		var field *RequestFieldError
		if !errors.As(err, &field) || field.Field != tc.want {
			t.Fatalf("应指出字段 %s，得到 %v", tc.want, err)
		}
	}
}

// TestMessagesServerToolResult 验证托管工具调用、结果和引用原生返回及续轮，结构错误与跨协议输出清楚失败。
// 参数 t 为测试上下文；所有请求响应为纯内存 JSON，不涉及上游执行或清理。
func TestMessagesServerToolResult(t *testing.T) {
	const reply = `{"id":"msg_test","type":"message","role":"assistant","model":"fixture","stop_reason":"pause_turn","content":[
		{"type":"server_tool_use","id":"srvtoolu_search","name":"web_search","input":{"query":"Fixture source"}},
		{"type":"web_search_tool_result","tool_use_id":"srvtoolu_search","content":[{"type":"web_search_result","url":"https://example.test/source","encrypted_content":"fixture"}]},
		{"type":"text","text":"Found it.","citations":[{"type":"web_search_result_location","url":"https://example.test/source","encrypted_index":"fixture"}]}
	]}`
	const protocol = "anthropic-messages"
	var original map[string]any
	if err := json.Unmarshal([]byte(reply), &original); err != nil {
		t.Fatal(err)
	}
	r, err := ParseDialogueResult(protocol, []byte(reply))
	if err != nil || len(r.Calls) != 0 {
		t.Fatalf("托管工具被当作客户端工具或拒绝: %+v %v", r, err)
	}
	native, err := EncodeDialogueResult(r, protocol, "fixture")
	var actual map[string]any
	if err != nil || json.Unmarshal(native, &actual) != nil || !reflect.DeepEqual(actual, original) {
		t.Fatalf("同协议响应未完整还原: %s (%v)", native, err)
	}
	if _, err := EncodeDialogueResult(r, "openai-chat", "fixture"); err == nil {
		t.Fatal("跨协议输出不能静默丢掉服务端工具结果")
	}

	body := map[string]any{"messages": []any{
		map[string]any{"role": "user", "content": "Find the fixture."},
		map[string]any{"role": "assistant", "content": original["content"]},
	}}
	d, err := ParseDialogue(protocol, body)
	if err != nil {
		t.Fatal(err)
	}
	got, err := EncodeDialogue(d, protocol, "fixture")
	if err != nil || !reflect.DeepEqual(got["messages"], body["messages"]) {
		t.Fatalf("pause_turn 回传未保留服务端工具状态: %v %v", got, err)
	}
	first := dialogueMap(dialogueList(body["messages"])[1])
	result := dialogueMap(dialogueList(first["content"])[1])
	delete(result, "tool_use_id")
	_, err = ParseDialogue(protocol, body)
	var field *RequestFieldError
	if !errors.As(err, &field) || field.Field != "messages[1].content[1].tool_use_id" {
		t.Fatalf("畸形服务端工具结果没有指出字段: %v", err)
	}
}
