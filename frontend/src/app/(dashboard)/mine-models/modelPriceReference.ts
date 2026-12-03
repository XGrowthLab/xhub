import type { ModelPriceRate, ModelPriceTier, ModelReferenceRate, MyModelCard } from "./grantedModelCards";
import type { PriceRange, PriceSide } from "./modelPriceSummary";

/** 检查展示数值是否为有限非负数；不将缺值转换为零，用于单价与倍率的防御性读取。 */
function valid(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** 统一美元单价与倍率的可读格式；默认大于等于 1 保留四位、小额六位，极小正数显示上界。
 * exact 用于展开明细保留来源有效位；仅格式化，不改接口值、排序或计费。非法数返回空串交由调用方本地化。
 */
export function formatPriceNumber(value: number, exact = false): string {
  if (!valid(value)) return "";
  if (!exact && value > 0 && value < 0.000001) return "<0.000001";
  return new Intl.NumberFormat(
    "en-US",
    exact ? { maximumSignificantDigits: 21 } : { maximumFractionDigits: value >= 1 ? 4 : 6 },
  ).format(value);
}

/** 按同一个基础单位格式化 USD；小于阈值时把比较符放到货币符前，避免视觉上像负价或免费。 */
export function formatPriceUSD(value: number, exact = false): string {
  const number = formatPriceNumber(value, exact);
  if (!number) return "";
  return number.startsWith("<") ? `<$${number.slice(1)}` : `$${number}`;
}

/** 将授权卡片的平面价格转为普通 Token 费率；完整 rates 优先，缺价保留未知行，不使用市场参考填补。 */
export function currentModelRates(model: MyModelCard): ModelPriceRate[] {
  if (model.rates?.length) return model.rates;
  return (["input", "output", "cache_read", "cache_write"] as const).map((side) => {
    const value = model[`${side}_price`];
    return {
      measure: "token",
      side,
      variant: side === "input" ? "uncached" : undefined,
      window: "all",
      usd: valid(value) ? value / 1_000_000 : NaN,
    };
  });
}

/** 按当前表格的精确档位和计价维度读取一条服务端参考；重复或现价不一致时拒绝，防止异步快照错配。 */
export function referenceForRate(
  model: MyModelCard,
  rate: ModelPriceRate,
  tier?: ModelPriceTier,
): ModelReferenceRate | undefined {
  const ref = model.price_reference;
  let rates = ref?.rates;
  if (tier) {
    const matches = ref?.tiers?.filter(
      (item) =>
        item.input_range.every((value, index) => value === tier.input_range[index]) &&
        item.output_range.every((value, index) => value === tier.output_range[index]),
    );
    rates = matches?.length === 1 ? matches[0].rates : undefined;
  }
  const matches = rates?.filter((item) => {
    const sameUnitAndSide = item.measure === rate.measure && item.side === rate.side;
    const sameConditions = (item.variant ?? "") === (rate.variant ?? "") && item.window === rate.window;
    return sameUnitAndSide && sameConditions && item.current_usd === rate.usd;
  });
  return matches?.length === 1 ? matches[0] : undefined;
}

/** 汇总一个 Token 侧的参考区间与共同倍率；逐项缺证据则不生成统一倍数，不同倍率明确交给详情展示。
 * model/side 来自卡片；返回只读展示摘要或 null，允许输入、输出、不同 TTL 各自有倍率。
 */
export function referenceSideSummary(
  model: MyModelCard,
  side: PriceSide,
): { reference: PriceRange; multiplier: number | null } | null {
  const groups = model.price_tiers?.length ? model.price_tiers : [{ rates: currentModelRates(model) }];
  const rows: ModelReferenceRate[] = [];
  for (const group of groups) {
    const rates = group.rates.filter((rate) => rate.side === side && rate.measure === "token");
    if (!rates.length) return null;
    for (const rate of rates) {
      const row = referenceForRate(model, rate, "input_range" in group ? group : undefined);
      if (!row || row.reason) return null;
      if (!valid(row.reference_usd) || !valid(row.relative_multiplier)) return null;
      rows.push(row);
    }
  }
  const prices = rows.map((row) => row.reference_usd! * 1_000_000);
  if (!prices.length || prices.some((value) => !valid(value))) return null;
  const multiplier = rows[0].relative_multiplier!;
  return {
    reference: { min: Math.min(...prices), max: Math.max(...prices) },
    multiplier: rows.every((row) => row.relative_multiplier === multiplier) ? multiplier : null,
  };
}

/** 列出所有受支持的参考失败原因；未知服务端码统一用缺少可比参考说明，避免暴露内部报错或英文混杂。 */
export function referenceReasonKey(reason?: string): string {
  const known = [
    "source_unavailable",
    "unsupported_source",
    "unmapped_model",
    "reference_unavailable",
    "unsupported_reference",
    "current_price_unavailable",
    "ambiguous_deployments",
    "incomplete_comparison",
    "zero_reference_price",
    "tier_mismatch",
    "unmatched_rate",
    "ambiguous_rate",
    "invalid_current_price",
    "invalid_multiplier",
  ];
  return "myModels.referenceReasons." + (reason && known.includes(reason) ? reason : "unavailable");
}
