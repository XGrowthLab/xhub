import { expect, it } from "vitest";
import { displayTime, findingGroup, isTinyDifference, previewAmount } from "./presentation";
/** 金额预览纯字符串处理；覆盖零、巨大整数、尾数、微小负差和失败输入，不写账务，无资源清理。 */
it.each([
  [undefined, ""],
  ["", ""],
  ["0", "0.000000"],
  ["0.000000", "0.000000"],
  ["12.300000000", "12.300000"],
  ["0.152129358439999997616", "≈ 0.152129"],
  ["-0.00000000022", "> −0.000001"],
  ["0.000000000000000001", "< 0.000001"],
  ["0.000000123456789", "< 0.000001"],
  ["900719925474099312345.1234567", "≈ 900719925474099312345.123457"],
  ["not-an-amount", "not-an-amount"],
])("previews %s without losing the distinction from zero", (input, output) => {
  expect(previewAmount(input)).toBe(output);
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

/** 汇总四位、明细六位采用十进制四舍五入；覆盖进位、负值、负零、微小值与精确边界，不写外部状态。 */
it("rounds summary and row previews without floating point arithmetic", () => {
  expect(previewAmount("0.132946023219999999974", 4)).toBe("≈ 0.1329");
  expect(previewAmount("9.9999999", 6)).toBe("≈ 10.000000");
  expect(previewAmount("-1.23455", 4)).toBe("≈ -1.2346");
  expect(previewAmount("-0.000000", 4)).toBe("0.0000");
  expect(previewAmount("0.000001", 6)).toBe("0.000001");
  expect(previewAmount("0.00001", 4)).toBe("< 0.0001");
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
