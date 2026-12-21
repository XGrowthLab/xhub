import { it, expect } from "vitest";
import { translate } from "@/i18n/translate";
import { followingMonth, overlapsWindow } from "../budget_cycles/ManualCycle";
import {
  calendarRanges,
  selectWindow,
  windowKey,
  latestTemplates,
  currentFlows,
  outcomeCounts,
  assignmentChanges,
  type Ticket,
  type Template,
  type Bundle,
  type Dispatch,
  type Workspace,
} from "./studio";
import { copyBundle } from "./DraftTemplates";
import { grantSource, grantState } from "./DispatchBoard";
import { poolFormRows, capacityState, formContributions } from "./PoolDashboard";
import type { BudgetCycleInput } from "../budget_cycles/types";

const jan = "2028-01-01T00:00:00Z",
  feb = "2028-02-01T00:00:00Z",
  mar = "2028-03-01T00:00:00Z";
const periods = [
  { start: jan, end: feb },
  { start: feb, end: mar },
];

/** 校验单期兼容和多期显式选择。等价时区可匹配，过期或异常值不能自动回退；只使用内存数据。 */
it("选择指定期次时不隐式改选其他期次", () => {
  const space = { next: jan, end: feb } as Workspace;
  expect(selectWindow(calendarRanges(space), "")).toEqual({ next: jan, end: feb });
  expect(selectWindow(periods, "")).toBeUndefined();
  expect(selectWindow(periods, "bad")).toBeUndefined();
  expect(selectWindow(periods, mar)).toBeUndefined();
  expect(selectWindow(periods, "2028-02-01T08:00:00+08:00")).toEqual({ next: feb, end: mar });
  expect(calendarRanges()).toEqual([]);
  const nested = [...periods, { start: jan, end: mar }];
  expect(selectWindow(nested, jan)).toBeUndefined();
  expect(selectWindow(nested, windowKey(jan, mar))).toEqual({ next: jan, end: mar });
  expect(selectWindow(nested, windowKey(jan, mar) + "|bad")).toBeUndefined();
  expect(overlapsWindow({ manual_start: jan, manual_end: feb } as BudgetCycleInput, nested, periods[0])).toBe(true);
});

/** 验证周期新增时月末建议日期与交叉区间边界，模拟修改原起点。纯函数无持久化。 */
it("允许首尾相接，排除被修改的旧区间", () => {
  expect(followingMonth("2028-01-31T08:30:00")).toBe("2028-02-29T08:30:00");
  expect(followingMonth("")).toBe("");
  const input = { manual_start: jan, manual_end: feb } as BudgetCycleInput;
  expect(overlapsWindow(input, periods)).toBe(true);
  expect(overlapsWindow(input, periods, periods[0])).toBe(false);
  expect(overlapsWindow(null, periods)).toBe(false);
});

/** 组合模板只读快照，经多个草稿复用后互不覆盖，保留用户原文和零额度，不复制旧日期。无数据库操作。 */
it("方案转换生成独立的表单选项和名单", () => {
  const b: Bundle = {
    title: "研发 Plan",
    description: "保持用户内容",
    team_ids: ["team"],
    user_ids: ["a"],
    options: [{ id: "c", label: "Choice C", amount_usd: 0 }],
    default_option_id: "c",
    opens_at: jan,
    closes_at: feb,
    period_start: feb,
    period_end: mar,
  };
  const draft = copyBundle(b);
  draft.user_ids.push("b");
  draft.options[0].label = "另一个";
  expect(b.user_ids).toEqual(["a"]);
  expect(b.options[0].label).toBe("Choice C");
  expect(copyBundle({ ...b, user_ids: undefined }).user_ids).toEqual([]);
  expect(draft).not.toHaveProperty("opens_at");
  expect(draft).not.toHaveProperty("closes_at");
  expect(draft).not.toHaveProperty("period_start");
  expect(draft.options[0].amount_usd).toEqual(0);
});

/** 同名审批修订供新表使用，不覆盖同名不同类别和不可见引用。使用内存中的无序版本，无需清理。 */
it("新表映射最新流程且不擅自移除不可见流程", () => {
  const t: Template = { id: "old", name: "复核", kind: "flow", version: 1, spec: {} };
  const list = [{ ...t, version: 2, id: "new" }, t, { ...t, kind: "plan", version: 3, id: "plan" }];
  expect(latestTemplates(list, "flow").map((x) => x.id)).toEqual(["new"]);
  expect(currentFlows({ batch: t.id, change: "unknown", increase: "" }, list)).toEqual({
    batch: "new",
    change: "unknown",
    increase: "",
  });
});

/** 核验中、已发、等待审批各自可区分，补录不能被默认覆盖。无网络请求或副作用。 */
it("区分来源和执行状态", () => {
  const r = { state: "ready", source: "supplement", option: "A" } as Dispatch;
  expect(grantState(r)).toBe("ready");
  expect(grantState({ ...r, batch_review: "pending" })).toBe("pending");
  expect(grantSource(r)).toBe("supplement");
  expect(grantSource({ ...r, source: "unfilled", auto_default: true })).toBe("unfilled");
  expect(grantState({ ...r, state: "applied" })).toBe("applied");
});

/** 仅改派本节点未投票的席位。已过期审批和旧选择均不带入待提交数据；纯计算不触发审批。 */
it("只提交当前可改派的席位，人数不重复计算", () => {
  const t = {
    state: "pending",
    payload: {
      size: 5,
      index: 0,
      steps: [{ reviewers: ["a", "b", "c"] }],
      votes: [{ step: 0, action: "approve", principal: "a" }],
    },
    execution: { applied: 2, scheduled: 1, failed: 1, expired: 1 },
  } as Ticket;
  expect(assignmentChanges(t, { a: "old", b: "new", c: "" })).toEqual([{ from: "b", to: "new" }]);
  expect(assignmentChanges({ ...t, state: "approved" }, { b: "new" })).toEqual([]);
  expect(Object.fromEntries(outcomeCounts(t))).toMatchObject({ applied: 2, remainCount: 0, failed: 1 });
  expect(outcomeCounts({ ...t, execution: undefined })).toEqual([]);
});

/** 仅本期有效选项计算部门贡献，零额度保持零，未来、未发和无计入设置的来源排除。纯函数无清理。 */
it("部门上限不混入其他期次或待确认成员", () => {
  const row = {
    form: "f",
    title: "研发",
    start: jan,
    end: feb,
    count: 1,
    amount: 0,
    assigned: 0,
    spent: 0,
    pending: 0,
    option: "C",
  };
  const pool = {
    ...periods[0],
    sources: [row, { ...row, ...periods[1] }, { ...row, count: 0, pending: 1 }, { ...row, amount: undefined }],
  } as Workspace["pools"][number];
  expect(formContributions(pool)).toEqual([row]);
  const overlapping = { ...row, start: jan, end: mar, active: true };
  expect(formContributions({ ...pool, sources: [overlapping, { ...row, active: false }, row] })).toEqual([
    overlapping,
    row,
  ]);
  expect(formContributions({ ...pool, sources: undefined })).toEqual([]);
});

/** 多张表或多个团队并行时，已生效选项计入额与个人实发分开，同表只展示一次，未发不计款。无持久化。 */
it("汇总表单并区分零额度、已达上限与无限额", () => {
  const r = {
    form: "f",
    title: "研发",
    start: jan,
    end: feb,
    count: 2,
    amount: 1500,
    assigned: 800,
    spent: 300,
    pending: 0,
    option: "A",
  };
  const p = {
    team: "a",
    limit: 1000,
    available: 0,
    active: true,
    sources: [r, { ...r, option: "B", amount: 0, assigned: 200, spent: 10 }, { ...r, count: 0, pending: 1 }],
  } as Workspace["pools"][number];
  const rows = poolFormRows([p, { ...p, team: "b", sources: [{ ...r, count: 0, pending: 3 }] }]);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ team: "a", amount: 3000, assigned: 1000, spent: 310, pending: 1 });
  expect(rows[1]).toMatchObject({ team: "b", amount: null, assigned: 0, spent: 0, pending: 3 });
  expect(capacityState(p)).toBe("poolAtLimit");
  expect(capacityState({ ...p, available: -1 })).toBe("shortPool");
  expect(capacityState({ ...p, limit: null })).toBe("");
  expect(poolFormRows([])).toEqual([]);
});

/** 额度池超出上限时使用界面词条显示实际差额；与提交失败的错误码分开。中英文断言使用纯函数，无外部数据。 */
it("translates a negative pool remainder in both languages", () => {
  const key =
    "monthlyForms.studio." + capacityState({ active: true, limit: 15, available: -5 } as Workspace["pools"][number]);
  expect(translate("zh-CN", key, { n: "$5" })).toContain("超出团队上限 $5");
  expect(translate("en", key, { n: "$5" })).toContain("Overallocated by $5");
});
