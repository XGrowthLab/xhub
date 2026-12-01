package dialogue

import "fmt"

// portableMessagesForChat 为标准 Messages 转 Chat 构造可移植的完整历史。
// 参数 d 为已校验的 Messages 请求，返回独立投影或带原始块路径的能力错误。
// 编码器仅在 Chat 候选遇到 Messages 原生历史时调用。原协议正文不变，网关封装的 Responses 密文不作为可移除的 Claude 签名。
func portableMessagesForChat(d Dialogue) (Dialogue, error) {
	messages := dialogueList(d.Native["messages"])
	portable := append([]any(nil), messages...)
	checked := false
	for i, item := range messages {
		message := dialogueMap(item)
		blocks := dialogueList(message["content"])
		var firstField string
		var kept []any
		hasContent := false
		for j, block := range blocks {
			part := dialogueMap(block)
			kind := dialogueString(part["type"])
			var field string
			switch kind {
			case "thinking":
				field = "signature"
			case "redacted_thinking":
				field = "data"
			}
			signature := dialogueString(part[field])
			if message["role"] == "assistant" && field != "" && signature != "" && !IsResponsesReasoningSignature(signature) {
				if firstField == "" {
					firstField = fmt.Sprintf("messages[%d].content[%d].%s", i, j, field)
					if !checked {
						if d.Turns[len(d.Turns)-1].Role != "user" || !messagesHistoryIsComplete(messages) {
							return d, &RequestFieldError{
								Field:   firstField,
								Message: "signed thinking history requires native Messages until the tool round is complete and a new user turn starts",
							}
						}
						checked = true
					}
					kept = append([]any(nil), blocks[:j]...)
				}
				continue
			}
			if kind != "thinking" && kind != "redacted_thinking" && (kind != "text" || dialogueString(part["text"]) != "") {
				hasContent = true
			}
			if firstField != "" {
				kept = append(kept, block)
			}
		}
		if firstField == "" {
			continue
		}
		if !hasContent {
			return d, &RequestFieldError{Field: firstField, Message: "removing signed thinking would leave an empty assistant message; use native Messages"}
		}
		copy := copyHistoryObject(message)
		copy["content"] = kept
		portable[i] = copy
	}
	if !checked {
		return d, nil
	}
	body := copyHistoryObject(d.Native)
	body["messages"] = portable
	// 从同一条消息重新投影，避免 thinking 把正文和同轮的 tool_calls 拆成多条 Chat 消息。
	return ParseDialogue("anthropic-messages", body)
}

// messagesHistoryIsComplete 判断是否可以丢弃 Messages 历史中的旧签名。
// 参数为已校验的原序消息，返回是否以新用户轮结尾且所有历史工具结果都与先前调用配对。
// 携带工具结果的相邻用户消息仍属于原工具轮，不因追加一条普通用户消息而变成新轮；仅读取历史。
func messagesHistoryIsComplete(messages []any) bool {
	userStart := len(messages)
	for userStart > 0 && dialogueMap(messages[userStart-1])["role"] == "user" {
		userStart--
	}
	if userStart == len(messages) {
		return false
	}

	pending := make(map[string]bool)
	for i, item := range messages {
		message := dialogueMap(item)
		role := dialogueString(message["role"])
		if role != "user" && (role != "assistant" || len(pending) != 0) {
			return false
		}
		blocks, isArray := message["content"].([]any)
		if !isArray && len(pending) != 0 {
			return false
		}
		for _, item := range blocks {
			block := dialogueMap(item)
			switch block["type"] {
			case "tool_use":
				id := dialogueString(block["id"])
				if role != "assistant" || id == "" || pending[id] {
					return false
				}
				pending[id] = true
			case "tool_result":
				id := dialogueString(block["tool_use_id"])
				if role != "user" || i >= userStart || !pending[id] {
					return false
				}
				delete(pending, id)
			default:
				if role == "user" && len(pending) != 0 {
					return false
				}
			}
		}
	}
	return len(pending) == 0
}
