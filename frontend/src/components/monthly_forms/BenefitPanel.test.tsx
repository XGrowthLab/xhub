import { expect, it } from "vitest";
import { matchingBenefits } from "./BenefitPanel";
import type { BenefitRow } from "./types";

/** 使用相同基础额的不同状态，验证改选、清零、变动与团队姓名搜索均在授权结果里筛选；纯函数测试无外部数据。 */
it("keeps reimbursement-only changes, explicit zero and exceptions without showing unchanged rows", () => {
  const base: BenefitRow = {
    user_id: "u",
    name: "User One",
    team: "Growth",
    source: "default",
    choice: "a",
    base: 500,
    extra: 0,
    spend: 0,
    held: 0,
    total: 500,
    balance: 500,
    state: "review",
    version: "v",
    override: false,
    can_decide: true,
  };
  const changed: BenefitRow[] = [
    { ...base, total: 0 },
    { ...base, state: "exception" },
    { ...base, override: true },
    { ...base, effective: "mixed" },
    { ...base, state: "requested", request: "b" },
    { ...base, state: "blocked" },
  ];
  const rows: BenefitRow[] = [base, ...changed, { ...base, state: "applied" }, { ...base, state: "ended" }];
  expect(matchingBenefits(rows, "  growTH ", true)).toEqual(changed);
  expect(matchingBenefits(rows, "one", false)).toEqual(rows);
  expect(matchingBenefits(rows, "unknown", false)).toEqual([]);
  expect(matchingBenefits([], "", true)).toEqual([]);
});
