import { describe, expect, it } from "vitest";
import { grantedModelCards, type MyModelCard, type ModelReferenceRate } from "./grantedModelCards";
import {
  currentModelRates,
  formatPriceNumber,
  formatPriceUSD,
  referenceForRate,
  referenceReasonKey,
  referenceSideSummary,
} from "./modelPriceReference";

/** 构造逐项独立倍率的授权卡片；纯内存 fixture，不读网络与存储，无需清理。 */
function fixture(): MyModelCard {
  const rows: ModelReferenceRate[] = [
    {
      measure: "token",
      side: "input",
      variant: "uncached",
      window: "all",
      current_usd: 0.00000144928,
      reference_usd: 0.00000144928,
      relative_multiplier: 1,
    },
    {
      measure: "token",
      side: "output",
      window: "all",
      current_usd: 0.00000434783,
      reference_usd: 0.000002173915,
      relative_multiplier: 2,
    },
  ];
  return {
    ...grantedModelCards(["reference-model"], [])[0],
    rates: rows.map((row) => ({ ...row, usd: row.current_usd })),
    price_reference: { status: "available", rates: rows },
  };
}

describe("display-only model reference", () => {
  // 正常单价最多六位且去尾零；极小正数不能显示免费，展开值保留来源有效数字，无收费副作用。
  it.each([
    [1.44928, "$1.44928", "$1.44928"],
    [1.2345678901234567, "$1.234568", "$1.2345678901234567"],
    [0.0724645678, "$0.072465", "$0.0724645678"],
    [0, "$0", "$0"],
    [0.0000000025, "<$0.000001", "$0.0000000025"],
    [1000, "$1,000", "$1,000"],
  ])("formats current and exact USD %s", (value, shown, exact) => {
    expect(formatPriceUSD(Number(value))).toBe(shown);
    expect(formatPriceUSD(Number(value), true)).toBe(exact);
  });

  // 非法价格必须交由组件显示未知；任何数值路径不返回 NaN、Infinity 或免费替代值。
  it.each([-1, NaN, Infinity])("rejects invalid numeric value %s", (value) => {
    expect(formatPriceNumber(value)).toBe("");
    expect(formatPriceUSD(value, true)).toBe("");
  });

  // 输入输出分别显示各自倍率，旧平面数据只转换现价，缺价不能从参考补齐。
  it("keeps separate side multipliers and explicit flat prices", () => {
    const model = fixture();
    expect(referenceSideSummary(model, "input")).toEqual({ reference: { min: 1.44928, max: 1.44928 }, multiplier: 1 });
    expect(referenceSideSummary(model, "output")?.multiplier).toBe(2);
    expect(referenceSideSummary(model, "cache_read")).toBeNull();
    const flat = { ...model, rates: undefined, input_price: 0, output_price: 2 };
    expect(currentModelRates(flat).slice(0, 2)).toEqual([
      { measure: "token", side: "input", variant: "uncached", window: "all", usd: 0 },
      { measure: "token", side: "output", variant: undefined, window: "all", usd: 0.000002 },
    ]);
    expect(currentModelRates(flat)[2].usd).toBeNaN();
  });

  // 完整档位逐项匹配且不将不同倍率汇成一个折扣；错输出边界、缺侧、重复项、过时现价均不能冒充可比。
  it("rejects stale, duplicate, missing and mismatched conditions", () => {
    const model = fixture();
    const rate = model.rates![0];
    expect(referenceForRate(model, { ...rate, window: "peak" })).toBeUndefined();
    expect(referenceForRate(model, { ...rate, variant: "1h" })).toBeUndefined();
    expect(referenceForRate(model, { ...rate, usd: 0.000002 })).toBeUndefined();
    model.price_reference!.rates!.push({ ...model.price_reference!.rates![0] });
    expect(referenceForRate(model, rate)).toBeUndefined();
    expect(referenceSideSummary(model, "input")).toBeNull();
    const tiered = fixture();
    tiered.price_tiers = [
      { input_range: [0, 10], output_range: [0, 20], rates: tiered.rates! },
      { input_range: [10, 100], output_range: [0, 20], rates: tiered.rates! },
    ];
    tiered.price_reference!.tiers = tiered.price_tiers.map((tier, index) => ({
      ...tier,
      rates: tiered.price_reference!.rates!.map((row) => ({ ...row, relative_multiplier: index + 1 })),
    }));
    expect(referenceSideSummary(tiered, "input")?.multiplier).toBeNull();
    tiered.price_reference!.tiers[1].output_range = [0, 19];
    expect(referenceSideSummary(tiered, "input")).toBeNull();
  });

  // 后端零基价或失败原因不被前端再次相除；新增未知原因统一翻译，保留合法零现价倍率。
  it("never invents a multiplier for zero or unknown references", () => {
    const model = fixture();
    const row = model.price_reference!.rates![0];
    row.reference_usd = 0;
    row.relative_multiplier = undefined;
    row.reason = "zero_reference_price";
    expect(referenceSideSummary(model, "input")).toBeNull();
    expect(referenceReasonKey("zero_reference_price")).toBe("myModels.referenceReasons.zero_reference_price");
    expect(referenceReasonKey("database secret text")).toBe("myModels.referenceReasons.unavailable");
    expect(referenceReasonKey()).toBe("myModels.referenceReasons.unavailable");
  });
});
