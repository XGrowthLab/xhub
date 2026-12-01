package pricing

import (
	"math/big"
	"sort"
	"time"
)

// ReferenceReviewMaxAge 是自动跟价允许使用人工核验快照的最长时效；它不是供应商官价的真实生效截止。
const ReferenceReviewMaxAge = 7 * 24 * time.Hour

// TariffRate 是管理价表适配器输入的完整费率语义；USDPerToken已按单位归一，仍用精确十进制字符串。
type TariffRate struct {
	Measure     string `json:"measure"`
	Side        string `json:"side"`
	Variant     string `json:"variant,omitempty"`
	SourceKey   string `json:"source_key,omitempty"`
	Window      string `json:"window"`
	USDPerToken string `json:"usd_per_token"`
	Fallback    bool   `json:"fallback,omitempty"`
}

// TariffBand 使用明确左开右闭范围；上界-1代表无该维度限制，比较只覆盖官方允许的输入/输出容量。
type TariffBand struct {
	InputRange  [2]int64     `json:"input_range"`
	OutputRange [2]int64     `json:"output_range"`
	Rates       []TariffRate `json:"rates"`
}

// TariffDifference 是一个有效输入区间内某维度的逐项价差；非零差价不自动判定哪一方配置有错。
type TariffDifference struct {
	Dimension  string   `json:"dimension"`
	InputRange [2]int64 `json:"input_range"`
	Candidate  string   `json:"candidate_usd_per_million"`
	Reference  string   `json:"reference_usd_per_million"`
	Difference string   `json:"difference_usd_per_million"`
}

// TariffComparison 返回官方标准文本快照对价结果；verified只代表该规则快照内全维度匹配，不证明实时官价或历史账单。
type TariffComparison struct {
	Status            string             `json:"status"`
	Scope             string             `json:"scope"`
	ModelVersion      string             `json:"model_version"`
	ProfileID         string             `json:"profile_id,omitempty"`
	Reference         *Reference         `json:"reference,omitempty"`
	ReviewExpiresAt   string             `json:"review_expires_at,omitempty"`
	RulesHash         string             `json:"pricing_rules_hash"`
	Reasons           []string           `json:"reasons"`
	MissingDimensions []string           `json:"missing_dimensions"`
	Differences       []TariffDifference `json:"differences"`
}

// CompareTariff 以当前内置版本价卡核对管理候选；精确型号不存在返回unknown，不用相近alias替代。
// 只读纯函数；未来版本化价卡仓库可在验证来源后调用CompareTariffWithProfile，避免把比较器与内置20个型号耦合。
func CompareTariff(model string, bands []TariffBand, now time.Time) TariffComparison {
	p, ok := ProfileForModel(model)
	if !ok {
		return TariffComparison{Status: "unknown", Scope: "standard_global_first_party_text_snapshot", ModelVersion: model, RulesHash: hash(bands), Reasons: []string{"official_model_identity_unknown"}, MissingDimensions: append([]string{}, dimensions...), Differences: []TariffDifference{}}
	}
	return CompareTariffWithProfile(p, bands, now)
}

// CompareTariffWithProfile 用已取得明确来源的版本化价卡比较全维度价表；调用方负责价卡来源真实性，不接受用户自称官方。
// 参数为不可变价卡、左开右闭分档和核验时钟；返回精确差价/缺项/过期，不写价格；时间策略未知、范围缺口、模态/TTL歧义都保持unknown。
func CompareTariffWithProfile(p Profile, bands []TariffBand, now time.Time) TariffComparison {
	result := TariffComparison{Status: "unknown", Scope: "standard_global_first_party_text_snapshot", ModelVersion: p.ModelVersion, ProfileID: p.ID, Reference: &p.Reference, RulesHash: hash(bands), Reasons: []string{}, MissingDimensions: []string{}, Differences: []TariffDifference{}}
	fail := func(reason string) TariffComparison {
		result.Status = "unknown"
		result.Reasons = append(result.Reasons, reason)
		return result
	}
	checked, err := time.Parse("2006-01-02", p.Reference.CheckedAt)
	if err != nil || p.Reference.Status != "snapshot_verified" || p.Reference.Hash == "" || len(p.Reference.SourceURLs) == 0 || checked.After(now) {
		return fail("official_reference_unverified")
	}
	expires := checked.Add(ReferenceReviewMaxAge)
	result.ReviewExpiresAt = expires.Format(time.RFC3339)
	if !now.Before(expires) {
		result.Status = "expired"
		result.Reasons = []string{"official_reference_expired"}
		return result
	}
	// 规则快照核验有效期与真实价格生效区间分开，不能把历史价格猜成当前可自动采用的价卡。
	if p.Reference.Historical {
		return fail("historical_model_reference")
	}
	for _, bound := range []struct {
		value string
		from  bool
	}{{p.Reference.EffectiveFrom, true}, {p.Reference.EffectiveTo, false}} {
		if bound.value != "" {
			date, e := time.Parse(time.RFC3339, bound.value)
			if e != nil || (bound.from && now.Before(date)) || (!bound.from && !now.Before(date)) {
				return fail("reference_not_effective")
			}
		}
	}
	if p.TimePolicy != "" {
		return fail("official_time_policy_unverified")
	}
	limit := p.MaxInputTokens
	if limit == 0 {
		limit = p.MaxContextTokens
	}
	if limit <= 0 || len(p.Rates) == 0 || len(bands) == 0 {
		return fail("official_rule_scope_unknown")
	}
	sorted := append([]TariffBand(nil), bands...)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].InputRange[0] < sorted[j].InputRange[0] })
	previous := int64(0)
	different := false
	for _, band := range sorted {
		low, high := band.InputRange[0], band.InputRange[1]
		if high == -1 || high > limit {
			high = limit
		}
		if low != previous || high <= low || low < 0 {
			return fail("official_range_incomplete")
		}
		if band.OutputRange[0] != 0 || (band.OutputRange[1] != -1 && (p.MaxOutputTokens == 0 || band.OutputRange[1] < p.MaxOutputTokens)) {
			return fail("official_output_range_unverified")
		}
		rates := map[string]*big.Rat{}
		origins := map[string]string{}
		counts := map[string]int{}
		for _, rate := range band.Rates {
			dimension := snapshotDimension(map[string]any{"measure": rate.Measure, "side": rate.Side, "variant": rate.Variant, "source_key": rate.SourceKey, "fallback": rate.Fallback}, p.Provider)
			value, ok := decimal(rate.USDPerToken)
			if dimension == "" || rate.Window != "all" || !ok || value.Sign() < 0 {
				return fail("official_rate_dimension_unknown")
			}
			value.Mul(value, big.NewRat(1000000, 1))
			if _, ok := p.Rates[dimension]; !ok {
				return fail("unsupported_price_dimension:" + dimension)
			}
			if old, duplicate := rates[dimension]; duplicate {
				// OpenAI旧c_cache与显式c_30m_cache是同一短缓存选择器的两种声明，只有价格相同才可视为等价。
				alias := counts[dimension] == 1 && p.Provider == "openai" && dimension == "cache_write_30m" && ((origins[dimension] == "c_cache" && rate.SourceKey == "c_30m_cache") || (origins[dimension] == "c_30m_cache" && rate.SourceKey == "c_cache"))
				if !alias || old.Cmp(value) != 0 {
					return fail("snapshot_duplicate_dimension")
				}
			}
			counts[dimension]++
			rates[dimension] = value
			origins[dimension] = rate.SourceKey
		}
		for dim := range p.Rates {
			if rates[dim] == nil {
				result.MissingDimensions = append(result.MissingDimensions, dim)
			}
		}
		if len(result.MissingDimensions) > 0 {
			sort.Strings(result.MissingDimensions)
			return fail("official_dimensions_missing")
		}
		cuts := []int64{low, high}
		if p.ThresholdExclusive > low && p.ThresholdExclusive < high {
			cuts = []int64{low, p.ThresholdExclusive, high}
		}
		for i := 0; i < len(cuts)-1; i++ {
			for _, dim := range dimensions {
				base, exists := p.Rates[dim]
				if !exists {
					continue
				}
				expected, ok := decimal(base)
				if !ok {
					return fail("official_reference_unverified")
				}
				if p.ThresholdExclusive > 0 && cuts[i] >= p.ThresholdExclusive {
					multiple := p.LongMultiplier
					if dim == "output_total" && p.LongOutputMultiplier != "" {
						multiple = p.LongOutputMultiplier
					}
					factor, valid := decimal(multiple)
					if !valid {
						return fail("official_reference_unverified")
					}
					expected.Mul(expected, factor)
				}
				delta := new(big.Rat).Sub(rates[dim], expected)
				different = different || delta.Sign() != 0
				result.Differences = append(result.Differences, TariffDifference{Dimension: dim, InputRange: [2]int64{cuts[i], cuts[i+1]}, Candidate: money(rates[dim]), Reference: money(expected), Difference: money(delta)})
			}
		}
		previous = high
	}
	if previous != limit {
		return fail("official_range_incomplete")
	}
	result.Status = "verified"
	if different {
		result.Status = "conflict"
		result.Reasons = []string{"official_rate_difference"}
	}
	return result
}
