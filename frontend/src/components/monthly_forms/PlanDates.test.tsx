import { expect, it } from "vitest";
import { planWindow } from "./PlanDates";

/** 固定当前时间，验证北京时间跨年换算、最长有效期、缺项、倒序、过期及错误格式。纯时间转换，无需清理。 */
it("validates direct plan dates at the Beijing time boundaries", () => {
  const now = Date.parse("2026-12-31T15:59:59Z");
  const dates = { start: "2027-01-01T00:00", end: "2027-03-04T00:00" };
  expect(planWindow(dates, now)).toEqual({ next: "2026-12-31T16:00:00.000Z", end: "2027-03-03T16:00:00.000Z" });
  expect(planWindow(dates, now + 1000)).toBeUndefined();
  for (const end of ["", "2027-02-29T00:00", dates.start, "2026-12-30T23:00", "2027-03-04T00:00:01"])
    expect(planWindow({ ...dates, end }, now)).toBeUndefined();
});
