package billing

import (
	"bytes"
	"encoding/json"
	"io"
	"strings"

	"github.com/sunqirui1987/xhub/internal/catalog"
)

// WithRequestContext 冻结实际出站请求是否为已识别的标准非音频对话；参数为协议与原始JSON，返回独立计划。
// 软预算准入调用，复用严格请求维度校验但不拒绝/修改原请求；未知扩展、音频、批处理保持false，不能据此省略其报价。
func (p SoftPricePlan) WithRequestContext(protocol string, raw []byte) SoftPricePlan {
	p.standardDialogue = false
	p.textDialogue = false
	if protocol != "openai-chat" && protocol != "openai-responses" && protocol != "anthropic-messages" {
		return p
	}
	var body map[string]any
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	if d.Decode(&body) != nil || body == nil || d.Decode(new(any)) != io.EOF {
		return p
	}
	images := false
	_, err := budgetRequest(body, protocol, &images)
	p.standardDialogue = err == nil
	p.textDialogue = err == nil && !images
	return p
}

// softAudioUsage 在通用token转换前检查原始音视频计量，不能因Normalize丢失未知分桶而按文字费率计价。
// 参数是只读上游用量树；明确非负零允许，非零、空值或非数字维度返回未计价错误；搜索与图像沿既有专门路径验证。
func softAudioUsage(raw map[string]any) error {
	for key, value := range raw {
		if strings.Contains(key, "audio") || strings.Contains(key, "video") {
			n, valid := budgetUsageInteger(value)
			if !valid || n != 0 {
				return budgetFailure("invalid_usage", "measured audio or video usage has no supported token price")
			}
		}
		if nested, ok := value.(map[string]any); ok {
			if err := softAudioUsage(nested); err != nil {
				return err
			}
		}
		if nested, ok := value.([]any); ok {
			for _, item := range nested {
				if err := softAudioUsage(map[string]any{"item": item}); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// softTokenRates 将已完整校验的费率副本投影到本次标准对话；保留原始冻结证据，不修改持久部署。
// 缓存别名必须有唯一同价全天cache且无任何峰谷覆盖；音频仅在请求已证明非音频时排除，batch报价保留但不选为实时价。
func softTokenRates(rates []catalog.Rate, inactiveAudio bool) ([]catalog.Rate, error) {
	var explicit, ordinary *catalog.Rate
	timedCache := false
	for i := range rates {
		r := &rates[i]
		// input/cached优先于cache_read参与选择，即使为全天也不能被当作无关价目忽略。
		if r.Measure == "token" && r.Side == "input" && r.Variant == "cached" {
			timedCache = true
		}
		if r.Side != "cache_read" || r.Measure != "token" {
			continue
		}
		if r.Window != "all" {
			timedCache = true
		}
		if r.Variant == "ex" {
			explicit = r
		} else if r.Variant == "" && r.SourceKey == "cache" && r.Window == "all" {
			ordinary = r
		}
	}
	if explicit != nil && (ordinary == nil || timedCache || !catalog.SameTokenUnitPrice(explicit.USD, 1, ordinary.USD, 1)) {
		return nil, budgetFailure("unsupported_budget", "explicit cache price requires an identical ordinary cache token price without time overrides")
	}
	result := make([]catalog.Rate, 0, len(rates))
	for _, r := range rates {
		if r.Measure == "token" && (r.Side == "cache_read" && r.Variant == "ex" || inactiveAudio && r.Side == "input" && r.Variant == "a" && r.SourceKey == "a_input") {
			continue
		}
		result = append(result, r)
	}
	return result, nil
}

// softInputVariant 为单档软结算选择明确的输入变体；参数是已校验费率、原始及归一化用量、冻结的纯文本请求事实。
// 普通价沿用 uncached；t_input 必须有完整且一致的文本分桶并排除其他输入/缓存/非Token维度，返回 text 或错误。
// 不改变费率或原用量；未知明细与缺失事实不能变成较低文字价，已冻结 a_input 仍保留在证据快照中。
func softInputVariant(rates []catalog.Rate, raw map[string]any, usage catalog.Usage, textDialogue bool) (string, error) {
	text := false
	for _, rate := range rates {
		text = text || rate.Measure == "token" && rate.Side == "input" && rate.Variant == "text"
	}
	if !text {
		return "uncached", nil
	}
	fail := func() (string, error) {
		return "", budgetFailure("invalid_usage", "text token price requires complete text-only request and usage evidence")
	}
	if !textDialogue || usage.PricingBlocked != "" || usage.CachedTokens != 0 || usage.CacheWriteTokens != 0 || !usage.InputTokenDetails || usage.InputTextTokens != usage.PromptTokens || usage.InputImageTokens != 0 {
		return fail()
	}
	if err := budgetUsageDimensions(raw, "", false); err != nil {
		return fail()
	}
	// 新模态分支不借 token-only 转换丢弃独立时长；显式零可以保留，错误类型也不能按零处理。
	for _, key := range []string{"input_seconds", "seconds", "duration_seconds", "video_seconds", "audio_seconds"} {
		if value, exists := raw[key]; exists {
			if n, valid := budgetUsageInteger(value); !valid || n != 0 {
				return fail()
			}
		}
	}
	for _, rate := range rates {
		if rate.Measure == "token" && (rate.Side == "input" && (rate.Variant != "text" || rate.SourceKey != "t_input") || rate.Side == "cache_read" || rate.Side == "cache_write") {
			return fail()
		}
	}
	full := catalog.NormalizeUsage(raw)
	if full.InputImages != 0 || full.Images != 0 || full.InputSeconds != 0 || full.Seconds != 0 || full.ImageVariant != "" || full.OutputVariant != "" {
		return fail()
	}
	for _, key := range []string{"prompt_tokens_details", "input_tokens_details"} {
		value, exists := raw[key]
		if !exists {
			continue
		}
		details, ok := value.(map[string]any)
		if !ok {
			return fail()
		}
		for field, count := range details {
			n, valid := budgetUsageInteger(count)
			switch field {
			case "text_tokens":
				if !valid || n != usage.PromptTokens {
					return fail()
				}
			case "image_tokens", "audio_tokens", "cached_tokens", "cache_creation_tokens", "cache_write_tokens":
				if !valid || n != 0 {
					return fail()
				}
			default:
				return fail()
			}
		}
	}
	for _, key := range []string{"completion_tokens_details", "output_tokens_details"} {
		value, exists := raw[key]
		if !exists {
			continue
		}
		details, ok := value.(map[string]any)
		if !ok {
			return fail()
		}
		for field, count := range details {
			n, valid := budgetUsageInteger(count)
			switch field {
			case "text_tokens", "reasoning_tokens":
				// 普通 output 报价含推理输出；分桶可以重叠，但每个已报告子集不得超过总量。
				if !valid || n > usage.CompletionTokens {
					return fail()
				}
			case "audio_tokens", "image_tokens":
				if !valid || n != 0 {
					return fail()
				}
			default:
				return fail()
			}
		}
	}
	return "text", nil
}
