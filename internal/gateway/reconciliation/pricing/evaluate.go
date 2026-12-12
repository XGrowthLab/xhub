package pricing

import (
	"math/big"
	"regexp"
	"strings"
	"time"
)

var decimalSyntax = regexp.MustCompile(`^-?[0-9]{1,24}(\.[0-9]{1,24})?([eE][+-]?[0-9]{1,2})?$`)

// decimal 解析有界美元字符串，接受JSON科学计数法但限制指数长度，拒绝NaN和任意分数；计算使用有理数避免浮点金额尾差。
func decimal(s string) (*big.Rat, bool) {
	if !decimalSyntax.MatchString(s) {
		return nil, false
	}
	return new(big.Rat).SetString(s)
}

// money 将只由十进制输入运算得到的有限小数完整输出；不为对账设置隐式容差或舍入。
func money(v *big.Rat) string {
	denominator := new(big.Int).Set(v.Denom())
	scale := 0
	for _, factor := range []int64{2, 5} {
		count := 0
		for {
			quotient, remainder := new(big.Int), new(big.Int)
			quotient.QuoRem(denominator, big.NewInt(factor), remainder)
			if remainder.Sign() != 0 {
				break
			}
			denominator = quotient
			count++
		}
		scale = max(scale, count)
	}
	if denominator.Cmp(big.NewInt(1)) != 0 {
		return v.RatString()
	}
	result := v.FloatString(scale)
	if scale > 0 {
		result = strings.TrimRight(strings.TrimRight(result, "0"), ".")
	}
	if result == "-0" {
		return "0"
	}
	return result
}

// Evaluate 按完整模型身份、互斥桶和已知执行条件试算指定官方快照；不查询或覆盖生产价表。
// 未知有效期只给reference_only，真实unsupported条件/缺日历不能给金额；reasoning始终包含在输出内。
func Evaluate(model string, u Usage, ctx Context) Estimate {
	result := Estimate{Status: "unknown", Components: []Component{}, Reasons: []string{}}
	p, found := ProfileForModel(model)
	if !found {
		result.Reasons = []string{"official_model_identity_unknown"}
		return result
	}
	result.ProfileID = p.ID
	result.Reference = &p.Reference
	fail := func(reason string) Estimate {
		result.Status = "unknown"
		result.ReferenceUSD = ""
		result.Components = []Component{}
		result.Reasons = []string{reason}
		return result
	}
	fields := quantities(u)
	var total int64
	for key, n := range fields {
		if n < 0 || n > maxTokenCount {
			return fail("negative_or_noninteger_tokens")
		}
		if key != "output_total" {
			total += n
		}
	}
	if total != u.TotalInput || total > maxTokenCount {
		return fail("inconsistent_total_input")
	}
	if (p.MaxInputTokens > 0 && u.TotalInput > p.MaxInputTokens) || (p.MaxContextTokens > 0 && u.TotalInput+u.OutputTotal > p.MaxContextTokens) || (p.MaxOutputTokens > 0 && u.OutputTotal > p.MaxOutputTokens) {
		return fail("model_capacity_exceeded")
	}
	if u.ReasoningTokens != nil && (*u.ReasoningTokens < 0 || *u.ReasoningTokens > u.OutputTotal) {
		return fail("reasoning_breakdown_invalid")
	}
	if ctx.ServiceTier != "" && ctx.ServiceTier != "standard" {
		return fail("unsupported_service_tier")
	}
	if ctx.Region != "" && ctx.Region != "global" {
		return fail("unsupported_region")
	}
	if ctx.Channel != "" && ctx.Channel != "first_party" {
		return fail("unsupported_billing_platform")
	}
	longContext := p.ThresholdExclusive > 0 && u.TotalInput > p.ThresholdExclusive
	if p.Provider == "openai" && ctx.ContextBand != "" {
		expected := "short"
		if longContext {
			expected = "long"
		}
		if ctx.ContextBand != expected {
			return fail("context_band_conflict")
		}
	}
	multiplier, outputMultiplier := big.NewRat(1, 1), big.NewRat(1, 1)
	if longContext {
		multiplier, _ = decimal(p.LongMultiplier)
		outputMultiplier = new(big.Rat).Set(multiplier)
		if p.LongOutputMultiplier != "" {
			outputMultiplier, _ = decimal(p.LongOutputMultiplier)
		}
	}
	if p.TimePolicy != "" {
		peak, reason := deepSeekPeak(ctx)
		if reason != "" {
			return fail(reason)
		}
		if peak {
			multiplier.Mul(multiplier, big.NewRat(2, 1))
			outputMultiplier.Mul(outputMultiplier, big.NewRat(2, 1))
		}
	}
	sum := new(big.Rat)
	for _, key := range dimensions {
		n := fields[key]
		if n == 0 {
			continue
		}
		rate, ok := decimal(p.Rates[key])
		if !ok || rate.Sign() < 0 {
			return fail("unsupported_price_dimension:" + key)
		}
		if key == "output_total" {
			rate.Mul(rate, outputMultiplier)
		} else {
			rate.Mul(rate, multiplier)
		}
		amount := new(big.Rat).Mul(rate, big.NewRat(n, 1000000))
		sum.Add(sum, amount)
		result.Components = append(result.Components, Component{Dimension: key, Quantity: n, USDPerMillion: money(rate), AmountUSD: money(amount)})
	}
	result.Status = "reference_only"
	result.ReferenceUSD = money(sum)
	// 抓取到当前价格不等于证明历史有效期。所有内置快照都只给参考分项，不能升级整笔匹配结论。
	result.Reasons = append(result.Reasons, "historical_effectivity_unverified")
	if ctx.Channel == "" || ctx.Region == "" || ctx.ServiceTier == "" {
		result.Reasons = append(result.Reasons, "execution_context_unverified")
	}
	if p.Reference.Historical {
		result.Reasons = append(result.Reasons, "historical_model_reference")
	}
	if ctx.BillingAt != "" && p.Reference.EffectiveFrom != "" {
		at, err := time.Parse(time.RFC3339, ctx.BillingAt)
		since, _ := time.Parse(time.RFC3339, p.Reference.EffectiveFrom)
		if err != nil {
			return fail("billing_time_unknown")
		}
		if at.Before(since) {
			return fail("reference_not_effective")
		}
	}
	result.Reasons = sortedReasons(result.Reasons)
	return result
}

// deepSeekPeak 按官方北京时间工作日9-12/14-18判峰；只有可能处于工作日峰时才需要假日依据。
// 参数是实际账单时刻及显式日历记录；未知时区/日历不猜测，非峰时不要求无关日历信息。
func deepSeekPeak(ctx Context) (bool, string) {
	stamp, err := time.Parse(time.RFC3339, ctx.BillingAt)
	if err != nil {
		return false, "billing_time_unknown"
	}
	beijing := stamp.In(time.FixedZone("Asia/Shanghai", 8*3600))
	day, hour := beijing.Weekday(), beijing.Hour()
	if day == time.Saturday || day == time.Sunday || !((hour >= 9 && hour < 12) || (hour >= 14 && hour < 18)) {
		return false, ""
	}
	if ctx.Holiday == nil || strings.TrimSpace(ctx.CalendarEvidence) == "" {
		return false, "holiday_calendar_unknown"
	}
	return !*ctx.Holiday, ""
}

// Analyze 供单次试算与账单导入调用，把 input 的归一化、参考试算与已声明金额合为带规则版本的证据。
// 不解析执行任意 expr_b64，语义不明时不产生参考金额或差额，不修改已记账费用。
// 金额不明/维度不足时保留unknown，已知的基础价与实扣差额单列，剩余残差不擅称舍入或倍率错误。
func Analyze(input Input) Analysis {
	a := Analysis{Version: AnalysisVersion, Differences: []Difference{}}
	a.Normalization = Normalize(input.Platform, input.UsageContract, input.Model, input.Record)
	a.Estimate = Estimate{Status: "unknown", Components: []Component{}, Reasons: append([]string(nil), a.Normalization.Reasons...)}
	if a.Normalization.Usage != nil {
		a.Estimate = Evaluate(input.Model, *a.Normalization.Usage, input.Context)
	}
	observed, valid := decimal(input.ObservedUSD)
	if valid {
		a.ObservedUSD = money(observed)
	}
	base, baseValid := decimal(input.BaseUSD)
	if baseValid {
		a.BaseUSD = money(base)
	}
	reference, priced := decimal(a.Estimate.ReferenceUSD)
	if valid && priced {
		delta := new(big.Rat).Sub(observed, reference)
		a.DifferenceUSD = money(delta)
		if baseValid {
			commercial := new(big.Rat).Sub(observed, base)
			unexplained := new(big.Rat).Sub(base, reference)
			a.Differences = []Difference{{Kind: "supplier_actual_minus_base", AmountUSD: money(commercial)}, {Kind: "supplier_base_minus_reference", AmountUSD: money(unexplained)}}
		} else {
			a.Differences = []Difference{{Kind: "unexplained_observed_minus_reference", AmountUSD: money(delta)}}
		}
	}
	return a
}
