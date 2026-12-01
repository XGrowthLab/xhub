package pricing

import (
	"encoding/json"
	"math/big"
	"strconv"
	"strings"
)

// scalarText 保留JSON数字原文；旧float快照只按现有编码读取，不声称恢复已丢失的十进制精度。
func scalarText(value any) string {
	switch v := value.(type) {
	case string:
		return v
	case json.Number:
		return v.String()
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64)
	case int:
		return strconv.Itoa(v)
	}
	return ""
}

// snapshotDimension 把XHub标准Token费率映射到互斥账单维度；未知变体和模态不擅自并到普通输入。
// 短TTL只在已知模型provider及明确短缓存来源键时映射，fallback测量不能在此伪造确定性。
func snapshotDimension(row map[string]any, provider string) string {
	if row["measure"] != "token" || row["fallback"] == true {
		return ""
	}
	side, variant := scalarText(row["side"]), scalarText(row["variant"])
	switch side {
	case "input":
		if variant == "" || variant == "uncached" {
			return "ordinary_input"
		}
	case "output":
		if variant == "" {
			return "output_total"
		}
	case "cache_read":
		if variant == "" || variant == "cached" {
			return "cache_read"
		}
	case "cache_write":
		switch variant {
		case "5m", "1h", "30m", "12h":
			return "cache_write_" + variant
		}
		if variant == "" {
			source := scalarText(row["source_key"])
			if source == "c_cache" || source == "cache_creation_input_token_cost" {
				if provider == "anthropic" {
					return "cache_write_5m"
				}
				if provider == "openai" {
					return "cache_write_30m"
				}
			}
		}
	}
	return ""
}

// AttachSnapshot 对照一个已关联XHub账单的AppliedRate快照，不把重新计算结果写回财务。
// 参数为供应商分析、XHub实际模型/快照/金额和执行条件；成功输出按维度价格、计费量及守恒差额，未知快照明确保留原因。
func AttachSnapshot(a *Analysis, model string, raw json.RawMessage, amount string, ctx Context) {
	audit := &SnapshotAudit{Status: "unknown", Reasons: []string{}, RateDifferences: []RateDifference{}, UsageDifferences: []UsageDifference{}, DifferenceComponents: []Difference{}, Estimate: Estimate{Status: "unknown", Components: []Component{}, Reasons: []string{}}}
	a.Snapshot = audit
	fail := func(reason string) { audit.Status = "unknown"; audit.Reasons = []string{reason} }
	local, localOK := decimal(amount)
	if localOK {
		audit.XHubAmountUSD = money(local)
	}
	profile, known := ProfileForModel(model)
	var snapshot map[string]any
	d := json.NewDecoder(strings.NewReader(string(raw)))
	d.UseNumber()
	if d.Decode(&snapshot) != nil {
		fail("price_snapshot_missing")
		return
	}
	// 入账状态独立于官价覆盖；零元且未计价必须先显示，不能被未知型号提示盖住。
	if snapshot["pricing_status"] == "unpriced" {
		fail("price_snapshot_unpriced")
		return
	}
	if status := scalarText(snapshot["pricing_status"]); status != "" && status != "complete" && status != "priced" {
		fail("price_snapshot_incomplete")
		return
	}
	if !known {
		fail("official_model_identity_unknown")
		return
	}
	rows, ok := snapshot["applied"].([]any)
	if !ok || len(rows) == 0 {
		fail("price_snapshot_missing")
		return
	}
	counts := map[string]int64{}
	rates := map[string]*big.Rat{}
	sum := new(big.Rat)
	for _, value := range rows {
		row, ok := value.(map[string]any)
		if !ok {
			fail("price_snapshot_invalid")
			return
		}
		quantity, _, reason := count(row, "quantity", true)
		if reason != "" {
			fail(reason)
			return
		}
		if quantity == 0 {
			continue
		}
		dimension := snapshotDimension(row, profile.Provider)
		if dimension == "" {
			fail("snapshot_dimension_unknown")
			return
		}
		if _, duplicate := counts[dimension]; duplicate {
			fail("snapshot_duplicate_dimension")
			return
		}
		rate, valid := decimal(scalarText(row["usd"]))
		if !valid || rate.Sign() < 0 {
			fail("snapshot_rate_unknown")
			return
		}
		counts[dimension] = quantity
		rates[dimension] = rate
		sum.Add(sum, new(big.Rat).Mul(rate, big.NewRat(quantity, 1)))
	}
	usage := Usage{OrdinaryInput: counts["ordinary_input"], CacheRead: counts["cache_read"], CacheWrite5m: counts["cache_write_5m"], CacheWrite1h: counts["cache_write_1h"], CacheWrite30m: counts["cache_write_30m"], CacheWrite12h: counts["cache_write_12h"], OutputTotal: counts["output_total"]}
	usage.TotalInput = usage.OrdinaryInput + usage.CacheRead + usage.CacheWrite5m + usage.CacheWrite1h + usage.CacheWrite30m + usage.CacheWrite12h
	audit.BilledUsage = &usage
	audit.RecomputedUSD = money(sum)
	audit.Estimate = Evaluate(model, usage, ctx)
	audit.Status = "billed_reference_only"
	audit.Reasons = []string{"billed_quantities_not_independent_usage"}
	if localOK {
		audit.ArithmeticDifferenceUSD = money(new(big.Rat).Sub(sum, local))
	}
	refRates := map[string]string{}
	for _, component := range audit.Estimate.Components {
		refRates[component.Dimension] = component.USDPerMillion
	}
	for _, dimension := range dimensions {
		if rate, exists := rates[dimension]; exists {
			million := new(big.Rat).Mul(rate, big.NewRat(1000000, 1))
			diff := RateDifference{Dimension: dimension, BilledRate: money(million), ReferenceRate: refRates[dimension]}
			if reference, valid := decimal(diff.ReferenceRate); valid {
				diff.Difference = money(new(big.Rat).Sub(million, reference))
			}
			audit.RateDifferences = append(audit.RateDifferences, diff)
		}
	}
	if a.Normalization.Usage != nil {
		supplier := quantities(*a.Normalization.Usage)
		for _, dimension := range dimensions {
			audit.UsageDifferences = append(audit.UsageDifferences, UsageDifference{Dimension: dimension, Supplier: supplier[dimension], XHubBilled: counts[dimension], Difference: supplier[dimension] - counts[dimension]})
		}
	}
	supplierRef, supplierRefOK := decimal(a.Estimate.ReferenceUSD)
	localRef, localRefOK := decimal(audit.Estimate.ReferenceUSD)
	observed, observedOK := decimal(a.ObservedUSD)
	if supplierRefOK && localRefOK && localOK && observedOK && a.Estimate.ProfileID == audit.Estimate.ProfileID {
		audit.DifferenceComponents = []Difference{
			{Kind: "supplier_usage_minus_xhub_billed_reference", AmountUSD: money(new(big.Rat).Sub(supplierRef, localRef))},
			{Kind: "supplier_observed_minus_reference", AmountUSD: money(new(big.Rat).Sub(observed, supplierRef))},
			{Kind: "xhub_reference_minus_observed", AmountUSD: money(new(big.Rat).Sub(localRef, local))},
		}
	}
}
