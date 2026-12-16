import { describe, it, expect } from "vitest";
import { collectionWindow, makeFormDraft } from "./formState";
import {
  canChooseIncrease,
  type Ticket,
  covers,
  rowOperation,
  tokensFor,
  versionFor,
  type Dispatch,
  type Template,
} from "./studio";
import { changedSteps } from "./FlowDifference";
import { comparePlans, previewSteps } from "./TemplateLibrary";
import { byBatch, segment, grantSource } from "./DispatchBoard";
import { rosterFor, answerSource, collectionState } from "./CollectionRoster";
import { grantWindows, windowLabel } from "./StudioPanel";
import type { MonthlyForm, MonthlyEntry } from "./types";
import type { Operations } from "./studio";
import type { MonthlyOrganization } from "./types";

describe("cycle studio", () => {
  /** 第一票同意前方可选择提额金额。只读抄送人、改选审批和后续会签人均不可改额，不写后台。 */
  it("locks partial increases on the first approval", () => {
    const draft = { kind: "increase", can_vote: true, payload: {} } as Ticket;
    expect(canChooseIncrease(draft)).toBe(true);
    expect(canChooseIncrease({ ...draft, can_vote: false })).toBe(false);
    expect(canChooseIncrease({ ...draft, kind: "change" })).toBe(false);
    expect(
      canChooseIncrease({
        ...draft,
        payload: { ...draft.payload, votes: [{ action: "approve", by: "A", reason: "OK", at: "", step: 0 }] },
      }),
    ).toBe(false);
  });
  /** 比较审批路径的增删与条件变化。输入固定配置，切换预览不修改原审批快照。 */
  it("flags reviewer, threshold, CC and step changes", () => {
    const first = {
      mode: "all",
      name: "First",
      reviewers: ["1", "2"],
      cc: [],
      notify: "enter",
      threshold: 0,
      lead: false,
      reimbursement: false,
    };
    expect(changedSteps([first], [{ ...first }])).toEqual([]);
    expect(changedSteps([first, first], [first])).toEqual([1]);
    expect(changedSteps([first], [{ ...first, cc: ["2"] }, first])).toEqual([0, 1]);
    expect(
      changedSteps(
        [first, first],
        [
          { ...first, threshold: 42 },
          { ...first, reviewers: ["2", "3"] },
        ],
      ),
    ).toEqual([0, 1]);
  });
  /** 检查同一人不同团队授权和过期令牌，输入均为独立只读对象，测试后自动释放。 */
  it("keeps grants scoped and filters stale selections by action", () => {
    const org = {
      grants: [
        { action: "entry.verify", team_ids: ["a"] },
        { action: "pool.read", team_ids: [] },
      ],
    } as MonthlyOrganization;
    expect(covers(org, "pool.read", "b")).toBe(true);
    expect(covers(org, "entry.verify", "b")).toBe(false);
    expect(covers(org, "entry.verify")).toBe(false);
    const r = { state: "warning", verify: true, confirm: true, token: "a", start: "one" } as Dispatch;
    expect(rowOperation(r)).toBe("verify");
    expect(rowOperation({ ...r, approval: true })).toBe("");
    expect(segment(r)).toBe("warning");
    expect(rowOperation({ ...r, state: "applied" })).toBe("");
    expect(rowOperation({ ...r, state: "failed" })).toBe("retry");
    const ready = { ...r, state: "waiting", token: "b" };
    expect(tokensFor([r, ready], ["a", "b", "c"], "confirm")).toEqual(["b"]);
    expect(tokensFor([ready, { ...ready, start: "two", token: "c" }], ["b", "c"], "confirm")).toEqual([]);
    expect(segment(ready)).toBe("eligible");
    expect(segment({ ...r, state: "failed" })).toBe("blockedGroup");
  });
  /** 验证零金额计入实发人数，失败和未到期不计入成功；仅使用内存数组。 */
  it("counts zero awards without adding a failed row twice", () => {
    expect(
      byBatch([
        { state: "applied", amount: 0 },
        { state: "failed", amount: 3 },
        { state: "applied", amount: 3 },
        { state: "scheduled", amount: 5 },
      ]),
    ).toEqual({ n: 2, zero: 1, amount: 3, failed: 1 });
    expect(byBatch([]).n).toBe(0);
  });
  /** 核实试算分支、阈值等号和无匹配路径，不改动任何模板版本。 */
  it("applies conditional steps and distinguishes batch checks", () => {
    const steps = [
      { name: "A", threshold: 20, reimbursement: false },
      { name: "B", threshold: 0, reimbursement: true },
    ] as import("./studio").Step[];
    expect(previewSteps(steps, 19, false)).toHaveLength(0);
    expect(previewSteps(steps, 20, true)).toHaveLength(2);
    expect(previewSteps(steps, -20, true)[0].name).toBe("B");
    const d = { confirm: true, state: "waiting", batch_review: "required" } as Dispatch;
    expect(rowOperation(d)).toBe("submitBatch");
    expect(rowOperation({ ...d, batch_review: "pending" })).toBe("");
    expect(rowOperation({ ...d, batch_review: "approved" })).toBe("confirm");
  });
  /** 两个团队的同名选项必须按编号显示金额、默认策略及缺失项的差异；纯内存测试。 */
  it("compares hidden and zero-value options independently", () => {
    const left = {
      default_option_id: "A",
      options: [
        { id: "A", amount_usd: 1000 },
        { id: "B", amount_usd: 500 },
        { id: "C", amount_usd: 0 },
      ],
    } as import("./types").MonthlyForm;
    const right = {
      default_option_id: "C",
      options: [
        { id: "B", amount_usd: 300 },
        { id: "C", amount_usd: 0 },
      ],
    } as import("./types").MonthlyForm;
    const rows = comparePlans(left, right);
    expect(rows.every((r) => r.changed)).toBe(true);
    expect(rows[0].after).toBeUndefined();
    expect(rows[2].after?.amount_usd).toBe(0);
    expect(comparePlans(left, left).some((r) => r.changed)).toBe(false);
  });
  /** 同名模板不得静默覆盖，改名后作为新模板，引用原版本时由服务端再做并发比较。 */
  it("retains a copied version and isolates new names", () => {
    const template = { name: "开发", version: 4 } as Template;
    expect(versionFor([template], " 开发 ")).toBe(-1);
    expect(versionFor([template], "开发", template)).toBe(4);
    expect(versionFor([template], "运营", template)).toBe(0);
  });
  /** 以北京时间归档跨年窗口，兼容原始有独立日期的草稿；无持久化副作用。 */
  it("keeps old dates and derives archive dates from the local deadline", () => {
    const form = makeFormDraft(new Date("2026-12-02T00:00:00Z"), { title: "原文", company: "A", reimbursement: "B" });
    expect(collectionWindow(form)).toBe(form);
    const next = collectionWindow({ ...form, studio: true, timezone: "Asia/Shanghai", closes_at: "2026-12-31T18:00" });
    expect(next.month).toBe("2026-12");
    expect(next.period_end).toBe("2027-01-31T18:00:00");
  });
});

/** 复现切表后员工重复与审批改选的错位。输入混合授权摘要，校验单表单行、不放大授权且原答卷仍可追溯；无持久化。 */
it("merges only verified-scope rows from the same form and separates applied choices", () => {
  const form = { id: "F" } as MonthlyForm;
  const e = { form_id: "F", user_id: "U", source: "self", effective_option_id: "B" } as MonthlyEntry;
  const d = {
    form: "F",
    user: "U",
    verify: true,
    source: "self",
    state: "applied",
    granted: true,
    answered: "B",
    option: "A",
  } as Dispatch;
  const people = rosterFor(
    form,
    [e, { ...e, form_id: "X", user_id: "Y" }],
    [d, { ...d, form: "X" }, { ...d, verify: false, user: "no-access" }],
  );
  expect(people).toHaveLength(1);
  expect(people[0]).toMatchObject({ id: "U", choice: "B", actual: "A" });
  expect(answerSource(people[0], true)).toBe("changeSource");
  expect(collectionState(people[0])).toBe("applied");
  expect(grantSource(d)).toBe("changeSource");
  const review = rosterFor(form, [], [d])[0];
  expect(review.entry).toBeUndefined();
  expect(review.choice).toBe("B");
  expect(rosterFor(form, [], [{ ...d, form: "other" }])).toEqual([]);
});
/** 在开放中、截止和过期三个时点核对默认、未答及暂停状态，确认不把预设金额显示为已发放；内存样本无需清理。 */
it("keeps unanswered defaults, blocked records and approval groups distinct", () => {
  const row = { form: "F", user: "U", verify: true, source: "unfilled", state: "collecting", option: "A" } as Dispatch;
  const user = rosterFor({ id: "F" } as MonthlyForm, [], [row])[0];
  expect(answerSource(user, false)).toBe("unanswered");
  expect(answerSource(user, true)).toBe("atClose");
  expect(grantSource(row)).toBe("unanswered");
  expect(grantSource({ ...row, state: "blocked", option: "" })).toBe("noChoice");
  expect(collectionState({ ...user, dispatch: { ...row, state: "waiting" } })).toBe("waiting");
  expect(collectionState({ ...user, dispatch: undefined, choice: undefined })).toBe("noResponse");
  expect(rosterFor({ id: "F" } as MonthlyForm, [], [{ ...row, state: "expired" }])[0].actual).toBeUndefined();
  expect(segment({ ...row, state: "ready", confirm: false })).toBe("cannotIssue");
  expect(segment({ ...row, state: "ready", confirm: true, batch_review: "pending" })).toBe("pending");
  expect(segment({ ...row, state: "ready", confirm: true, batch_review: "required" })).toBe("batchGroup");
  expect(collectionState({ ...user, choice: undefined, dispatch: { ...row, state: "warning", linked: false } })).toBe(
    "noResponse",
  );
  expect(segment(row)).toBe("collecting");
});
/** 组装旧行缺少结束时间、同时段多个表单和失效配置，校验完整区间去重和边界；不发送请求。 */
it("separates overlapping grant windows and restores legacy ends only from the matching form", () => {
  const start = "2026-12-31T16:00:00Z",
    end = "2027-01-31T16:00:00Z";
  const form = { id: "F", studio: true, linked: true, period_start: start, period_end: end };
  const windows = grantWindows({
    forms: [form, { ...form, id: "V", voided: true, period_end: "2027-01-29T00:00:00Z" }],
    data: {
      rows: [
        { form: "F", linked: true, start: "2027-01-01T00:00:00+08:00" },
        { linked: true, start: "bad" },
      ],
      next: start,
      end: "2027-01-30T16:00:00Z",
    },
  } as unknown as Operations);
  expect(windows).toHaveLength(2);
  expect(windowLabel(windows[0], Date.parse(start) - 1)).toBe("upcomingPeriod");
  expect(windowLabel(windows[0], Date.parse(start))).toBe("nowPeriod");
  expect(windowLabel(windows[0], Date.parse(end))).toBe("pastPeriod");
});
