import { expect, it } from "vitest";
import { displayTime, findingGroup, previewAmount } from "./presentation";
/** 金额预览纯字符串处理；覆盖零、巨大整数、尾数、微小负差和失败输入，不写账务，无资源清理。 */
it.each([
  [undefined, ""],
  ["", ""],
  ["0", "0"],
  ["0.000000", "0"],
  ["12.300000000", "12.3"],
  ["0.152129358439999997616", "≈ 0.152129"],
  ["-0.00000000022", "-2.2e-10"],
  ["0.000000000000000001", "1e-18"],
  ["0.000000123456789", "≈ 1.23456e-7"],
  ["900719925474099312345.1234567", "≈ 900719925474099312345.123456"],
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
