package dialogue

import (
	"fmt"
	"math"
)

// projectWorkBuddyMessageTracking 校验并移除 WorkBuddy Chat 消息中的客户端跟踪字段。
// 参数是解析器创建的消息副本；返回类型或角色错误，供 Chat 到其他协议的共享投影使用。
// 同协议原始正文不受影响；除独立的 skipRun 外，既有跟踪字段仍要求 cli 标记，未知能力由解析器拒绝。
func projectWorkBuddyMessageTracking(message map[string]any) error {
	// 切换模型时旧问答和工具结果可能只有 skipRun。它不表示可以跳过这一轮，
	// 因此只移除布尔标记，保留原消息、工具关联和顺序，禁止向上游透出跟踪信息。
	if value, ok := message["skipRun"]; ok {
		if _, valid := value.(bool); !valid {
			return &RequestFieldError{Field: "skipRun", Message: "must be boolean"}
		}
		switch dialogueString(message["role"]) {
		case "user", "assistant", "tool":
			delete(message, "skipRun")
		default:
			return &RequestFieldError{Field: "skipRun", Message: "invalid WorkBuddy message role"}
		}
	}
	agent, exists := message["agent"]
	if !exists || agent != "cli" {
		return nil
	}
	if role := dialogueString(message["role"]); role != "user" && role != "assistant" {
		return fmt.Errorf("invalid WorkBuddy message role")
	}
	for _, key := range []string{"conversationRequestId", "messageId", "model", "requestModelId", "requestModelName", "traceId"} {
		if value, ok := message[key]; ok {
			if _, valid := value.(string); !valid {
				return fmt.Errorf("invalid WorkBuddy %s", key)
			}
			delete(message, key)
		}
	}
	if value, ok := message["startsNewUserRequest"]; ok {
		if _, valid := value.(bool); !valid {
			return fmt.Errorf("invalid WorkBuddy startsNewUserRequest")
		}
		delete(message, "startsNewUserRequest")
	}
	if value, ok := message["stepSeq"]; ok {
		number, valid := dialogueNumber(value)
		if !valid || number < 0 || math.Trunc(number) != number {
			return fmt.Errorf("invalid WorkBuddy stepSeq")
		}
		delete(message, "stepSeq")
	}
	for _, key := range []string{"usage", "rawUsage"} {
		if value, ok := message[key]; ok {
			if _, valid := value.(map[string]any); !valid {
				return fmt.Errorf("invalid WorkBuddy %s", key)
			}
			delete(message, key)
		}
	}
	delete(message, "agent")
	return nil
}

// normalizeWorkBuddyChatReasoning 将 WorkBuddy 回传的助手历史推理文本统一为 reasoning_content。
// 参数是 ParseDialogue 的私有 Chat 消息副本；原地改写别名，类型或角色不符时返回字段错误。
// 非空的规范字段优先，空值无需投影；结构化推理扩展仍沿用原有校验与归属检查。
func normalizeWorkBuddyChatReasoning(message map[string]any) error {
	value, exists := message["reasoning"]
	if !exists {
		return nil
	}
	if message["role"] != "assistant" {
		return &RequestFieldError{Field: "reasoning", Message: "unsupported unified capability"}
	}
	if value != nil {
		text, ok := value.(string)
		if !ok {
			return &RequestFieldError{Field: "reasoning", Message: "must be a string"}
		}
		canonical := message["reasoning_content"]
		if text != "" && (canonical == nil || canonical == "") {
			message["reasoning_content"] = text
		}
	}
	delete(message, "reasoning")
	return nil
}
