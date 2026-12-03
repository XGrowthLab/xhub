import { expect, it } from "vitest";
import { defaultPeriodDate, isPeriodSnapshot, shiftPeriodDate, validPeriodDate } from "./period";
import type { PeriodSnapshot } from "./period";

/** 验证真实日期与跨月/闰日移动；纯日历函数不推算服务器时区、不读写外部资源。 */
it("validates calendar dates and moves periods without month overflow", () => {
  for (const value of ["", "2026-02-29", "2026-13-01", "2026-01-32", "invalid", "2026-1-1"]) {
    expect(validPeriodDate(value)).toBe(false);
    expect(shiftPeriodDate(value, "day", 1)).toBe(value);
  }
  expect(validPeriodDate("2028-02-29")).toBe(true);
  expect(shiftPeriodDate("2028-03-01", "day", -1)).toBe("2028-02-29");
  expect(shiftPeriodDate("2026-12-31", "day", 1)).toBe("2027-01-01");
  expect(shiftPeriodDate("2026-12-30", "week", 1)).toBe("2027-01-06");
  expect(shiftPeriodDate("2026-03-31", "month", -1)).toBe("2026-02-01");
  expect(shiftPeriodDate("2026-12-31", "month", 1)).toBe("2027-01-01");
});

/** 默认选择来源时区已结束的上一日，覆盖跨 UTC 日期与夏令时；非法时区保守退回 UTC，测试无持久化。 */
it("defaults to yesterday in the source timezone", () => {
  const now = new Date("2026-12-02T17:30:00Z");
  expect(defaultPeriodDate("Asia/Shanghai", now)).toBe("2026-12-02");
  expect(defaultPeriodDate("America/Los_Angeles", now)).toBe("2026-12-01");
  expect(defaultPeriodDate("America/New_York", new Date("2026-03-09T03:30:00Z"))).toBe("2026-03-07");
  expect(defaultPeriodDate("invalid-zone", now)).toBe("2026-12-01");
});

/** 验证只接受相同来源/账期/窗口的快照，缺快照不当零、未来不可同步；使用内存夹具无需清理。 */
it("rejects wrong-source, wrong-period and inconsistent snapshot contracts", () => {
  const from = "2026-12-01T00:00:00Z",
    to = "2026-12-02T00:00:00Z";
  const response: PeriodSnapshot = {
    source_id: "source",
    scope_revision: "revision",
    coverage: "collection_required",
    collected_at: null,
    run: null,
    period: { granularity: "day", date: "2026-12-01", timezone: "UTC", from, to, state: "closed" },
    collection_input: { from, to },
    can_collect: true,
    reasons: ["period_snapshot_required"],
  };
  const valid = (value: PeriodSnapshot) => isPeriodSnapshot(value, "source", "day", "2026-12-01");
  expect(valid(response)).toBe(true);
  expect(valid({ ...response, source_id: "other" })).toBe(false);
  expect(valid({ ...response, period: { ...response.period, date: "2026-12-02" } })).toBe(false);
  expect(valid({ ...response, coverage: "complete" })).toBe(false);
  expect(valid({ ...response, collection_input: { from, to: from } })).toBe(false);
  expect(valid({ ...response, period: { ...response.period, state: "future" } })).toBe(false);
  const run = { id: "run", source_id: "source", from, to, collection_complete: true } as NonNullable<
    PeriodSnapshot["run"]
  >;
  const complete = { ...response, run, coverage: "complete" as const, collected_at: to };
  expect(valid(complete)).toBe(true);
  expect(valid({ ...complete, collected_at: null })).toBe(false);
  expect(valid({ ...complete, coverage: "collection_required" })).toBe(false);
  expect(valid({ ...complete, period: { ...complete.period, state: "open" } })).toBe(false);
  expect(valid({ ...complete, coverage: "as_of", period: { ...complete.period, state: "open" } })).toBe(true);
  expect(
    valid({
      ...complete,
      period: { ...complete.period, from: "bad", to: "also-bad" },
      collection_input: { from: "bad", to: "also-bad" },
      run: { ...run, from: "bad", to: "also-bad" },
    }),
  ).toBe(false);
  expect(valid({ ...response, run: { ...run, to: from } })).toBe(false);
  expect(valid({ ...response, run: { ...run, collection_complete: false } })).toBe(false);
  expect(valid({ ...response, run: { ...run, source_id: "other" } })).toBe(false);
});
