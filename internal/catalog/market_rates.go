package catalog

import (
	"encoding/json"
	"math"
	"math/big"
	"strconv"
)

// MarketRates 为管理员调价提取可完整执行的市场费率。
// row 是市场完整记录，返回费率与稳定原因码；接受普通单档 token 及需逐次证明纯文本用量的文本/音频价表。
// 文本/音频两价完整保留，接受价表不代表支持音频结算；软计费仍须校验请求与模态分桶，严格预算不放宽。
// 多档、未知单位/计价项、缺美元价或范围不完整都要求人工配置，禁止偷偷取第一档或当作免费。
func MarketRates(row map[string]any) ([]Rate, string) {
	raw, err := json.Marshal(row["pricing_rules_v2"])
	if err != nil {
		return nil, "unsupported_pricing"
	}
	var rules []feedPricingRule
	if json.Unmarshal(raw, &rules) != nil || len(rules) != 1 || len(rules[0].DetailsV2) == 0 {
		return nil, "unsupported_pricing"
	}
	var rawRules []map[string]any
	if json.Unmarshal(raw, &rawRules) != nil {
		return nil, "unsupported_pricing"
	}
	// 新增条件不能静默丢弃；显示顺序不参与计费，其他未知字段等待显式支持。
	for key := range rawRules[0] {
		switch key {
		case "input_range", "output_range", "input_item_type", "output_item_type", "details_v2", "item_order":
		case "details":
			legacy, ok := rawRules[0][key].(map[string]any)
			if !ok || len(legacy) != 0 {
				return nil, "unsupported_pricing"
			}
		default:
			return nil, "unsupported_pricing"
		}
	}
	details, _ := rawRules[0]["details_v2"].(map[string]any)
	for _, rawUnit := range details {
		unit, ok := rawUnit.(map[string]any)
		if !ok {
			return nil, "unsupported_pricing"
		}
		for field := range unit {
			switch field {
			case "name", "unit_name", "unit_size", "unit_price", "unit_price_usd":
			default:
				return nil, "unsupported_pricing"
			}
		}
		value, present := unit["unit_price_usd"].(float64)
		if !present || value < 0 {
			return nil, "incomplete_pricing"
		}
	}
	rule := rules[0]
	_, textInput := rule.DetailsV2["t_input"]
	_, audioInput := rule.DetailsV2["a_input"]
	_, tokenOutput := rule.DetailsV2["output"]
	textAudio := textInput || audioInput
	if textAudio {
		// 只支持这份明确的单档报价形状，不能让通用输入、缓存或其他条件价掩盖模态差异。
		if !textInput || !audioInput || !tokenOutput {
			return nil, "unsupported_pricing"
		}
		for key := range rule.DetailsV2 {
			switch key {
			case "t_input", "a_input", "output", "web_search_req":
			default:
				return nil, "unsupported_pricing"
			}
		}
	}
	if rule.InputItemType != "" || rule.OutputItemType != "" {
		return nil, "unsupported_pricing"
	}
	for i, r := range [][]float64{rule.InputRange, rule.OutputRange} {
		if len(r) == 0 {
			continue
		}
		limitRaw, _ := json.Marshal(row[[]string{"max_input_tokens", "max_output_tokens"}[i]])
		var limit float64
		_ = json.Unmarshal(limitRaw, &limit)
		if len(r) == 2 && r[0] == 0 && r[1] == -1 {
			continue
		}
		if len(r) != 2 || r[0] != 0 || r[1] <= 0 || (limit <= 0 && r[1] < 99999999) || r[1] < limit {
			return nil, "unsupported_pricing"
		}
	}
	for key, unit := range rule.DetailsV2 {
		// 上游只给聚合缓存命中量时无法区分显式缓存；仅在两种读取每token美元价严格相等时共用一个桶。
		// 检查发生在全部原文字段/美元价校验之后，不能借别名忽略新条件、缺价或不同价。
		if key == "ex_cache" {
			if !EquivalentExplicitCachePrice(details) {
				return nil, "unsupported_pricing"
			}
			continue
		}
		// 来源把搜索按次标为 time；明确映射 query，不能误记为每秒费用。
		search := key == "web_search_req" && (unit.UnitName == "time" || unit.UnitName == "query" || unit.UnitName == "request")
		spec, known := knownKeys[key]
		// 文本/音频报价作为完整表冻结；仅软结算在请求及实测证明纯文本时选择 t_input，绝不压平 a_input。
		modalInput := textAudio && (key == "t_input" || key == "a_input")
		if !known || (spec.side == "input" && spec.variant != "uncached" && !modalInput) || (spec.side == "output" && spec.variant != "" && !search) || spec.side == "batch_input" || spec.side == "batch_output" {
			return nil, "unsupported_pricing"
		}
		usd, ok := perUnit(unit)
		if (unit.UnitName != "token" && !search) || unit.UnitSize <= 0 || unit.UnitSize != math.Trunc(unit.UnitSize) || !ok || usd < 0 || math.IsNaN(usd) || math.IsInf(usd, 0) {
			return nil, "unsupported_pricing"
		}
	}
	// rule 来自本次JSON解码的副本；原始pricing_rules_v2完整保留供审计，执行快照只保留一个cache_read费率。
	delete(rule.DetailsV2, "ex_cache")
	rates := buildRates(rule.DetailsV2)
	for i := range rates {
		if rates[i].SourceKey == "web_search_req" {
			rates[i].Measure = "query"
		}
	}
	seen := map[string]bool{}
	for _, rate := range rates {
		key := rate.Side + "/" + rate.Variant + "/" + rate.Window
		if seen[key] {
			return nil, "unsupported_pricing"
		}
		seen[key] = true
		if rate.Window != "all" {
			other := "peak"
			if rate.Window == "peak" {
				other = "offpeak"
			}
			found := false
			for _, candidate := range rates {
				found = found || candidate.Side == rate.Side && candidate.Variant == rate.Variant && candidate.Window == other
			}
			if !found {
				return nil, "incomplete_pricing"
			}
		}
	}
	input, output := false, false
	for _, r := range rates {
		input = input || r.Side == "input"
		output = output || r.Side == "output"
	}
	if !input || !output {
		return nil, "incomplete_pricing"
	}
	return rates, ""
}

// EquivalentExplicitCachePrice 校验显式缓存能否与普通缓存安全共用一个执行桶。
// 参数为原始details_v2字段；目录及软硬预算解析器共用，返回两报价完整、单位有效且严格同价的结果。
// 存在任何峰谷缓存覆盖时保守拒绝：全天同价不能证明实际选中的时段价等价；本函数不修改原证据。
func EquivalentExplicitCachePrice(details map[string]any) bool {
	for _, key := range []string{"cache_peak", "cache_offpeak"} {
		if _, present := details[key]; present {
			return false
		}
	}
	values := [2][2]float64{}
	for i, key := range []string{"cache", "ex_cache"} {
		unit, ok := details[key].(map[string]any)
		if !ok || unit["unit_name"] != "token" {
			return false
		}
		for field := range unit {
			switch field {
			case "name", "unit_name", "unit_size", "unit_price", "unit_price_usd":
			default:
				return false
			}
		}
		usd, usdOK := floatField(unit["unit_price_usd"])
		size, sizeOK := floatField(unit["unit_size"])
		if !usdOK || !sizeOK {
			return false
		}
		values[i] = [2]float64{usd, size}
	}
	return SameTokenUnitPrice(values[0][0], values[0][1], values[1][0], values[1][1])
}

// SameTokenUnitPrice 判断两条Token报价是否能安全共用聚合用量桶。
// 参数为两条报价的美元价格与单位大小；目录和预算解析器在检查美元价存在且单位为token后调用。
// 返回单位大小有效且每token美元价严格相等的结果；不代替调用方的原始字段/币种/计价维度校验。
// 使用十进制有理数精确归一化，避免perUnit舍入把细小价差误认为同价；不改变报价或计费规则。
func SameTokenUnitPrice(implicitUSD, implicitSize, explicitUSD, explicitSize float64) bool {
	prices := make([]*big.Rat, 0, 2)
	for _, unit := range [][2]float64{{implicitUSD, implicitSize}, {explicitUSD, explicitSize}} {
		usd, sizeValue := unit[0], unit[1]
		if sizeValue <= 0 || sizeValue != math.Trunc(sizeValue) || math.IsNaN(sizeValue) || math.IsInf(sizeValue, 0) || usd < 0 || math.IsNaN(usd) || math.IsInf(usd, 0) {
			return false
		}
		price, ok := new(big.Rat).SetString(strconv.FormatFloat(usd, 'g', -1, 64))
		if !ok {
			return false
		}
		size, ok := new(big.Rat).SetString(strconv.FormatFloat(sizeValue, 'g', -1, 64))
		if !ok {
			return false
		}
		prices = append(prices, price.Quo(price, size))
	}
	return prices[0].Cmp(prices[1]) == 0
}
