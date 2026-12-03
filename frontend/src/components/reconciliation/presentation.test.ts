import { expect, it } from "vitest";
import {
  displayTime,
  findingDisplayStatus,
  findingGroup,
  isTinyDifference,
  isWithinPrecision,
  missingAmountReason,
  precisionDifferenceSummary,
  previewAmount,
} from "./presentation";
import type { Finding } from "./types";

/** 验证缺少配对与记录缺金额的边界；覆盖单边、零值、空值及未知状态，不修改冻结证据，无外部资源。 */
it.each([
  ["unmatched_supplier", "xhub_amount", undefined, "unmatchedXhubBill"],
  ["unmatched_supplier", "xhub_amount", "", "unmatchedXhubBill"],
  ["unmatched_supplier", "supplier_amount", undefined, undefined],
  ["unmatched_supplier", "difference", undefined, "notComparable"],
  ["unmatched_xhub", "supplier_amount", undefined, "unmatchedSupplierBill"],
  ["unmatched_xhub", "xhub_amount", undefined, undefined],
  ["unmatched_xhub", "difference", "", "notComparable"],
  ["unmatched_xhub", "supplier_amount", "0", undefined],
  ["unmatched_supplier", "xhub_amount", "1.2", undefined],
  ["unmatched_supplier", "difference", "0", undefined],
  ["unsupported", "supplier_amount", "", undefined],
  ["ambiguous", "difference", undefined, undefined],
  ["future-status", "xhub_amount", undefined, undefined],
] as const)("explains missing %s %s (%s)", (status, field, value, expected) => {
  const finding: Finding = { id: "f", request_id: "r", model: "m", status, reasons: [], [field]: value };
  const before = JSON.stringify(finding);
  expect(missingAmountReason(finding, field)).toBe(expected);
  expect(JSON.stringify(finding)).toBe(before);
});
/** 金额预览纯字符串处理；覆盖零、巨大整数、尾数、微小负差和失败输入，不写账务，无资源清理。 */
it.each([
  [undefined, ""],
  ["", ""],
  ["0", "0"],
  ["0.000000", "0"],
  ["12.300000000", "12.3"],
  ["0.152129358439999997616", "≈ 0.152129"],
  ["-0.00000000022", "> −0.000001"],
  ["0.000000000000000001", "< 0.000001"],
  ["0.000000123456789", "< 0.000001"],
  ["900719925474099312345.1234567", "≈ 900719925474099312345.123457"],
  ["not-an-amount", "not-an-amount"],
])("previews %s without losing the distinction from zero", (input, output) => {
  expect(previewAmount(input)).toBe(output);
});

/** 构造仅有金额尾差的冻结证据；差额参数保留原精度，覆盖用例可替换异常字段，无外部资源。 */
function precisionFinding(difference: string, patch: Partial<Finding> = {}): Finding {
  return {
    id: "p",
    request_id: "r",
    model: "m",
    status: "difference",
    reasons: [
      "amount_difference",
      "usage_semantics_unverified",
      "pricing_rule_not_verified",
      "attempt_history_incomplete",
    ],
    xhub_amount: "1",
    supplier_amount: "1.0000001",
    difference,
    ...patch,
  };
}

/** 验证六位阈值两侧与零值；精度内只改变展示分组，等于阈值及更大值仍需核查，输入证据保持不变。 */
it.each([
  ["0.000000999999", true],
  ["-0.000000999999", true],
  ["0.000001", false],
  ["-0.000001", false],
  ["0.000001000001", false],
  ["0", false],
  ["bad", false],
])("groups %s by the strict six-decimal boundary", (value, expected) => {
  const finding = precisionFinding(value);
  const before = JSON.stringify(finding);
  expect(isWithinPrecision(finding)).toBe(expected);
  expect(findingGroup(finding)).toBe(expected ? "equal" : "attention");
  expect(findingDisplayStatus(finding)).toBe(expected ? "within_precision" : "difference");
  expect(JSON.stringify(finding)).toBe(before);
});

/** 缺失、非法、未关联、范围外及非金额原因不能被容差隐藏；每个失败输入仍保留可核查状态，无清理副作用。 */
it.each<Partial<Finding>>([
  { xhub_amount: undefined },
  { supplier_amount: "" },
  { supplier_amount: "invalid" },
  { status: "unmatched_supplier" },
  { status: "unsupported" },
  { reasons: [] },
  { reasons: ["amount_difference", "model_difference"] },
  { reasons: ["amount_difference", "attempt_result_unconfirmed"] },
  { reasons: ["amount_difference", "out_of_scope"] },
  { reasons: ["amount_difference", "future_reason"] },
])("keeps non-monetary problems visible: %o", (patch) => {
  const finding = precisionFinding("0.0000001", patch);
  expect(isWithinPrecision(finding)).toBe(false);
  expect(findingGroup(finding)).toBe(patch.reasons?.includes("out_of_scope") ? "outside" : "attention");
});

/** 精确累加不同小数长度和正负尾差；验证抵消、累计超过阈值、空/异常排除，避免浮点合计或筛选丢账。 */
it("summarizes eligible residuals exactly without losing offsetting amounts", () => {
  expect(precisionDifferenceSummary([])).toEqual({ count: 0, net: "0", absolute: "0" });
  const findings = [
    precisionFinding("0.0000009"),
    precisionFinding("-0.00000010000000000001"),
    precisionFinding("0.0000002"),
    precisionFinding("0.000001"),
    precisionFinding("0.0000007", { reasons: ["out_of_scope"] }),
  ];
  expect(precisionDifferenceSummary(findings)).toEqual({
    count: 3,
    net: "0.00000099999999999999",
    absolute: "0.00000120000000000001",
  });
  expect(precisionDifferenceSummary([precisionFinding("0.0000008"), precisionFinding("-0.00000080000")])).toEqual({
    count: 2,
    net: "0",
    absolute: "0.0000016",
  });
  expect(precisionDifferenceSummary(Array.from({ length: 20 }, () => precisionFinding("0.0000005")))).toEqual({
    count: 20,
    net: "0.00001",
    absolute: "0.00001",
  });
  expect(precisionDifferenceSummary([precisionFinding("-0.0000008"), precisionFinding("0.0000001")])).toEqual({
    count: 2,
    net: "-0.0000007",
    absolute: "0.0000009",
  });
});
/** 日期使用来源时区；无效日期/时区安全回退，不把UTC日期误标为本地窗口。 */
it("formats source dates with explicit timezone and safe fallback", () => {
  expect(displayTime("2026-12-02T16:00:00Z", "en", "Asia/Shanghai")).toContain("12/03/2026");
  expect(displayTime("invalid", "en")).toBe("invalid");
  expect(displayTime("", "en")).toBe("—");
  expect(displayTime("2026-12-02T00:00:00Z", "en", "bad-zone")).toBe("2026-12-02T00:00:00Z");
});
/** 范围外优先独立分组，未知状态待核查；这里只分组展示，不能标为官方计费一致。 */
it("separates out-of-scope evidence from equal and unknown outcomes", () => {
  const base = { id: "a", status: "amounts_equal", model: "m", request_id: "r", reasons: [] };
  expect(findingGroup(base)).toBe("equal");
  expect(findingGroup({ ...base, reasons: ["out_of_scope"] })).toBe("outside");
  expect(findingGroup({ ...base, status: "future-status" })).toBe("attention");
});

/** 汇总和明细统一六位并去尾零；覆盖进位、整数尾零、负值、负零、微小值与精确边界，不写外部状态。 */
it("rounds summary and row previews without floating point arithmetic", () => {
  expect(previewAmount("0.132946023219999999974")).toBe("≈ 0.132946");
  expect(previewAmount("9.9999999")).toBe("≈ 10");
  expect(previewAmount("100000.000000")).toBe("100000");
  expect(previewAmount("-1.2345675")).toBe("≈ -1.234568");
  expect(previewAmount("-0.000000")).toBe("0");
  expect(previewAmount("0.000001")).toBe("0.000001");
  expect(previewAmount("0.00001")).toBe("0.00001");
});
/** 展示阈值不等于记账容差；零/阈值/缺失/异常不能误归微小差额，原始状态由后端决定。 */
it.each([
  ["0.00000000001", true],
  ["-0.00000000022", true],
  ["0.000000999999", true],
  ["0.000001", false],
  ["-0.000001", false],
  ["0.000000000", false],
  [undefined, false],
  ["invalid", false],
])("classifies tiny display magnitude %s without changing comparison status", (value, expected) => {
  expect(isTinyDifference(value)).toBe(expected);
});
