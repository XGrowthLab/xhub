package models

import (
	"encoding/json"
	"math"
	"reflect"
	"time"

	"github.com/sunqirui1987/xhub/internal/catalog"
	"github.com/sunqirui1987/xhub/internal/config"
)

// availableOriginalQuote 公开同一 Modelink 报价项的原币金额；按来源单位保留，不推算汇率。
type availableOriginalQuote struct {
	Currency string  `json:"currency"`
	Amount   float64 `json:"amount"`
	UnitSize float64 `json:"unit_size"`
	UnitName string  `json:"unit_name"`
}

// availableReferenceRate 是一条现价与当前参考价的只读比较；nil 表示无法匹配或无法相除，绝不默认一倍。
type availableReferenceRate struct {
	Measure            string                  `json:"measure"`
	Side               string                  `json:"side"`
	Variant            string                  `json:"variant,omitempty"`
	Window             string                  `json:"window"`
	CurrentUSD         float64                 `json:"current_usd"`
	ReferenceUSD       *float64                `json:"reference_usd,omitempty"`
	RelativeMultiplier *float64                `json:"relative_multiplier,omitempty"`
	OriginalQuote      *availableOriginalQuote `json:"original_quote,omitempty"`
	Reason             string                  `json:"reason,omitempty"`
}

// availableReferenceTier 绑定精确的输入和输出档位，避免把首档或相邻档参考价套到整段上下文。
type availableReferenceTier struct {
	InputRange  [2]int                   `json:"input_range"`
	OutputRange [2]int                   `json:"output_range"`
	Rates       []availableReferenceRate `json:"rates"`
}

// availablePriceReference 只公开当前市场资料及相对参考倍率，不是上游配置倍率或历史账单的官价证明。
type availablePriceReference struct {
	Status      string                   `json:"status"`
	Reason      string                   `json:"reason,omitempty"`
	ModelID     string                   `json:"model_id,omitempty"`
	Source      string                   `json:"source,omitempty"`
	GeneratedAt string                   `json:"generated_at,omitempty"`
	Rates       []availableReferenceRate `json:"rates,omitempty"`
	Tiers       []availableReferenceTier `json:"tiers,omitempty"`
}

// addAvailableReference 为已授权卡片附加当前目录参考；entry/card 为部署及现价，doc/err 为一次只读市场快照。
// 仅 Available 调用，不替换现价、不写配置；型号必须显式精确绑定，任何来源错误都保留可用模型并明确降级。
func addAvailableReference(entry config.ModelEntry, card map[string]any, doc catalog.PriceDocument, readErr error) {
	ref := availablePriceReference{Status: "unavailable", ModelID: str(entry.ModelInfo["base_model"])}
	card["price_reference"] = &ref
	if readErr != nil {
		ref.Reason = "source_unavailable"
		return
	}
	if doc.Source != catalog.MarketURL {
		ref.Reason = "unsupported_source"
		return
	}
	ref.Source = catalog.MarketURL
	if _, err := time.Parse(time.RFC3339, doc.GeneratedAt); err == nil {
		ref.GeneratedAt = doc.GeneratedAt
	}
	row, found := doc.Models[ref.ModelID]
	if ref.ModelID == "" || !found {
		ref.Reason = "unmapped_model"
		return
	}
	if row["feed_unavailable"] == true || row["private"] == true {
		ref.Reason = "reference_unavailable"
		return
	}
	if retired, err := time.Parse(time.RFC3339, str(row["retirement_at"])); err == nil && !retired.After(time.Now()) {
		ref.Reason = "reference_unavailable"
		return
	}
	groups, reason := referencePriceGroups(row)
	if reason != "" {
		ref.Reason = reason
		return
	}
	if tiers, ok := card["price_tiers"].([]availablePriceTier); ok && len(tiers) > 0 {
		for _, tier := range tiers {
			var match *referencePriceGroup
			for i := range groups {
				if groups[i].tiered && tier.InputRange == groups[i].inputRange && tier.OutputRange == groups[i].outputRange {
					match = &groups[i]
				}
			}
			ref.Tiers = append(ref.Tiers, availableReferenceTier{InputRange: tier.InputRange, OutputRange: tier.OutputRange, Rates: compareReferenceRates(tier.Rates, match)})
		}
	} else {
		var match *referencePriceGroup
		if len(groups) == 1 && !groups[0].tiered {
			match = &groups[0]
		}
		ref.Rates = compareReferenceRates(cardCurrentRates(card), match)
	}
	setReferenceStatus(&ref)
}

// cardCurrentRates 读取已经公开的现价；完整费率优先，旧平面值只按已声明的普通 Token 侧换算。
// 参数为 availableCard 结果，返回副本；缺值不补参考价，分档配置无效时也不会偷偷回退。
func cardCurrentRates(card map[string]any) []availableRate {
	if rates, ok := card["rates"].([]availableRate); ok {
		return rates
	}
	var rates []availableRate
	for _, side := range []string{"input", "output", "cache_read", "cache_write"} {
		price, ok := numberField(card[side+"_price"])
		if !ok || !validReferenceNumber(price) {
			continue
		}
		variant := ""
		if side == "input" {
			variant = "uncached"
		}
		rates = append(rates, availableRate{Measure: "token", Side: side, Variant: variant, Window: "all", USD: price / 1e6})
	}
	return rates
}

// referenceRateKey 为严格比较生成维度键；不折叠缓存期限、批量、模态、时段或单位。
func referenceRateKey(rate availableRate) string {
	return rate.Measure + "\x00" + rate.Side + "\x00" + rate.Variant + "\x00" + rate.Window
}

// validReferenceNumber 校验单价与倍率的有限非负范围；零价合法但不能作为除数，无副作用。
func validReferenceNumber(value float64) bool {
	return value >= 0 && !math.IsNaN(value) && !math.IsInf(value, 0)
}

// compareReferenceRates 按维度逐项比较现价与精确档位参考；group=nil 表示档位不匹配。
// 缺项、重复项和零基价只影响相应项，不编造统一倍率；返回值只供展示，不参与收费。
func compareReferenceRates(current []availableRate, group *referencePriceGroup) []availableReferenceRate {
	counts := map[string]int{}
	for _, rate := range current {
		counts[referenceRateKey(rate)]++
	}
	result := make([]availableReferenceRate, 0, len(current))
	for _, rate := range current {
		item := availableReferenceRate{Measure: rate.Measure, Side: rate.Side, Variant: rate.Variant, Window: rate.Window, CurrentUSD: rate.USD}
		key := referenceRateKey(rate)
		switch {
		case !validReferenceNumber(rate.USD):
			item.Reason = "invalid_current_price"
		case counts[key] != 1:
			item.Reason = "ambiguous_rate"
		case group == nil:
			item.Reason = "tier_mismatch"
		default:
			matchReferenceRate(&item, key, group)
		}
		result = append(result, item)
	}
	return result
}

// matchReferenceRate 将唯一且完整的来源项附到现价；只计算当前 USD 价之比，原币值不参与除法。
func matchReferenceRate(item *availableReferenceRate, key string, group *referencePriceGroup) {
	matches := group.rates[key]
	if len(matches) != 1 {
		item.Reason = "unmatched_rate"
		if len(matches) > 1 {
			item.Reason = "ambiguous_rate"
		}
		return
	}
	rate := matches[0]
	item.ReferenceUSD = &rate.USD
	item.OriginalQuote = group.originals[rate.SourceKey]
	if rate.USD == 0 {
		item.Reason = "zero_reference_price"
		return
	}
	multiplier := item.CurrentUSD / rate.USD
	if !validReferenceNumber(multiplier) || item.CurrentUSD > 0 && multiplier == 0 {
		item.Reason = "invalid_multiplier"
		return
	}
	item.RelativeMultiplier = &multiplier
}

// setReferenceStatus 汇总逐项可比较状态；全部缺价仍保留现价，部分匹配不会宣称完整价格体系一致。
func setReferenceStatus(ref *availablePriceReference) {
	all := append([]availableReferenceRate(nil), ref.Rates...)
	for _, tier := range ref.Tiers {
		all = append(all, tier.Rates...)
	}
	matched := 0
	for _, rate := range all {
		if rate.RelativeMultiplier != nil {
			matched++
		}
	}
	switch {
	case len(all) == 0:
		ref.Reason = "current_price_unavailable"
	case matched == len(all):
		ref.Status = "available"
	case matched > 0:
		ref.Status, ref.Reason = "partial", "incomplete_comparison"
	default:
		ref.Reason = "incomplete_comparison"
	}
}

// mergeAvailableReference 在同名路由合并时拒绝单一部署代表全部价格；参数为独立卡片，无配置写入。
// 只有现价、档位、精确绑定与参考全部一致才保留倍率，避免第一条部署的偶然排序制造统一报价。
func mergeAvailableReference(first, next map[string]any) {
	for _, field := range []string{"input_price", "output_price", "cache_read_price", "cache_write_price", "rates", "price_tiers", "price_reference"} {
		if !reflect.DeepEqual(first[field], next[field]) {
			first["price_reference"] = &availablePriceReference{Status: "unavailable", Reason: "ambiguous_deployments"}
			return
		}
	}
}

// referenceJSONClone 对原始报价做隔离 JSON 副本；展示校验移除已识别附加项时不改变共享目录。
func referenceJSONClone(row map[string]any) (map[string]any, bool) {
	raw, err := json.Marshal(row)
	var copy map[string]any
	if err != nil || json.Unmarshal(raw, &copy) != nil {
		return nil, false
	}
	return copy, true
}
