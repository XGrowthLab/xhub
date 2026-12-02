package dialogue

import "fmt"

// portableMessagesForChat 为标准 Messages 转 Chat 构造保留正文和工具记录的历史副本。
// 参数 d 为已校验的 Messages 请求，返回独立投影或带原始块路径的能力错误。
// 编码器仅在 Chat 候选遇到 Messages 原生历史时调用。移除整个带厂商签名的 thinking/redacted_thinking 块，
// 包括块内公开推理正文，避免把厂商绑定的推理作为普通 Chat 推理重放；这与保留 Chat reasoning_content 的 PortableChatHistory 不同。
// 原协议正文不变，网关封装的 Responses 密文不作为可移除的 Claude 签名。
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
						if len(d.Turns) == 0 || d.Turns[len(d.Turns)-1].Role != "user" || !messagesHistoryIsComplete(messages) {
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
	projected, err := ParseDialogue("anthropic-messages", body)
	// 重新解析仅替换正文投影；可信执行标记与工具身份映射不属于客户端正文，必须从原请求保留。
	projected.DeferredResponses, projected.NativeResponses, projected.ToolBindings = d.DeferredResponses, d.NativeResponses, d.ToolBindings
	return projected, err
}

// messagesHistoryIsComplete 判断是否可以丢弃 Messages 历史中的旧签名。
// 参数为已校验的原序消息，返回是否以新用户轮结尾且所有历史工具结果都与先前调用配对。
// 最后一条用户消息携带工具结果时仍属于原工具轮；其后独立追加普通用户消息则开始新轮。仅读取历史。
func messagesHistoryIsComplete(messages []any) bool {
	if len(messages) == 0 || dialogueMap(messages[len(messages)-1])["role"] != "user" {
		return false
	}

	pending := make(map[string]bool)
	for i, item := range messages {
		message := dialogueMap(item)
		role := dialogueString(message["role"])
		if role == "system" || role == "developer" {
			// 系统指令不推进工具轮；已有解析器已验证其内容，仍由后续编码原样保留。
			continue
		}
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
				if role != "user" || i == len(messages)-1 || !pending[id] {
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
