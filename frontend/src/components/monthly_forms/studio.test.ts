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
import { byBatch, segment } from "./DispatchBoard";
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
