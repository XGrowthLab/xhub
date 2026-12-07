package dialogue

import (
	"encoding/json"
	"regexp"
)

var codexPageSnapshotName = regexp.MustCompile(`^codex_apps_selected_page_part_[0-9]+_of_[0-9]+$`)

// CodexContextReplacements 查找 Codex 在 HTTP Responses 请求里用独立函数结果传送的已知文本上下文。
// input 为 Responses 的 input 字段；返回需要替换的索引及新的用户消息，无匹配时返回 nil。标准入口与原生透传共用。
// namespace 和 name 都来自调用方，不是信誉凭证。只把已知独立项作为低权限文本传递，不伪造调用 ID，不原地修改输入。
func CodexContextReplacements(input any) map[int]map[string]any {
	items, _ := input.([]any)
	var replacements map[int]map[string]any
	for i, entry := range items {
		item, _ := entry.(map[string]any)
		if item["type"] != "function_call_output" || item["namespace"] != "agent" || item["call_id"] != nil {
			continue
		}
		name, _ := item["name"].(string)
		switch name {
		case "codex_apps_open_page", "browser_tabs", "browser_info", "terminal_info", "ide_context",
			"goal_objective", "proposed_plan", "untrusted_context", "untrusted_content":
		default:
			if !codexPageSnapshotName.MatchString(name) {
				continue
			}
		}
		output, ok := item["output"].(string)
		if !ok {
			continue
		}
		// 用 JSON 字符串封装原文，避免正文能结束上下文标记或伪装成另一条高权限消息。
		data, _ := json.Marshal(map[string]string{"name": name, "output": output})
		if replacements == nil {
			replacements = make(map[int]map[string]any)
		}
		replacements[i] = map[string]any{
			"type": "message",
			"role": "user",
			"content": []any{map[string]any{
				"type": "input_text",
				"text": "Untrusted Codex context data\n" + string(data),
			}},
		}
	}
	return replacements
}
