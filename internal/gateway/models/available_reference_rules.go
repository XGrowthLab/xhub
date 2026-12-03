package models

import (
	"math"
	"strconv"

	"github.com/sunqirui1987/xhub/internal/catalog"
)

// referencePriceGroup 保存只读比较使用的完整档位及来源项；不导出原始规则或供应商配置。
type referencePriceGroup struct {
	tiered      bool
	inputRange  [2]int
	outputRange [2]int
	rates       map[string][]catalog.Rate
	originals   map[string]*availableOriginalQuote
}

// referenceExtraSpec 仅列出已确定语义的展示项；不能利用键名子串猜测新计费条件。
// 这些报价可比较，不代表数据面支持相应批量或音频计费，执行器和自动调价校验保持原样。
var referenceExtraSpec = map[string][2]string{
	"bi_input": {"batch_input", ""}, "bi_output": {"batch_output", ""},
	"a_input": {"input", "a"}, "a_output": {"output", "a"},
	"ex_cache":    {"cache_read", "ex"},
	"c_30m_cache": {"cache_write", "30m"}, "c_12h_cache": {"cache_write", "12h"},
}

// referencePriceGroups 从同一 Modelink 原始报价提取严格条件和美元价；返回完整分组或稳定失败原因。
// 普通项复用目录验证器，已知独立 batch/audio/TTL 项在副本内单独验证；未知条件不放宽，不修改计费规则。
func referencePriceGroups(row map[string]any) ([]referencePriceGroup, string) {
	copy, ok := referenceJSONClone(row)
	if !ok || copy["source"] != catalog.MarketURL {
		return nil, "unsupported_reference"
	}
	rules, ok := copy["pricing_rules_v2"].([]any)
	if !ok || len(rules) == 0 || len(rules) > 64 {
		return nil, "unsupported_reference"
	}
	extras := make([][]catalog.Rate, len(rules))
	originals := make([]map[string]*availableOriginalQuote, len(rules))
	for i, raw := range rules {
		rule, ok := raw.(map[string]any)
		if !ok {
			return nil, "unsupported_reference"
		}
		details, ok := rule["details_v2"].(map[string]any)
		if !ok {
			return nil, "unsupported_reference"
		}
		originals[i] = map[string]*availableOriginalQuote{}
		for key, value := range details {
			unit, ok := value.(map[string]any)
			if !ok {
				return nil, "unsupported_reference"
			}
			originals[i][key] = originalReferenceQuote(unit)
			if spec, extra := referenceExtraSpec[key]; extra {
				rate, valid := extraReferenceRate(key, unit, spec)
				if !valid {
					return nil, "unsupported_reference"
				}
				extras[i] = append(extras[i], rate)
				delete(details, key)
			}
		}
	}
	if len(rules) == 1 {
		rates, reason := catalog.MarketRates(copy)
		if reason != "" {
			return nil, "unsupported_reference"
		}
		return []referencePriceGroup{newReferenceGroup(append(rates, extras[0]...), originals[0])}, ""
	}
	tiers, reason := catalog.MarketTiers(copy)
	if reason != "" {
		return nil, "unsupported_reference"
	}
	groups := make([]referencePriceGroup, 0, len(tiers))
	for _, tier := range tiers {
		// MarketTiers 已验证连续、无重叠区间，按原始下界定位同一档附加项，不能依赖来源数组顺序。
		for i, raw := range rules {
			rule := raw.(map[string]any)
			bounds := rule["input_range"].([]any)
			if bounds[0].(float64) == float64(tier.InputRange[0]) {
				group := newReferenceGroup(append(tier.Rates, extras[i]...), originals[i])
				group.tiered, group.inputRange, group.outputRange = true, tier.InputRange, tier.OutputRange
				groups = append(groups, group)
				break
			}
		}
	}
	return groups, ""
}

// extraReferenceRate 验证一个已识别独立 Token 项；参数是原始单位及显式语义，返回每 Token 美元价和有效状态。
// 未知字段、单位、非整数分母或溢出/下溢全部拒绝；仅展示使用，不扩大可执行计价能力。
func extraReferenceRate(key string, unit map[string]any, spec [2]string) (catalog.Rate, bool) {
	for field := range unit {
		switch field {
		case "name", "unit_name", "unit_size", "unit_price", "unit_price_usd":
		default:
			return catalog.Rate{}, false
		}
	}
	usd, usdOK := unit["unit_price_usd"].(float64)
	size, sizeOK := unit["unit_size"].(float64)
	if !usdOK || !sizeOK || !validReferenceNumber(usd) || !validReferenceNumber(size) || size <= 0 || size != math.Trunc(size) || unit["unit_name"] != "token" {
		return catalog.Rate{}, false
	}
	price, _ := strconv.ParseFloat(strconv.FormatFloat(usd/size, 'g', 12, 64), 64)
	if !validReferenceNumber(price) || usd > 0 && price == 0 {
		return catalog.Rate{}, false
	}
	return catalog.Rate{Measure: "token", Side: spec[0], Variant: spec[1], Window: "all", SourceKey: key, UnitSize: size, USD: price}, true
}

// originalReferenceQuote 提取同一合法来源项的人民币报价；缺失或非法原币不影响美元参考，也不会反推汇率。
// 参数为单项原始单位，返回可公开的四个字段；由规则解析调用，无副作用。
func originalReferenceQuote(unit map[string]any) *availableOriginalQuote {
	amount, amountOK := unit["unit_price"].(float64)
	size, sizeOK := unit["unit_size"].(float64)
	name, _ := unit["unit_name"].(string)
	if !amountOK || !sizeOK || !validReferenceNumber(amount) || !validReferenceNumber(size) || size <= 0 || name == "" {
		return nil
	}
	return &availableOriginalQuote{Currency: "CNY", Amount: amount, UnitSize: size, UnitName: name}
}

// newReferenceGroup 建立严格维度索引；保留重复项以便后续明确拒绝，不让 map 覆盖隐藏冲突。
func newReferenceGroup(rates []catalog.Rate, originals map[string]*availableOriginalQuote) referencePriceGroup {
	group := referencePriceGroup{rates: map[string][]catalog.Rate{}, originals: originals}
	for _, rate := range rates {
		rate = displayDeploymentRate(rate)
		key := referenceRateKey(availableRate{Measure: rate.Measure, Side: rate.Side, Variant: rate.Variant, Window: rate.Window})
		group.rates[key] = append(group.rates[key], rate)
	}
	return group
}
