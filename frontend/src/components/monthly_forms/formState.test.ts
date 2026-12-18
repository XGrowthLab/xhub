import { describe, expect, it } from "vitest";
import {
  formWriteScope,
  makeFormDraft,
  monthlyFormState,
  nextOptionID,
  utcInput,
  utcISO,
  validateFormDraft,
  formatMonthlyDate,
} from "./formState";
import type { MonthlyForm } from "./types";

const defaults = { title: "AI benefit", company: "Gateway", reimbursement: "Reimbursement" };

/** 验证 UTC 输入不受主机时区影响并拒绝非法日期；无外部依赖或持久数据，无需清理。 */
it("round-trips explicit UTC dates and rejects implicit date rollover", () => {
  expect(utcInput("2026-12-31T23:00:00+08:00")).toBe("2026-12-31T15:00:00");
  expect(utcISO("2027-01-01T00:00")).toBe("2027-01-01T00:00:00.000Z");
  expect(utcISO("2026-02-29T00:00")).toBeNull();
  expect(utcISO("2028-02-29T00:00:00")).toBe("2028-02-29T00:00:00.000Z");
  expect(utcISO("not-a-date")).toBeNull();
  expect(utcInput("invalid")).toBe("");
});

/** 验证跨年默认期次和草稿独立复制；前置为固定日期，用户文案不得被翻译或引用共享，无持久数据。 */
it("builds a valid next-month draft and preserves custom input when copying", () => {
  const draft = makeFormDraft(new Date("2026-12-07T00:00:00Z"), defaults);
  expect(draft.month).toBe("2027-01");
  expect(draft.period_end).toBe("2027-02-01T00:00:00");
  expect(validateFormDraft(draft)).toBe("");
  const form = {
    ...draft,
    id: "form-1",
    organization_id: "org",
    status: "draft",
    title: "中文 custom choice",
    opens_at: utcISO(draft.opens_at)!,
    closes_at: utcISO(draft.closes_at)!,
    period_start: utcISO(draft.period_start)!,
    period_end: utcISO(draft.period_end)!,
  } as MonthlyForm;
  const copied = makeFormDraft(new Date(), defaults, form);
  copied.options[0].label = "Changed";
  expect(form.options[0].label).toBe("Gateway");
  expect(copied.title).toBe("中文 custom choice");
});

/** 验证必填、时区、日期顺序、金额与默认选项的失败路径；纯草稿不写库，每例重建输入。 */
describe("draft validation", () => {
  it.each([
    ["required", { title: "" }],
    ["timezone", { timezone: "Not/AZone" }],
    ["dates", { closes_at: "2027-01-02T00:00:00" }],
    ["options", { options: [{ id: "a", label: "", amount_usd: 0 }] }],
    ["options", { options: [{ id: "a", label: "A", amount_usd: -1 }] }],
    ["default", { default_option_id: "absent" }],
  ])("rejects %s", (expected, patch) => {
    expect(validateFormDraft({ ...makeFormDraft(new Date("2026-12-01"), defaults), ...patch })).toBe(expected);
  });
});

/** 验证空金额有效、选项编号去重以及开窗/截止的准确边界；无外部依赖。 */
it("supports optional amounts and treats the deadline as closed", () => {
  const draft = makeFormDraft(new Date("2026-12-01"), defaults);
  draft.options[0].amount_usd = null;
  expect(validateFormDraft(draft)).toBe("");
  expect(
    nextOptionID([
      { id: "option-1", label: "A", amount_usd: null },
      { id: "option-3", label: "B", amount_usd: 0 },
    ]),
  ).toBe("option-2");
  const form = {
    ...draft,
    id: "a",
    organization_id: "o",
    status: "published",
    opens_at: "2026-12-27T00:00:00Z",
    closes_at: "2027-01-01T00:00:00Z",
  } as MonthlyForm;
  expect(monthlyFormState(form, Date.parse("2026-12-26T23:59:59Z"))).toBe("scheduled");
  expect(monthlyFormState(form, Date.parse(form.opens_at))).toBe("open");
  expect(monthlyFormState(form, Date.parse(form.closes_at))).toBe("closed");
  expect(monthlyFormState({ ...form, status: "draft" }, Date.parse(form.opens_at))).toBe("draft");
});

/** 验证展示时区和缺失时间不会显示无效日期；纯格式化无需清理。 */
it("formats valid dates and exposes missing dates", () => {
  expect(formatMonthlyDate(null, "en", "UTC")).toBe("—");
  expect(formatMonthlyDate("wrong", "en", "UTC")).toBe("—");
  expect(formatMonthlyDate("2027-01-01T00:00:00Z", "en", "UTC")).toContain("2027");
  expect(formatMonthlyDate("2027-01-01T00:00:00Z", "en", "invalid")).toContain("2027");
});

/** 验证编辑范围只合并同一动作的授权，导出权限不能扩大编辑范围，缺失上下文不默认全组织；纯计算无需清理。 */
it("keeps form writing scopes separate from every other permission", () => {
  const organization = {
    id: "org",
    name: "Company",
    permissions: [] as const,
    can_manage_roles: false,
    teams: [
      { id: "a", name: "A" },
      { id: "b", name: "B" },
    ],
  };
  const base = { ...organization, permissions: [] };
  expect(formWriteScope(base)).toEqual({ all: false, teams: [] });
  expect(
    formWriteScope({
      ...base,
      grants: [
        { action: "form.write", team_ids: ["a"] },
        { action: "usage.export", team_ids: [] },
      ],
    }),
  ).toEqual({ all: false, teams: [base.teams[0]] });
  expect(formWriteScope({ ...base, grants: [{ action: "form.write", team_ids: [] }] })).toEqual({
    all: true,
    teams: base.teams,
  });
});

/** 同一分钟的开放和提前截止应能分辨秒数。确认北京时间、无效时区回退与坏时间占位，不涉及外部数据。 */
it("shows seconds for short collection windows", () => {
  const at = "2026-12-17T04:18:35Z";
  expect(formatMonthlyDate(at, "zh-CN", "Asia/Shanghai", true)).toContain("12:18:35");
  expect(formatMonthlyDate(at, "en", "bad", true)).toContain("4:18:35");
  expect(formatMonthlyDate("bad", "en", "UTC", true)).toBe("—");
});
