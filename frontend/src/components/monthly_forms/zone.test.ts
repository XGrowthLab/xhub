import { describe, expect, it } from "vitest";
import { wallInput, wallISO } from "./zone";

describe("monthly form time zone", () => {
  /** 不依赖本机时区，验证跨年、非整点偏移和编辑回填秒数，纯转换无须清理。 */
  it("round trips a local date across UTC midnight", () => {
    expect(wallISO("2027-01-01T00:00", "Asia/Shanghai")).toBe("2026-12-31T16:00:00.000Z");
    expect(wallInput("2026-12-31T16:00:15Z", "Asia/Shanghai")).toBe("2027-01-01T00:00:15");
    expect(wallISO("2027-01-01T00:00:15", "Asia/Kathmandu")).toBe("2026-12-31T18:15:15.000Z");
  });
  /** 无效日期、时区和夏令时重叠或跳过时段均不自动纠正，纯内存检查无须清理。 */
  it("rejects gaps folds and invalid input", () => {
    expect(wallISO("2026-03-08T02:30", "America/New_York")).toBeNull();
    expect(wallISO("2026-11-01T01:30", "America/New_York")).toBeNull();
    expect(wallISO("2026-02-30T00:00", "UTC")).toBeNull();
    expect(wallISO("2026-12-01T12:00", "Not/AZone")).toBeNull();
    expect(wallISO("", "UTC")).toBeNull();
    expect(wallInput("n/a", "UTC")).toBe("");
  });
});
