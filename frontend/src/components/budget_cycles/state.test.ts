import { expect, it } from "vitest";
import { policy, preview } from "../../../tests/budgetCycleFixtures";
import { makeFormDraft } from "@/components/monthly_forms/formState";
import {
  applyBudgetCycleToForm,
  budgetCycleInput,
  budgetCycleReportRange,
  defaultBudgetReportDates,
  formatBudgetCycleDate,
  makeBudgetCycleDraft,
  parseBudgetAmount,
  validateBudgetCycleDraft,
} from "./state";

/** 空配置不自动纳入员工；已有配置须深复制，避免编辑草稿改变查询快照；纯函数不需要外部清理。 */
it("keeps cycle drafts explicit and independent", () => {
  expect(makeBudgetCycleDraft(null)).toMatchObject({
    day: 1,
    time: "00:00",
    defaultBudget: "1000",
    userIDs: [],
    enabled: true,
  });
  const source = policy({ overrides: [{ user_id: "u1", budget: 0 }] });
  const draft = makeBudgetCycleDraft(source);
  expect(draft).toMatchObject({ time: "09:30", timezone: "Asia/Shanghai", overrides: { u1: "0" } });
  draft.userIDs.push("u2");
  draft.overrides.u1 = "25";
  expect(source.user_ids).toEqual(["u1"]);
  expect(source.overrides[0].budget).toBe(0);
});

/** 金额区分零与未填写，拒绝非有限、负数和超界；每例纯输入输出，无持久数据。 */
it.each([
  ["", null],
  [" ", null],
  ["0", 0],
  ["12.125", 12.125],
  ["1e12", 1e12],
  ["-1", null],
  ["Infinity", null],
  ["NaN", null],
  ["1000000000001", null],
] as const)("parses allowance %s", (input, expected) => expect(parseBudgetAmount(input)).toBe(expected));

/** 对日期、时区、名单和覆盖额分别报告具体错误，正常月底被允许；所有草稿隔离，无后台副作用。 */
it.each([
  [{ day: -1 }, "schedule"],
  [{ day: 32 }, "schedule"],
  [{ day: 1.2 }, "schedule"],
  [{ time: "24:00" }, "schedule"],
  [{ time: "09:60" }, "schedule"],
  [{ timezone: "Local" }, "timezone"],
  [{ timezone: "Invalid/Zone" }, "timezone"],
  [{ timezone: "" }, "timezone"],
  [{ defaultBudget: "" }, "amount"],
  [{ userIDs: [] }, "members"],
  [{ userIDs: ["u1", "u1"] }, "members"],
  [{ userIDs: [" "] }, "members"],
  [{ userIDs: Array.from({ length: 1001 }, (_, i) => String(i)) }, "members"],
  [{ overrides: { u1: "-1" } }, "overrides"],
  [{ day: 0 }, ""],
])("validates draft boundary %#", (patch, expected) =>
  expect(validateBudgetCycleDraft({ ...makeBudgetCycleDraft(policy()), ...patch })).toBe(expected),
);

/** 空覆盖继承、零覆盖保留，未选员工的旧金额不提交；输出不修改源草稿，配置中没有当前账本字段。 */
it("serializes only selected members and explicit overrides", () => {
  const draft = makeBudgetCycleDraft(policy({ user_ids: ["u1", "u2"] }));
  draft.overrides = { u1: "0", u2: " ", removed: "999" };
  expect(budgetCycleInput(draft)).toEqual({
    schedule: { day: 15, hour: 9, minute: 30, timezone: "Asia/Shanghai" },
    default_budget: 100,
    user_ids: ["u1", "u2"],
    overrides: [{ user_id: "u1", budget: 0 }],
    enabled: true,
    revision: 2,
  });
});

/** 未设置或Go零时间显示空，正常边界按指定时区完整显示；不在浏览器计算预算周期。 */
it("formats server boundaries without showing a zero year", () => {
  expect(formatBudgetCycleDate(undefined, "en")).toBe("—");
  expect(formatBudgetCycleDate("0001-01-01T00:00:00Z", "en")).toBe("—");
  expect(formatBudgetCycleDate("2099-01-15T01:30:00Z", "en", "Asia/Shanghai")).toContain("9:30");
});

/** UTC自然月导出跨年，禁止无效日期及倒序；统计区间独立于刷新规则，无写入。 */
it("builds strict UTC report ranges", () => {
  expect(defaultBudgetReportDates(new Date("2026-12-31T23:00:00Z"))).toEqual({
    start: "2026-12-01",
    end: "2027-01-01",
  });
  expect(budgetCycleReportRange({ start: "2026-12-01", end: "2027-01-01" })).toEqual({
    start: "2026-12-01T00:00:00.000Z",
    end: "2027-01-01T00:00:00.000Z",
  });
  for (const dates of [
    { start: "", end: "2027-01-01" },
    { start: "2026-02-30", end: "2027-01-01" },
    { start: "2027-01-01", end: "2026-12-01" },
    { start: "2027-01-01", end: "2027-01-01" },
    { start: "2026-12-01", end: "2026-13-01" },
  ])
    expect(budgetCycleReportRange(dates)).toBeNull();
});

/** 复用纯预览只改周期/月份/时区及过晚截止，原题目/名单/开窗保持；返回独立草稿，不触发写入。 */
it("reuses server dates without rewriting unrelated form inputs", () => {
  const draft = makeFormDraft(new Date("2098-12-20"), {
    title: "原文",
    company: "Company",
    reimbursement: "Reimburse",
  });
  const result = applyBudgetCycleToForm({ ...draft, closes_at: "2099-02-01T00:00" }, preview(), "Asia/Shanghai");
  expect(result).toMatchObject({
    month: "2099-01",
    period_start: "2099-01-15T01:30:00",
    period_end: "2099-02-15T01:30:00",
    closes_at: "2099-01-15T01:30:00",
    timezone: "Asia/Shanghai",
    title: "原文",
    opens_at: draft.opens_at,
    options: draft.options,
  });
  expect(applyBudgetCycleToForm(draft, preview(), "Asia/Shanghai").closes_at).toBe(draft.closes_at);
  expect(applyBudgetCycleToForm({ ...draft, closes_at: "invalid" }, preview(), "UTC").closes_at).toBe(
    "2099-01-15T01:30:00",
  );
});
