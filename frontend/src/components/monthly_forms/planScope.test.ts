import { expect, it } from "vitest";
import type { CreditLine, Wallet } from "./credit";
import {
  additions,
  customGrantWindow,
  departmentSources,
  estimateTeams,
  initialCustomDates,
  nearestExpiry,
  personalSources,
  poolRefreshDelay,
  type TeamPlan,
} from "./planScope";

const start = "2027-01-04T04:00:00Z",
  end = "2027-01-31T16:00:00Z";
const plan: TeamPlan = {
  team: "dev",
  name: "研发",
  form: "special",
  title: "专项",
  start,
  end,
  incoming: 1500,
  assigned: 500,
  available: 700,
  held: 300,
  unused: 245,
  used: 255,
};
/** 使用固定时钟和内存团队快照核对最早到期刷新，覆盖无数据、无效日期和过期时间，无真实定时器或存储需清理。 */
it("shortens the normal refresh only for upcoming pool deadlines", () => {
  const now = Date.parse(end) - 5000;
  expect(poolRefreshDelay([{ end: "bad", plans: [plan] }, { end: new Date(now + 1000).toISOString() }], now)).toBe(
    1350,
  );
  expect(poolRefreshDelay([{ plans: [plan] }], now)).toBe(5350);
  expect(poolRefreshDelay([{ plans: [plan] }], Date.parse(end))).toBe(30000);
  expect(poolRefreshDelay([{ end: "bad" }, { plans: [plan] }], Date.parse(start))).toBe(30000);
  expect(poolRefreshDelay(undefined, now)).toBe(30000);
});

const line: CreditLine = {
  id: "receipt",
  form: plan.form,
  team: plan.team,
  team_name: plan.name,
  title: plan.title,
  starts: start,
  ends: end,
  plan_scoped: true,
  amount: 1500,
  personal: 500,
  spent: 500,
  state: "applied",
  kind: "plan",
  funding: "new",
  can_increase: true,
  plan_available: 0,
};
const wallet: Wallet = {
  month: "2027-01",
  ends: end,
  team: "dev",
  available: 0,
  spent: 500,
  system: false,
  admin: false,
  mine: [line],
};

/** 用月末最后一分钟验证自定义日期的首次预填，未选月份不猜结束时间，已选月份保留北京时区的边界。
 * 额外核对缺失截止或月份非法的安全回退，无外部资源，无数据清理。 */
it("only imports a month end when an administrator chose the month", () => {
  const close = "2026-12-31T23:59";
  expect(initialCustomDates("", "2026-12", close)).toEqual({ start: close, end: "" });
  expect(initialCustomDates("2027-01", "2026-12", close)).toEqual({
    start: "2027-01-01T00:00:00",
    end: "2027-02-01T00:00:00",
  });
  expect(initialCustomDates("bad", "2026-12", close)).toEqual({ start: close, end: "" });
  expect(initialCustomDates("2027-01", "2026-12", "bad")).toEqual({ start: "", end: "" });
});

/** 用跨月收集的时刻验证北京时间转换和空档，截止等于开始合法，结束必须在开始之后。纯函数没有测试数据残留。 */
it("accepts Beijing custom dates without issuing in the gap", () => {
  const open = "2027-01-04T12:00",
    until = "2027-02-01T00:00";
  expect(customGrantWindow(open, until, open, "2026-12")).toEqual({
    next: "2027-01-04T04:00:00.000Z",
    end: "2027-01-31T16:00:00.000Z",
  });
  expect(customGrantWindow(open, until, "2026-12-31T18:00", "2026-12")).toBeDefined();
  expect(customGrantWindow(open, "2028-01-05T12:00", open, "2027-01")).toBeDefined();
  for (const [a, b, c, d] of [
    [open, until, open, ""],
    [open, until, open, "2027-02"],
    [open, open, open, "2027-01"],
    [open, until, "2027-01-04T12:00:01", "2027-01"],
    [open, "2028-01-05T12:00:01", open, "2027-01"],
    ["2027-02-29T12:00", until, open, "2026-12"],
    [open, until, "bad", "2026-12"],
  ]) {
    expect(customGrantWindow(a, b, c, d)).toBeUndefined();
  }
});

/** 用含重名、重复及跨团队归属的发布预览核对每人只算一次，未归属者单列。只使用局部对象无需清理。 */
it("estimates recipients by team without treating a contribution as extra twice", () => {
  const user = { id: "U", name: "成员", email: "u@example.invalid", team_id: "dev" };
  const other = { ...user, id: "V", team_id: "ops" };
  const option = { id: "b", label: "B", amount_usd: 500, pool_usd: 1500 };
  const form = { options: [option], default_option_id: "b", preview: [user, user, { ...user, id: "W" }, other] };
  const result = estimateTeams(form);
  expect(result.rows).toEqual([
    { team: "dev", count: 2, personal: 1000, shared: 2000, amount: 3000 },
    { team: "ops", count: 1, personal: 500, shared: 1000, amount: 1500 },
  ]);
  expect(result.total).toEqual({ count: 3, personal: 1500, shared: 3000, amount: 4500 });
  const conflict = estimateTeams({
    ...form,
    preview: [user, { ...user, team_id: "ops" }, user, { ...other, name: "", team_id: "" }],
  });
  expect(conflict.invalid).toEqual(["成员", "u@example.invalid"]);
  expect(conflict.total?.count).toBe(0);
  for (const alt of [
    { ...option, pool_usd: 499 },
    { ...option, amount_usd: -1 },
    { ...option, pool_usd: NaN },
    { ...option, amount_usd: null },
  ])
    expect(estimateTeams({ ...form, options: [alt] }).total).toBeNull();
  expect(estimateTeams({ ...form, default_option_id: "bad" }).total).toBeNull();
  expect(estimateTeams({ ...form, options: [{ ...option, amount_usd: 0.1, pool_usd: 0.3 }] }).total).toMatchObject({
    personal: 0.3,
    shared: 0.6,
    amount: 0.9,
  });
  expect(estimateTeams({ ...form, options: [{ ...option, amount_usd: 0, pool_usd: null }] }).total?.amount).toBe(0);
});

/** 从本人账单挑选合法来源。覆盖已用完、无余额、其他团队、未生效、已过期、关闭和通用入口；不修改输入，无需清理。 */
it("derives selectable sources only from entitled principal receipts", () => {
  expect(personalSources(wallet)).toMatchObject([{ form: "special", available: 0 }]);
  const next = { ...line, form: "later", ends: "2027-02-02T04:00:00Z" };
  const mine: CreditLine[] = [
    next,
    line,
    { ...line, kind: "increase" },
    { ...line, team: "ops" },
    { ...line, form: "" },
    { ...line, can_increase: false },
    { ...line, state: "expired" },
    { ...line, state: "scheduled" },
    { ...line, plan_available: undefined },
  ];
  expect(personalSources({ ...wallet, mine, requestable: 42 }).map((r) => r.form)).toEqual(["special", "later", ""]);
  expect(personalSources({ ...wallet, team: undefined, mine: [], requestable: 8 })).toEqual([]);
  expect(departmentSources([plan], end)).toEqual([
    { form: "special", title: "专项", start, end },
    { form: "", end },
  ]);
  expect(departmentSources(undefined, end)).toEqual([{ form: "", end }]);
  expect(mine[0]).toEqual(next);
});

/** 对同一发布仅计算其已生效提额，忽略过期、通用与同名不同发布。钱包尚未加载时按没有追加处理，纯内存无需清理。 */
it("keeps approved top-ups with the original single plan", () => {
  const raise: CreditLine = { ...line, kind: "increase", personal: 200, spent: 11 };
  expect(
    additions(
      {
        ...wallet,
        mine: [
          line,
          raise,
          { ...raise, form: "other" },
          { ...raise, state: "expired" },
          { ...raise, plan_scoped: false },
        ],
      },
      line.form!,
    ),
  ).toEqual({ amount: 200, spent: 11 });
  expect(additions(undefined, "any")).toEqual({ amount: 0, spent: 0 });
});

/** 用两个同时到期的团队和一份较晚到期的方案验证暂占、余额、过期边界。净回收不包含已用，无有效记录时无提醒。 */
it("groups tied expiries and never subtracts a pending request twice", () => {
  const late = { ...plan, form: "later", end: "2027-02-04T12:00:00Z" };
  const same = { ...plan, team: "ops", end: "2027-02-01T00:00:00+08:00", available: 1000, held: 0 };
  const plans = [
    late,
    { ...plan, end: "bad" },
    plan,
    same,
    { ...plan, end: "2027-01-15T16:00:00Z", unused: 0, held: 0, available: 0 },
  ];
  expect(nearestExpiry(plans, Date.parse(start))).toEqual({
    rows: [plan, same],
    end,
    unused: 490,
    available: 1700,
    held: 300,
    amount: 2490,
  });
  expect(nearestExpiry(plans, Date.parse(end))).toMatchObject({ rows: [late], amount: 1245 });
  expect(nearestExpiry(plans, Date.parse(late.end))).toBeUndefined();
  expect(nearestExpiry([], 0)).toBeUndefined();
});
