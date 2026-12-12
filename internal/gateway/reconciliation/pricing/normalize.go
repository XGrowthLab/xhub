package pricing

import (
	"encoding/json"
	"io"
	"math"
	"strconv"
	"strings"
)

const maxTokenCount = int64(1<<53 - 1)

// count 读取有界非负整数Token；明确零与缺失分开，拒绝布尔、小数、溢出和无法精确表达的大浮点。
// 账单适配器调用；返回数值、是否提供和错误原因，无副作用。
func count(row map[string]any, key string, required bool) (int64, bool, string) {
	value, found := row[key]
	if !found || value == nil {
		if required {
			return 0, false, "missing_usage"
		}
		return 0, false, ""
	}
	var s string
	switch v := value.(type) {
	case json.Number:
		s = v.String()
	case string:
		s = v
	case int:
		s = strconv.Itoa(v)
	case int64:
		s = strconv.FormatInt(v, 10)
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) || math.Trunc(v) != v || v < 0 || v > float64(maxTokenCount) {
			return 0, true, "negative_or_noninteger_tokens"
		}
		s = strconv.FormatFloat(v, 'f', 0, 64)
	default:
		return 0, true, "negative_or_noninteger_tokens"
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n < 0 || n > maxTokenCount {
		return 0, true, "negative_or_noninteger_tokens"
	}
	return n, true, ""
}

// DecodeUsageObject 严格解码账单对象或JSON字符串，保留数字原文并区分合法空对象和缺失/损坏证据。
// 归一化与导入脱敏共用；参数为单个对象字段，返回对象及有效性，不接受null、数组或尾随第二个JSON，也不回显失败原文。
func DecodeUsageObject(value any) (map[string]any, bool) {
	if result, ok := value.(map[string]any); ok {
		return result, result != nil
	}
	if raw, ok := value.(string); ok {
		var result map[string]any
		d := json.NewDecoder(strings.NewReader(raw))
		d.UseNumber()
		if d.Decode(&result) == nil && result != nil && d.Decode(new(any)) == io.EOF {
			return result, true
		}
	}
	return nil, false
}

// object 读取可选的细分用量对象；缺失时返回nil供计数器保留未提供状态，必需的other必须另用DecodeUsageObject校验。
// 参数为可选字段，返回只读映射；不将缺失的必需账单证据替代成已知零缓存。
func object(value any) map[string]any {
	result, _ := DecodeUsageObject(value)
	return result
}

// Normalize 按调用方明确声明的网关版本归一化互斥Token桶；空契约、损坏的语义标记、未知 Claude 语义及未知 TTL 不猜测。
// other.billing_tokens只是表达式操作数（可能折倍率或并桶），绝不作为真实用量。返回记录哈希，不回显原始私密字段。
func Normalize(platform, contract, model string, row map[string]any) Normalization {
	result := Normalization{Status: "unknown", Contract: contract, Reasons: []string{}, EvidenceHash: hash(row)}
	fail := func(reason string) Normalization { result.Reasons = []string{reason}; return result }
	if !ValidContract(platform, contract) || contract == "" || contract == "unknown" {
		return fail("usage_semantics_unknown")
	}
	other, otherValid := DecodeUsageObject(row["other"])
	if platform == "newapi" && !otherValid {
		return fail("usage_other_evidence_missing")
	}
	// 本批只对标准文本Token价卡核对。存在独立模态计量时不能把整项误算成普通文本。
	for _, source := range []map[string]any{row, other, object(row["prompt_tokens_details"]), object(other["prompt_tokens_details"]), object(row["completion_tokens_details"]), object(other["completion_tokens_details"])} {
		for _, key := range []string{"image_input_tokens", "image_output_tokens", "image_tokens", "audio_tokens", "image_count", "audio_input_tokens", "audio_output_tokens"} {
			value, present, reason := count(source, key, false)
			if reason != "" {
				return fail(reason)
			}
			if present && value > 0 {
				return fail("unsupported_usage_dimension")
			}
		}
	}
	u := Usage{}
	var writes int64
	// 所有计数错误沿稳定原因返回；缺省零仅用于此版本定义为可省略的缓存计数。
	read := func(source map[string]any, key string, required bool, target *int64) string {
		value, _, reason := count(source, key, required)
		*target = value
		return reason
	}
	if platform == "newapi" {
		var prompt int64
		for _, field := range []struct {
			key      string
			required bool
			target   *int64
			source   map[string]any
		}{
			{"prompt_tokens", true, &prompt, row}, {"completion_tokens", true, &u.OutputTotal, row}, {"cache_tokens", false, &u.CacheRead, other}, {"cache_creation_tokens", false, &writes, other},
		} {
			if reason := read(field.source, field.key, field.required, field.target); reason != "" {
				return fail(reason)
			}
		}
		// 04dfcbb7 的 GPT 和 DeepSeek 旧记录允许省略语义标记。显式 null、布尔、数字或容器是损坏证据，
		// 不能让失败的类型断言把它们伪装成合法省略，再按 OpenAI 语义倒推输入并试算金额。
		rawSemantic, present := other["usage_semantic"]
		semantic, valid := rawSemantic.(string)
		if present && !valid {
			return fail("usage_semantics_unknown")
		}
		if semantic == "anthropic" {
			u.OrdinaryInput = prompt
			for _, field := range []struct {
				key    string
				target *int64
			}{{"cache_creation_tokens_5m", &u.CacheWrite5m}, {"cache_creation_tokens_1h", &u.CacheWrite1h}} {
				if reason := read(other, field.key, false, field.target); reason != "" {
					return fail(reason)
				}
			}
			if writes > 0 && other["cache_creation_tokens_5m"] == nil && other["cache_creation_tokens_1h"] == nil {
				return fail("cache_write_ttl_unknown")
			}
			if u.CacheWrite5m+u.CacheWrite1h != writes {
				return fail("cache_write_breakdown_invalid")
			}
			// 已声明Anthropic但携带另一个协议的写入桶，不能静默忽略该证据。
			for _, key := range []string{"cache_creation_tokens_30m", "cache_creation_tokens_12h"} {
				n, _, reason := count(other, key, false)
				if reason != "" {
					return fail(reason)
				}
				if n > 0 {
					return fail("usage_semantics_conflict")
				}
			}
		} else {
			profile, known := ProfileForModel(model)
			if semantic != "openai" && (semantic != "" || !known || (profile.Provider != "openai" && profile.Provider != "deepseek")) {
				return fail("usage_semantics_unknown")
			}
			write12h, has12h, reason := count(other, "cache_creation_tokens_12h", false)
			if reason != "" {
				return fail(reason)
			}
			write30m, has30m, reason := count(other, "cache_creation_tokens_30m", false)
			if reason != "" {
				return fail(reason)
			}
			if writes > 0 && !has12h && !has30m {
				return fail("cache_write_ttl_unknown")
			}
			if write12h > writes || write30m > writes || has12h && has30m && write12h+write30m != writes {
				return fail("cache_write_breakdown_invalid")
			}
			// 总创建量与任一明确TTL桶构成独立证据；缺少另一桶时以守恒求差，不把缺字段直接当零。
			u.CacheWrite12h = write12h
			if !has12h && has30m {
				u.CacheWrite12h = writes - write30m
			}
			u.CacheWrite30m = writes - u.CacheWrite12h
			if prompt < u.CacheRead || prompt-u.CacheRead < writes {
				return fail("overlapping_input_counts")
			}
			u.OrdinaryInput = prompt - u.CacheRead - writes
			for _, field := range []struct {
				key  string
				want int64
			}{{"cache_creation_tokens_30m", u.CacheWrite30m}, {"cache_creation_tokens_5m", 0}, {"cache_creation_tokens_1h", 0}} {
				n, present, reason := count(other, field.key, false)
				if reason != "" {
					return fail(reason)
				}
				if present && n != field.want {
					return fail("cache_write_breakdown_invalid")
				}
			}
		}
	} else if platform == "sub2api" {
		for _, field := range []struct {
			key      string
			required bool
			target   *int64
		}{
			{"input_tokens", true, &u.OrdinaryInput}, {"output_tokens", true, &u.OutputTotal}, {"cache_read_tokens", false, &u.CacheRead}, {"cache_creation_tokens", false, &writes},
			{"cache_creation_5m_tokens", false, &u.CacheWrite5m}, {"cache_creation_1h_tokens", false, &u.CacheWrite1h}, {"cache_creation_30m_tokens", false, &u.CacheWrite30m}, {"cache_creation_12h_tokens", false, &u.CacheWrite12h},
		} {
			if reason := read(row, field.key, field.required, field.target); reason != "" {
				return fail(reason)
			}
		}
		sum := u.CacheWrite5m + u.CacheWrite1h + u.CacheWrite30m + u.CacheWrite12h
		if writes > 0 && sum == 0 {
			return fail("cache_write_ttl_unknown")
		}
		if writes != sum {
			return fail("cache_write_breakdown_invalid")
		}
	} else {
		return fail("usage_semantics_unknown")
	}
	for _, source := range []map[string]any{row, object(row["completion_tokens_details"]), object(other["completion_tokens_details"])} {
		n, present, reason := count(source, "reasoning_tokens", false)
		if reason != "" {
			return fail(reason)
		}
		if present {
			if n > u.OutputTotal || (u.ReasoningTokens != nil && *u.ReasoningTokens != n) {
				return fail("reasoning_breakdown_invalid")
			}
			v := n
			u.ReasoningTokens = &v
		}
	}
	u.TotalInput = u.OrdinaryInput + u.CacheRead + u.CacheWrite5m + u.CacheWrite1h + u.CacheWrite30m + u.CacheWrite12h
	if u.TotalInput > maxTokenCount {
		return fail("token_count_overflow")
	}
	result.Status = "normalized"
	result.Usage = &u
	return result
}

// quantities 将已验证互斥桶转成维度映射；计价/用量差异共用，不把推理子项叠加到输出。
func quantities(u Usage) map[string]int64 {
	return map[string]int64{"ordinary_input": u.OrdinaryInput, "cache_read": u.CacheRead, "cache_write_5m": u.CacheWrite5m, "cache_write_1h": u.CacheWrite1h, "cache_write_30m": u.CacheWrite30m, "cache_write_12h": u.CacheWrite12h, "output_total": u.OutputTotal}
}
