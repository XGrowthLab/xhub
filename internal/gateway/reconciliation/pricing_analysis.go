package reconciliation

import (
	"time"

	"github.com/sunqirui1987/xhub/internal/gateway/reconciliation/pricing"
)

// localPricingContext 仅从XHub自身记录构造快照试算条件，不能借供应商的结算时刻、等级或日历补造本地证据。
// compare传入已关联的本地账单；优先使用计价计划实际冻结时刻，旧记录才用账单时间。损坏时刻和未持久化等级/日历保持未知，无写入副作用。
func localPricingContext(record LocalRecord) pricing.Context {
	ctx := pricing.Context{}
	if len(record.PriceSource) > 0 {
		source, valid := pricing.DecodeUsageObject(string(record.PriceSource))
		if !valid {
			return ctx
		}
		if frozen, present := source["frozen_at"]; present {
			// 出站时间可能晚于价格冻结时间并跨越峰谷；已有冻结证据损坏时不能再退回另一时钟。
			value, _ := frozen.(string)
			if stamp, err := time.Parse(time.RFC3339Nano, value); err == nil && !stamp.IsZero() {
				ctx.BillingAt = stamp.Format(time.RFC3339Nano)
			}
			return ctx
		}
	}
	if !record.Timestamp.IsZero() {
		ctx.BillingAt = record.Timestamp.Format(time.RFC3339Nano)
	}
	return ctx
}

// pricingInput 将范围已核实的供应商账单转成只读参考请求；不从用户名、模型前缀或表达式猜测契约。
// 原金额由核心对账按显式单位换算，实际执行等级只读账单字段；未提供日历/地域保留未知。
func pricingInput(src Source, row map[string]any, amount string) pricing.Input {
	model := textValue(row["model_name"])
	if model == "" {
		model = textValue(row["model"])
	}
	ctx := pricing.Context{ServiceTier: textValue(row["service_tier"])}
	if stamp, err := recordTime(row["created_at"]); err == nil {
		ctx.BillingAt = stamp.Format("2006-01-02T15:04:05Z07:00")
	}
	// 历史“default”可能只是请求意图，不转换成已执行standard；明确标准状态才参与参考限制。
	if ctx.ServiceTier == "default" {
		ctx.ServiceTier = ""
	}
	// 不采用billing_tokens或expr_b64重建真实用量；直接传原字段，由受检版本适配器校验互斥性。
	input := pricing.Input{Platform: src.Platform, UsageContract: src.UsageContract, Model: model, Record: row, Context: ctx, ObservedUSD: amount}
	if src.Platform == "sub2api" && usdCurrency(row) {
		input.BaseUSD = textValue(row["total_cost"])
	}
	return input
}
