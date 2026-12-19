import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { planDelivery, nextPlanBoundary, submissionStatusKey, usePlanTime } from "./usePlanTime";
import type { MonthlyForm } from "./types";

const start = Date.parse("2027-01-15T12:28:00Z");
const form: MonthlyForm = {
  id: "A",
  organization_id: "org",
  title: "Team A",
  description: "",
  month: "2027-01",
  timezone: "Asia/Shanghai",
  opens_at: "2027-01-15T12:28:00Z",
  closes_at: "2027-01-15T12:28:10Z",
  period_start: "2027-01-15T12:28:20Z",
  period_end: "2027-01-15T12:28:30Z",
  team_ids: [],
  options: [],
  default_option_id: "",
  linked: true,
  status: "published",
  revision: 1,
};

/** 个人答卷优先于填报窗口的通用状态，默认项仍为未填。关闭和未知来源回退为生命周期状态，只做纯函数断言。 */
it("keeps response progress separate from form and grant state", () => {
  expect(submissionStatusKey("open", "self")).toBe("monthlyForms.studio.mineDone");
  expect(submissionStatusKey("open", "supplement")).toBe("monthlyForms.studio.supplemented");
  expect(submissionStatusKey("open", "unfilled")).toBe("monthlyForms.studio.mineTodo");
  expect(submissionStatusKey("open")).toBe("monthlyForms.status.open");
  expect(submissionStatusKey("closed", "self")).toBe("monthlyForms.status.closed");
});

/** 隔离未发布、撤销和无效日期，问卷关闭后不衍生额度边界。使用固定时间，校验多个周期取先到的有效边界，无外部写入。 */
it("finds only the next relevant transition, skipping drafts, voids and bad inputs", () => {
  expect(nextPlanBoundary([], start)).toBe(Infinity);
  expect(
    nextPlanBoundary(
      [
        { ...form, voided: true },
        { ...form, status: "draft" },
      ],
      start,
    ),
  ).toBe(Infinity);
  expect(nextPlanBoundary([{ ...form, linked: false }], start + 10000)).toBe(Infinity);
  expect(nextPlanBoundary([{ ...form, closes_at: "bad" }], start)).toBe(start + 20000);
  expect(nextPlanBoundary([form, { ...form, closes_at: "2027-01-15T12:28:06Z" }], start)).toBe(start + 6000);
  expect(nextPlanBoundary([form], start + 20000)).toBe(start + 30000);
  expect(nextPlanBoundary([form], start + 30000)).toBe(Infinity);
});

/** 模拟打开页面后新发布、到达截止、后台标签页恢复和卸载。数据回执立即校正时间，恢复时不等下一轮查询。最后移除组件与模拟时钟。 */
it("uses the query timestamp immediately and tracks boundaries and foreground changes", () => {
  vi.useFakeTimers();
  vi.setSystemTime(start - 1000);
  const { result, rerender, unmount } = renderHook((stamp: number) => usePlanTime([form], stamp), {
    initialProps: start - 2000,
  });
  try {
    expect(result.current).toBe(start - 1000);
    vi.setSystemTime(start + 2000);
    rerender(start + 2000);
    expect(result.current).toBe(start + 2000);
    act(() => vi.advanceTimersByTime(8002));
    expect(result.current).toBeGreaterThanOrEqual(start + 10000);
    vi.setSystemTime(start + 21000);
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(result.current).toBe(start + 21000);
  } finally {
    unmount();
    vi.useRealTimers();
  }
});

/** 同一时间既有旧方案也有自动方案时，依据接口标记区分规则。无标记的草稿、纯问卷和作废项不能承诺发放。固定快照，无需清理。 */
it("distinguishes previously published plans from automatic ones without inferring issuance from dates", () => {
  const previous = { ...form, studio: true };
  expect(planDelivery(previous)).toBe("manualMode");
  expect(planDelivery({ ...previous, automatic: true })).toBe("autoMode");
  expect(planDelivery({ ...previous, status: "draft" })).toBeUndefined();
  expect(planDelivery({ ...previous, status: "draft", automatic: true })).toBe("autoMode");
  expect(planDelivery({ ...previous, automatic: true, linked: false })).toBeUndefined();
  expect(planDelivery({ ...previous, automatic: true, voided: true })).toBeUndefined();
  expect(planDelivery(form)).toBeUndefined();
});
