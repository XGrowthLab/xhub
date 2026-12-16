import { describe, it, expect } from "vitest";
import { collectionWindow, makeFormDraft } from "./formState";
import {
  awaitingVotes,
  inboxStart,
  canChooseIncrease,
  reviewAmount,
  reviewerNames,
  type Ticket,
  covers,
  rowOperation,
  tokensFor,
  versionFor,
  type Dispatch,
  type Template,
} from "./studio";
import { changedSteps } from "./FlowDifference";
import { comparePlans, groupPeriodForms } from "./TeamPlans";
import { libraryPage, previewSteps } from "./TemplateLibrary";
import { answerDelta, issueReason, byBatch, segment, grantSource, originalChoice } from "./DispatchBoard";
import { rosterFor, answerSource, collectionState, responsesBySource } from "./CollectionRoster";
import { grantWindows, windowLabel, scopedPeriods } from "./StudioPanel";
import type { MonthlyForm, MonthlyEntry } from "./types";
import type { Operations } from "./studio";
import type { MonthlyOrganization } from "./types";

describe("cycle studio", () => {
  /** 验证收件箱的首屏选择只依据后台授权的单据，自己的申请、抄送均不能伪装成待审批。数据全部为内存快照。 */
  it("prioritizes actual votes then active requests and distinguishes read-only copies", () => {
    const own = { state: "pending", mine: true, payload: {} } as Ticket;
    const copy = { copied: true, payload: {} } as Ticket;
    expect(inboxStart([], false)).toBe("total");
    expect(inboxStart([], true)).toBe("vote");
    expect(inboxStart([copy], false)).toBe("cc");
    expect(inboxStart([copy, own], true)).toBe("mine");
    expect(inboxStart([copy, own, { ...copy, can_vote: true }], true)).toBe("vote");
    expect(inboxStart([{ ...copy, copied: false }], true)).toBe("total");
  });
  /** 构造会签代投和或签拒绝，验证按授权主体扣减已表决人员，改派、前一节点不影响当前待处理人。无需数据库清理。 */
  it("does not ask a principal who voted by proxy or declined to act twice", () => {
    const request = {
      state: "pending",
      payload: {
        index: 1,
        steps: [{}, { reviewers: ["a", "b", "c", "d"] }],
        votes: [
          { step: 1, principal: "a", by: "proxy", action: "approve" },
          { step: 1, by: "b", action: "reject" },
          { step: 0, by: "c", action: "approve" },
          { step: 1, by: "d", action: "reassign" },
        ],
      },
    } as Ticket;
    expect(awaitingVotes(request)).toEqual(["c", "d"]);
    expect(awaitingVotes({ ...request, state: "rejected" })).toEqual([]);
    expect(awaitingVotes({ state: "pending", payload: {} } as Ticket)).toEqual([]);
  });
  /** 补录前的未填不等同于零，原答卷有数值才算差额。只检查 UI 计算和失败文案白名单，不读真实名单。 */
  it("compares answer values without inventing a previous grant or exposing a failure string", () => {
    const form = {
      options: [
        { id: "C", amount_usd: 0 },
        { id: "A", amount_usd: 1000 },
      ],
    } as MonthlyForm;
    const entry = { source: "supplement", revision: 1 } as MonthlyEntry;
    expect(answerDelta(entry, form, 1000)).toBeNull();
    expect(answerDelta({ ...entry, original_option: "C" }, form, 1000)).toBe(1000);
    expect(answerDelta({ ...entry, original_option: "A" }, form, 500)).toBe(-500);
    expect(answerDelta({ ...entry, original_option: "removed" }, form, 500)).toBeNull();
    expect(issueReason("cycle_waiting")).toBe("why_cycle_waiting");
    expect(issueReason("raw log")).toBe("why_failure");
  });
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
/** 同一授权名单有改选、默认、补录三种来源，核实来源筛选不重复且异常筛选不扩大导出；纯内存，无需清理。 */
it("separates staff replies, corrections and untouched defaults for export", () => {
  const p = { id: "U", name: "Member", team: "T", teamName: "Test", choice: "B" };
  const entries = [
    { ...p, source: "self", actual: "A" },
    { ...p, id: "V", source: "unfilled" },
    { ...p, id: "W", source: "supplement" },
  ];
  expect(responsesBySource(entries, "allEntries")).toEqual(entries);
  expect(responsesBySource(entries, "self")).toEqual([entries[0]]);
  expect(responsesBySource(entries, "unanswered")).toEqual([entries[1]]);
  expect(responsesBySource(entries, "supplement")).toEqual([entries[2]]);
  expect(responsesBySource(entries, "invalid")).toEqual([]);
  expect(responsesBySource([], "self")).toEqual([]);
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

/** 用两个不同时段验证概览选空历史期仍精确定位，错误键不污染有效期次。仅使用临时数组，由测试进程释放。 */
it("keeps the exact unlinked period without inventing dates for invalid keys", () => {
  const ops = {
    forms: [],
    data: { rows: [], next: "2027-01-01T00:00:00Z", end: "2027-02-01T00:00:00Z" },
  } as unknown as Operations;
  const earlier = "1735689600000/1738368000000";
  expect(scopedPeriods(ops, earlier).map((p) => p.key)).toEqual([grantWindows(ops)[0].key, earlier]);
  for (const key of ["next", "1/0", "1/99999999999999999999", "bad", grantWindows(ops)[0].key])
    expect(scopedPeriods(ops, key)).toHaveLength(1);
});
/** 模板库跨版本分页，按审批节点或选项过滤，非法页码和无结果均安全返回，内存数据随用例释放。 */
it("filters the version library, bounds page indexes and handles no matches", () => {
  const items = Array.from(
    { length: 6 },
    (_, i) =>
      ({
        name: "Template " + i,
        spec: i % 2 ? { steps: [{ name: "Review " + i }] } : { options: [{ label: "Only " + i }] },
      }) as Template,
  );
  expect(libraryPage(items, "", 8).items).toEqual(items.slice(4));
  expect(libraryPage(items, " review 5 ", 1).items).toEqual([items[5]]);
  expect(libraryPage(items, "Only", NaN).items).toHaveLength(3);
  expect(libraryPage(items, "missing", -2).items).toEqual([]);
});
/** 用匿名补录条目区分未作答、显式零额度和无法核实的旧记录，不跨表推断。无外部写入。 */
it("does not treat an unanswered original as a zero-dollar option", () => {
  const form = { options: [{ id: "C", label: "Reimburse", amount_usd: 0 }] } as MonthlyForm;
  const blank = { source: "supplement", revision: 1 } as MonthlyEntry;
  expect(originalChoice(blank, form)).toBeNull();
  expect(originalChoice({ ...blank, original_option: "C" }, form)?.amount_usd).toBe(0);
  expect(originalChoice({ ...blank, original_option: "X" }, form)).toBeUndefined();
  expect(originalChoice({ ...blank, revision: 2 }, form)).toBeUndefined();
  expect(originalChoice()).toBeUndefined();
});

/** 一个周期有冲突草稿、只收集问卷和已发布表单，验证仅已发布的有效关联进入对比。内存样本不留副作用。 */
it("keeps a linked draft out of published plan comparisons", () => {
  const active = { id: "active", studio: true, linked: true, status: "published" } as MonthlyForm;
  const draft = { ...active, id: "draft", status: "draft" as const };
  expect(
    groupPeriodForms([
      draft,
      active,
      { ...active, voided: true },
      { ...active, studio: false },
      { ...active, linked: false },
    ]),
  ).toEqual({ published: [active], drafts: [draft] });
  expect(groupPeriodForms([])).toEqual({ published: [], drafts: [] });
});

/** 单人提额首票可修改增量。空输入恢复申请值、超额与负数不允许批准、后续票沿用已核定额。使用本地对象，无需清理。 */
it("previews partial approvals without allowing invalid limits", () => {
  const request = {
    can_vote: true,
    kind: "increase",
    payload: { delta: 100, accepted: 100, votes: [] },
  } as unknown as Ticket;
  expect(reviewAmount(request, "")).toBe(100);
  expect(reviewAmount(request, "40")).toBe(40);
  for (const input of ["150", "0", "-1", "Infinity", "NaN"]) expect(reviewAmount(request, input)).toBeNull();
  expect(reviewAmount({ ...request, can_vote: false }, "40")).toBe(100);
});
/** 角色只能看到组织中可读取的姓名。不可见时用占位提示，不回退到人员 ID 或节点名。测试内存成员表随用例释放。 */
it("uses only visible member names in route summaries", () => {
  const org = { members: [{ id: "a", name: "Ann" }] } as MonthlyOrganization;
  expect(reviewerNames(org, ["a", "unknown"], "-")).toBe("Ann · -");
  expect(reviewerNames({ ...org, members: undefined }, ["a"], "-")).toBe("-");
  expect(reviewerNames(org, [], "-")).toBe("");
});
