import { expect, it } from "vitest";
import { poolSettingChange, poolMode, raiseBlock, poolPreview, poolPoints, type PoolSample } from "./PoolDashboard";
import { deliveryProof, draftRisks, poolRisks, retainedHeight } from "./dispatchChecks";
import type { Dispatch, Workspace } from "./studio";
import type { MonthlyForm } from "./types";

const pool = {
  team: "a",
  name: "A",
  mode: "fixed",
  start: "2026-12-31T16:00:00Z",
  end: "2027-01-31T16:00:00Z",
  assigned: 300,
  base: 400,
  extra: 50,
  available: 150,
  used: 250,
  count: 1,
  fixed: 400,
  derived: 600,
  original: 1300,
};

/** 验证固定额只叠加已批增量，降额覆盖已消费和已分配，空值、负数和无穷值不能保存。内存数据无需清理。 */
it("compares each source with committed quota", () => {
  expect(poolPreview(pool, "fixed", "250")).toMatchObject({ limit: 300, blocked: false });
  expect(poolPreview({ ...pool, used: 301 }, "fixed", "250").blocked).toBe(true);
  expect(poolPreview(pool, "plan", "").limit).toBe(650);
  expect(poolPreview(pool, "cumulative", "").limit).toBe(1300);
  expect(poolPreview({ ...pool, original: undefined }, "cumulative", "").limit).toBeNull();
  expect(poolPreview(pool, "cumulative", "0", false)).toMatchObject({ limit: 0, invalid: false });
  expect(poolPreview(pool, "cumulative", "900", true).limit).toBeNull();
  expect(poolPreview(pool, "cumulative", "", false).invalid).toBe(true);
  expect(poolPreview(pool, "cumulative", "-1", false).invalid).toBe(true);
  for (const x of ["", " ", "-1", "NaN", "Infinity", "1e13"]) expect(poolPreview(pool, "fixed", x).invalid).toBe(true);
});

/** 快照同刻取最后一次，乱序排序、空上限保留，坏时间不生成伪造点；不访问后台。 */
it("plots only recorded observations", () => {
  const first = { at: pool.start, limit: 100 } as PoolSample;
  const last = { at: pool.end, limit: null } as PoolSample;
  const series = poolPoints([last, first, { ...first, limit: 120 }, { ...first, at: "?" }]);
  expect(series.map((x) => x.limit)).toEqual([120, null]);
  expect(poolPoints([])).toEqual([]);
});

/** 预检按团队与周期累计差额。缺少授权快照、已发记录和不确定贡献不做推断。只构造内存选项，无副作用。 */
it("distinguishes plan, fixed and lifetime pools when warning about capacity", () => {
  const a = {
    team: "a",
    team_name: "A",
    start: pool.start,
    confirm: true,
    amount: 100,
    form: "f",
    option: "B",
  } as Dispatch;
  const b = { ...a, start: pool.end, amount: 410 };
  const forms = [{ id: "f", options: [{ id: "B", pool_usd: 500 }] } as MonthlyForm];
  expect(poolRisks([a, a, b], [pool], forms)).toEqual([
    { name: "A", cost: 200, available: 150 },
    { name: "A", cost: 410, available: 400 },
  ]);
  expect(poolRisks([a, a, b], [{ ...pool, mode: "plan" }], forms)).toEqual([]);
  expect(poolRisks([a, a, b], [{ ...pool, mode: "plan" }], [])).toEqual([]);
  expect(poolRisks([a, { ...a, granted: true }, b], [{ ...pool, mode: "cumulative", limit: 400 }], forms)).toEqual([]);
  expect(poolRisks([a, a, b], [], forms)).toEqual([]);
});

/** 历史失败只有同一人、同一表单的后续成功回执才标已解决。早期成功、其他人和重放失败均不能抵销当前异常。 */
it("attributes the recovery to its actual receipt", () => {
  const x = {
    form: "a",
    user: "u",
    batch: "one",
    state: "failed",
    updated_at: pool.end,
  } as Workspace["history"][number];
  const y = { ...x, batch: "two", state: "applied" };
  const others = [
    { ...y, form: "b" },
    { ...y, user: "v" },
    { ...y, batch: "one" },
    { ...y, updated_at: pool.start },
    x,
  ];
  expect(deliveryProof(x, others)).toBeUndefined();
  expect(deliveryProof(x, [...others, y])).toEqual(y);
});

/** 模拟授权名单，验证方案按参与人测算，部门当期临时追加不结转；缺失成员或无上限时不猜测。测试不写数据。 */
it("checks exposure while choosing a template", () => {
  const org = {
    members: [
      { id: "1", team_id: "a" },
      { id: "2", team_id: "a" },
      { id: "3", team_id: "b" },
    ],
  } as import("./types").MonthlyOrganization;
  const form = { team_ids: ["a"] } as MonthlyForm;
  const options = [{ id: "B", label: "Mixed", amount_usd: 300, pool_usd: 100 }];
  expect(draftRisks(org, form, options, [pool])).toMatchObject([{ count: 2, choice: "Mixed", gap: 200 }]);
  expect(draftRisks(org, { ...form, user_ids: ["2"] }, options, [pool])).toEqual([]);
  expect(draftRisks(org, form, options, [{ ...pool, mode: "plan" }])).toMatchObject([{ gap: 400 }]);
  expect(draftRisks(org, form, options, [{ ...pool, mode: "cumulative", limit: 700, team_spent: 250 }])).toMatchObject([
    { gap: 150 },
  ]);
  expect(draftRisks(org, form, options, [{ ...pool, mode: "cumulative", limit: null }])).toEqual([]);
  expect(draftRisks(org, { ...form, preview: [] }, options, [pool])).toEqual([]);
});

/** 复现列表底端筛选导致的纵向跳动，只保留视口内的高度；清空、视口外和挂载前不增加空白。用内存坐标，无副作用。 */
it("keeps only the visible part of the board when filtering", () => {
  expect(retainedHeight("applied", { top: 319, height: 830 }, 980)).toBe(661);
  expect(retainedHeight("ready", { top: 319, height: 200 }, 980)).toBe(200);
  expect(retainedHeight("all", { top: 1000, height: 300 }, 980)).toBe(0);
  expect(retainedHeight("", { top: 10, height: 300 }, 980)).toBe(0);
  expect(retainedHeight("waiting", undefined, 980)).toBe(0);
});

/** 验证团队来源和提额状态独立于组织其他团队的周期。只用额度快照，零余额不等于没有生效选项，测试无副作用。 */
it("distinguishes an empty pool from a plan with a zero contribution", () => {
  const empty = { ...pool, count: 0, mode: "", active: true, limit: 0, assigned: 0, used: 0, available: 0 };
  expect(poolMode(empty)).toBe("unset");
  expect(raiseBlock(empty)).toBe("raiseNoPlan");
  expect(raiseBlock({ ...empty, mode: "cumulative", count: 1 })).toBe("raiseCumulative");
  expect(poolMode({ ...empty, count: 1 })).toBe("plan");
  expect(raiseBlock({ ...empty, count: 1 })).toBe("");
  expect(raiseBlock(pool)).toBe("");
});

/** 校验仅授权提额的最小接口结构。允许申请、累计来源及未知错误分别测试，未知状态默认不能提交，内存数据无需清理。 */
it("keeps unavailable request targets blocked without account snapshots", () => {
  const target = { team: "rd", name: "Engineering", request_block: "" };
  expect(raiseBlock(target)).toBe("");
  expect(raiseBlock({ ...target, request_block: "cumulative" })).toBe("raiseCumulative");
  expect(raiseBlock({ ...target, request_block: "unknown" })).toBe("raiseNoPlan");
});

/** 使用固定、累计与未设置三种团队快照，校验未修改、来源更换、清空上限、非法金额和低于已分配的情况。只用内存，无持久化。 */
it("only enables meaningful pool changes after validating the amounts", () => {
  expect(poolSettingChange(pool, "fixed", { fixed: "400", ceiling: "", unlimited: true }).inactive).toBe(true);
  expect(poolSettingChange(pool, "fixed", { fixed: "300", ceiling: "", unlimited: true }).inactive).toBe(false);
  expect(poolSettingChange(pool, "fixed", { fixed: "200", ceiling: "", unlimited: true }).inactive).toBe(true);
  expect(poolSettingChange(pool, "fixed", { fixed: "-1", ceiling: "", unlimited: true }).inactive).toBe(true);
  expect(poolSettingChange(pool, "plan", { fixed: "", ceiling: "", unlimited: true })).toMatchObject({
    editAmount: false,
    inactive: false,
  });
  const lifetime = { ...pool, mode: "cumulative" };
  expect(poolSettingChange(lifetime, "cumulative", { fixed: "", ceiling: "1300", unlimited: false }).inactive).toBe(
    true,
  );
  expect(poolSettingChange(lifetime, "cumulative", { fixed: "", ceiling: "1300", unlimited: true })).toMatchObject({
    inactive: false,
    result: { limit: null },
  });
  expect(poolSettingChange(pool, "unset", { fixed: "", ceiling: "", unlimited: false }).inactive).toBe(true);
});
