package dialogue

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"

	dpcontract "github.com/sunqirui1987/xhub/internal/dataplane/contract"
)

// applyBridgeCacheKey 在 BuildDialogue 已选定 Responses 上游后，为 Chat/Messages 补充前缀缓存路由键。
// payload 是当前候选独有的编码结果，source 是入口协议，plan 是可信路由计划。仅修改缺键的正文，无返回值。
// 无身份、探测、随机会话或无法可靠确定首轮时不补键。键仅供上游路由，不改变授权、计价或整条响应缓存。
func applyBridgeCacheKey(payload map[string]any, source string, plan *dpcontract.RoutePlan) {
	if (source != "anthropic-messages" && source != "openai-chat") || plan == nil ||
		plan.Caller == "" || plan.Alias == "" || plan.SessionID == "" {
		return
	}
	if _, supplied := payload["prompt_cache_key"]; supplied {
		return
	}
	var signal any
	switch plan.SessionSource {
	case "explicit":
		signal = plan.SessionID
	case "prompt":
		// 用协议转换后的首轮，避免可移动的 Anthropic cache_control 标记改变路由。
		// 只纳入开头指令及首条用户输入。追加的助手、工具结果与后续问题不能打散同一会话。
		items, _ := payload["input"].([]any)
		for i, raw := range items {
			item, _ := raw.(map[string]any)
			if item["role"] == "user" {
				signal = items[:i+1]
				break
			}
			if item["role"] != "system" && item["role"] != "developer" {
				return
			}
		}
		if signal == nil {
			return
		}
	default:
		return
	}
	// 用结构化编码隔离鉴权范围、入口、模型与信号类型，不暴露密钥摘要、原始会话 ID 或提示词。
	data, err := json.Marshal([]any{plan.Caller, source, plan.Alias, payload["model"], plan.SessionSource, signal})
	if err != nil {
		return
	}
	sum := sha256.Sum256(data)
	payload["prompt_cache_key"] = "xh_v1_" + base64.RawURLEncoding.EncodeToString(sum[:])
}
