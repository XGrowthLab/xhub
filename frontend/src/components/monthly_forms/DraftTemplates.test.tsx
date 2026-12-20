import { draftDatesChanged } from "./TeamPlans";
import type { MonthlyForm } from "./types";
import { it, expect } from "vitest";
import { audienceCopy, draftApprovals, planApprovalKinds } from "./DraftTemplates";
import type { Template, Workspace } from "./studio";
import { manualPeriodInput, manualWindow } from "../budget_cycles/ManualCycle";
import type { BudgetCycleView } from "../budget_cycles/types";

/** 用内存模板验证指定人员的复制隔离和动态全队语义，非法模板不能清空名单，无外部状态。 */
it("copies only audience specs without sharing mutable members", () => {
  const original = { kind: "audience", spec: { team_ids: ["ops"], user_ids: ["x"] } } as Template;
  const copy = audienceCopy(original);
  expect(copy).toEqual(original.spec);
  copy!.user_ids.push("y");
  expect(original.spec.user_ids).toEqual(["x"]);
  expect(audienceCopy({ kind: "audience", spec: { team_ids: ["ops"] } } as Template)).toEqual({
    team_ids: ["ops"],
    user_ids: [],
  });
  expect(audienceCopy({ ...original, kind: "plan" })).toBeNull();
  expect(audienceCopy()).toBeNull();
});

/** 以两种建表模式验证审批差量、显式恢复继承及不覆盖他表绑定。数据只在当前断言中使用。 */
it("sends only matching draft flow changes with their previous version", () => {
  const data = {
    links: [
      { scope: "form:f", trigger: "change", template: "one" },
      { scope: "form:g", trigger: "batch", template: "two" },
    ],
  } as Workspace;
  expect(draftApprovals(true, "f", data, { change: "one", archive: "ignore", batch: "two" })).toEqual({});
  expect(draftApprovals(true, "f", data, { change: "" })).toEqual({ change: { template: "", previous: "one" } });
  expect(draftApprovals(false, "", undefined, { change: "one", archive: "two" })).toEqual({});
  expect(draftApprovals(false, "", undefined, {})).toEqual({});
  const monthly = { ...data, wallet: { month: "2027-01" } } as Workspace;
  expect(planApprovalKinds(data)).toEqual(["increase", "change"]);
  expect(planApprovalKinds(monthly)).toEqual(["change"]);
  expect(draftApprovals(true, "f", monthly, { change: "two", increase: "old" })).toEqual({
    change: { template: "two", previous: "one" },
  });
});

/** 以固定时刻验证北京时间输入不带固定人员，拒绝倒置、回填、非法日期和超长时段，无持久数据。 */
it("accepts just one future Beijing interval up to 62 days", () => {
  const now = Date.parse("2027-01-01T00:00:00Z");
  const start = "2027-02-01T08:00:00";
  const value = manualPeriodInput(start, "2027-04-04T08:00:00", 2, now);
  expect(value).toMatchObject({ revision: 2, enabled: true, user_ids: [], default_budget: 0, from_forms: true });
  expect(Date.parse(value!.manual_start!)).toBe(Date.parse(start + "+08:00"));
  for (const end of ["", "2027-01-01T08:00:00", start, "2027-04-04T08:00:01", "2027-02-29T08:00:00"])
    expect(manualPeriodInput(start, end, 1, now)).toBeNull();
  expect(manualPeriodInput("2027-01-01T08:00:00", start, 0, now)).toBeNull();
});

/** 以内存周期验证跨月末建议时间、同表去重和旧周期转换锁定；失效的日期不被误判为下一期。 */
it("suggests dates without renewing and locks only published future usage", () => {
  const now = Date.parse("2027-01-15T00:00:00Z"),
    next = "2027-01-31T00:00:00Z",
    end = "2027-02-16T00:00:00Z";
  const view = {
    periods: [{ start_at: "2027-01-01T00:00:00Z", end_at: next }],
    policy: { enabled: true },
  } as BudgetCycleView;
  const row = { form: "d", title: "Dev", linked: true, start: next, end };
  const space = { rows: [row, row, { ...row, form: "s", title: "Survey", linked: false }], next, end } as Workspace;
  expect(manualWindow(view, space, now)).toMatchObject({
    legacy: true,
    hasNext: true,
    titles: ["Dev"],
    end: "2027-02-16T08:00:00",
  });
  expect(manualWindow(view, { ...space, next: undefined }, now)).toMatchObject({
    hasNext: false,
    start: "2027-01-31T08:00:00",
    end: "2027-02-28T08:00:00",
    titles: [],
  });
  expect(manualWindow(view, space, Date.parse(next)).hasNext).toBe(false);
});

/** 在内存中比较组织时间和表单时间；仅已关联草稿根据实际时刻提示更新，避免发布后改期。 */
it("flags a stale binding only for draft plans", () => {
  const f = {
    status: "draft",
    linked: true,
    period_start: "2027-01-01T08:00:00+08:00",
    period_end: "2027-02-01T08:00:00+08:00",
  } as MonthlyForm;
  const next = "2027-01-01T00:00:00Z",
    end = "2027-01-20T00:00:00Z";
  expect(draftDatesChanged(f, next, f.period_end)).toBe(false);
  expect(draftDatesChanged(f, next, end)).toBe(true);
  expect(draftDatesChanged({ ...f, status: "published" }, next, end)).toBe(false);
  expect(draftDatesChanged({ ...f, linked: false }, next, end)).toBe(false);
  expect(draftDatesChanged(f)).toBe(false);
});
