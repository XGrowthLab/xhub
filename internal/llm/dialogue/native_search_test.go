package dialogue

import "testing"

// TestNativeWebSearchRequested 用参数 t 核对路由与计费的识别结果和协议拒绝字段，区分历史与普通函数。
// 使用内存请求覆盖顶层、additional_tools、显式工具选择、空数据和未知协议，失败报告协议用例和字段；无返回值和待清理资源。
func TestNativeWebSearchRequested(t *testing.T) {
	for _, tc := range []struct {
		name, protocol string
		body           map[string]any
		field          string
	}{
		{"responses", "openai-responses", map[string]any{"tools": []any{map[string]any{"type": "web_search_preview_2025_03_11"}}}, "tools[0].type"},
		{"additional tools", "openai-responses", map[string]any{"input": []any{map[string]any{"type": "additional_tools", "tools": []any{map[string]any{"type": "web_search"}}}}}, "input[0].tools[0].type"},
		{"forced", "openai-responses", map[string]any{"tool_choice": map[string]any{"type": "web_search"}}, "tool_choice.type"},
		{"chat", "openai-chat", map[string]any{"web_search_options": map[string]any{}}, "web_search_options"},
		{"messages", "anthropic-messages", map[string]any{"tools": []any{map[string]any{"type": "web_search_20250305"}}}, "tools[0].type"},
		{"future search", "openai-responses", map[string]any{"tools": []any{map[string]any{"type": "web_search_20300101"}}}, "tools[0].type"},
		{"additional indexed", "openai-responses", map[string]any{"input": []any{nil, map[string]any{"type": "additional_tools", "tools": []any{nil, map[string]any{"type": "web_search_private"}}}}}, "input[1].tools[1].type"},
		{"tool indexes", "anthropic-messages", map[string]any{"tools": []any{nil, map[string]any{"type": "web_search_20300101"}, map[string]any{"type": "web_search"}}}, "tools[1].type"},
		{"chat precedence", "openai-chat", map[string]any{"web_search_options": map[string]any{}, "tool_choice": map[string]any{"type": "web_search"}}, "web_search_options"},
		{"empty declarations", "openai-chat", map[string]any{"web_search_options": nil, "tools": 5, "tool_choice": "web_search"}, ""},
		{"history only", "openai-responses", map[string]any{"input": []any{map[string]any{"type": "web_search_call"}}}, ""},
		{"user function", "openai-chat", map[string]any{"tools": []any{map[string]any{"type": "function", "function": map[string]any{"name": "web_search"}}}}, ""},
		{"other protocol", "gemini", map[string]any{"tools": []any{map[string]any{"type": "web_search"}}}, ""},
		{"nil", "openai-responses", nil, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := NativeWebSearchRequested(tc.protocol, tc.body); got != (tc.field != "") {
				t.Fatalf("搜索识别错误：%v，预期路径 %q", got, tc.field)
			}
			if got := NativeWebSearchField(tc.protocol, tc.body); got != tc.field {
				t.Fatalf("原生搜索字段定位错误：%q，期望 %q", got, tc.field)
			}
		})
	}
}
