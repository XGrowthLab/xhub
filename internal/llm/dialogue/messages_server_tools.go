package dialogue

import "fmt"

// messagesServerToolName 返回当前 Anthropic 服务端工具声明的固定名称。参数 kind 为原生 type，
// 未登记类型返回空串走共享函数校验；ParseDialogue 用于隔离不能跨协议投影的工具，无副作用。
func messagesServerToolName(kind string) string {
	switch kind {
	case "web_search_20250305", "web_search_20260209", "web_search_20260318":
		return "web_search"
	case "web_fetch_20250910", "web_fetch_20260209", "web_fetch_20260309", "web_fetch_20260318":
		return "web_fetch"
	case "advisor_20260301":
		return "advisor"
	default:
		return ""
	}
}

// ValidateMessagesServerBlock 识别服务端工具块并校验关联所需的外层结构。参数 block 为原生块，
// 返回是否识别和字段错误；请求历史、JSON 和 SSE 快照共用，不修改内容，结果载荷由 Anthropic 解释。
func ValidateMessagesServerBlock(block map[string]any) (bool, error) {
	switch block["type"] {
	case "server_tool_use":
		if dialogueString(block["id"]) == "" || dialogueString(block["name"]) == "" || dialogueMap(block["input"]) == nil {
			return true, fmt.Errorf("server tool use requires ID, name and object input")
		}
	case "web_search_tool_result", "web_fetch_tool_result", "advisor_tool_result",
		"code_execution_tool_result", "bash_code_execution_tool_result", "text_editor_code_execution_tool_result":
		if dialogueString(block["tool_use_id"]) == "" {
			return true, &RequestFieldError{Field: "tool_use_id", Message: "server tool result ID is required"}
		}
		switch block["content"].(type) {
		case []any, map[string]any:
		default:
			return true, &RequestFieldError{Field: "content", Message: "server tool result must be an array or object"}
		}
	default:
		return false, nil
	}
	return true, nil
}
