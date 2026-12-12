package pricing

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"sort"
)

const Version = "official-reference-2026-12-01-v2"

// AnalysisVersion 将用量解释规则纳入对账批次和逐笔试算版本。修复语义校验后重新采集会生成新分析，
// 保留旧批次，同时不改变参考价卡核验时间、部署报价或管理员已预览的价格指纹。
const AnalysisVersion = Version + "-usage-v2"

var dimensions = []string{"ordinary_input", "cache_read", "cache_write_5m", "cache_write_1h", "cache_write_30m", "cache_write_12h", "output_total"}

// Profiles 返回经2026-12-01官方资料核对的独立价卡副本；没有历史时间线的快照只用于带限制的参考计算。
// 管理能力API与核对计算调用，不读取远端当前价、不修改生产目录；缺项不填零。
func Profiles() []Profile {
	claude := "https://platform.claude.com/docs/en/about-claude/pricing"
	cache := "https://platform.claude.com/docs/en/build-with-claude/prompt-caching"
	common := []string{"batch", "regional", "tools", "multimodal", "subscriptions", "tax_fx", "historical_effectivity"}
	result := []Profile{
		{ID: "haiku35_historical", Provider: "anthropic", ModelVersion: "claude-3-5-haiku-20241022", Rates: map[string]string{"ordinary_input": "0.8", "cache_read": "0.08", "cache_write_5m": "1", "cache_write_1h": "1.6", "output_total": "4"}, Reference: Reference{Historical: true, EffectiveFrom: "2024-12-03T00:00:00Z", SourceURLs: []string{"https://www.anthropic.com/news/3-5-models-and-computer-use", cache}}},
		{ID: "haiku45", MaxContextTokens: 200000, MaxOutputTokens: 64000, Provider: "anthropic", ModelVersion: "claude-haiku-4-5-20251001", Rates: map[string]string{"ordinary_input": "1", "cache_read": "0.1", "cache_write_5m": "1.25", "cache_write_1h": "2", "output_total": "5"}, Reference: Reference{SourceURLs: []string{claude, cache}}},
		{ID: "haiku55", MaxContextTokens: 1000000, MaxOutputTokens: 128000, Provider: "anthropic", ModelVersion: "claude-haiku-5-5", Rates: map[string]string{"ordinary_input": "0.1", "cache_read": "0.01", "cache_write_5m": "0.125", "cache_write_1h": "0.2", "output_total": "0.5"}, ThresholdExclusive: 100000, LongMultiplier: "5", Reference: Reference{SourceURLs: []string{claude, "https://platform.claude.com/docs/en/models/haiku-5-5/overview"}}},
		{ID: "sonnet46", MaxContextTokens: 1000000, Provider: "anthropic", ModelVersion: "claude-sonnet-4-6", Rates: map[string]string{"ordinary_input": "3", "cache_read": "0.3", "cache_write_5m": "3.75", "cache_write_1h": "6", "output_total": "15"}, Reference: Reference{SourceURLs: []string{claude}}},
		{ID: "gpt62sol", MaxContextTokens: 1050000, MaxInputTokens: 922000, MaxOutputTokens: 128000, ThresholdExclusive: 272000, LongMultiplier: "2", LongOutputMultiplier: "1.5", Provider: "openai", ModelVersion: "gpt-6.2-sol", Rates: map[string]string{"ordinary_input": "2", "cache_read": "0.1", "cache_write_30m": "2.5", "cache_write_12h": "5", "output_total": "10"}, Reference: Reference{SourceURLs: []string{"https://developers.openai.com/api/docs/models/gpt-6.2-sol", "https://developers.openai.com/api/docs/pricing", "https://developers.openai.com/api/docs/guides/prompt-caching", "https://developers.openai.com/api/docs/guides/reasoning"}}},
		{ID: "deepseek_flash", Provider: "deepseek", ModelVersion: "deepseek-flash", Rates: map[string]string{"ordinary_input": "0.15", "cache_read": "0.003", "output_total": "0.6"}, TimePolicy: "deepseek_peak_utc", RequiredContext: []string{"billing_at", "holiday_calendar"}, Reference: Reference{SourceURLs: []string{"https://api-docs.deepseek.com/quick_start/pricing/", "https://api-docs.deepseek.com/zh-cn/quick_start/pricing/"}}},
	}
	result = append(result, claudeProfiles()...)
	for i := range result {
		p := &result[i]
		p.Currency = "USD"
		p.Unit = "USD_per_million_tokens"
		p.Reference.Status = "snapshot_verified"
		p.Reference.CheckedAt = "2026-12-01"
		p.Unsupported = append([]string(nil), common...)
		p.RequiredContext = append(p.RequiredContext, "first_party", "standard", "global", "text")
		if p.ID == "haiku45" {
			p.Reference.SourceURLs = append(p.Reference.SourceURLs, "https://platform.claude.com/docs/en/models/haiku-4-5/overview")
		}
		p.Reference.Hash = hash(p)
	}
	return result
}

// ProfileForModel 只匹配完整标准模型身份，禁止用家族子串或相近别名套价；未知返回false。
func ProfileForModel(model string) (Profile, bool) {
	for _, p := range Profiles() {
		if p.ModelVersion == model {
			return p, true
		}
	}
	return Profile{}, false
}

// Capabilities 列出当前两个受检版本；上游表达式操作数不能被当成互斥用量，实际端点能力由连接器另行验证。
func Capabilities() []ContractCapability {
	return []ContractCapability{
		{ID: "newapi_04dfcbb7", Platform: "newapi", Revision: "04dfcbb7128982d78b63a2ecb15f6d20c7305f44", RequiredFields: []string{"prompt_tokens", "completion_tokens", "other"}, Limitations: []string{"claude_requires_usage_semantic", "billing_tokens_are_expression_operands", "unknown_custom_models", "historical_rows_require_matching_contract"}},
		{ID: "sub2api_f53641e5", Platform: "sub2api", Revision: "f53641e53c8da5efd959595c1eac696bdc0a3a57", RequiredFields: []string{"input_tokens", "output_tokens"}, Limitations: []string{"self_usage_input_is_disjoint", "requires_exact_model", "historical_rows_require_matching_contract"}},
	}
}

// ValidContract 校验可声明契约；空值/unknown保持未知，错误枚举不可默认为当前版本。
func ValidContract(platform, contract string) bool {
	if contract == "" || contract == "unknown" {
		return true
	}
	for _, c := range Capabilities() {
		if c.ID == contract && c.Platform == platform {
			return true
		}
	}
	return false
}

// hash 为可JSON表示的证据生成稳定摘要；map键由编码器排序，仅输出摘要不泄漏原始字段。
func hash(value any) string {
	raw, _ := json.Marshal(value)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// sortedReasons 保留唯一、有序原因，确保重复核对同样证据生成稳定输出。
func sortedReasons(reasons []string) []string {
	sort.Strings(reasons)
	out := []string{}
	for _, r := range reasons {
		if len(out) == 0 || out[len(out)-1] != r {
			out = append(out, r)
		}
	}
	return out
}
