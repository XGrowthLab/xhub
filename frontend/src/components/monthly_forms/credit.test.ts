import { expect, it } from "vitest";
import {
  activeMembers,
  choiceGap,
  creditLineMonth,
  followingMonth,
  grantWindow,
  surveyOptions,
  warningFor,
  type CreditLine,
  type Wallet,
} from "./credit";

const option = {
  id: "a",
  label: "Text · 原文",
  note: "Original note",
  amount_usd: 1000,
  pool_usd: 1500,
  reimbursement_usd: 50,
  reimbursement_text: "Private",
};
const current = "2027-01";

/** 验证上海月界、闰年、倒序日期、举证时间与非法输入，均由前端纯函数计算。参数为固定自然月与填写截止，测试不修改系统时钟。 */
it("chooses the later of the Shanghai month opening and the response cutoff", () => {
  expect(followingMonth("2026-12")).toBe(current);
  for (const input of ["", "2027-00", "2027-13", "2027-1", "9999-12", "2028-01-01"])
    expect(followingMonth(input)).toBe("");
  expect(grantWindow("2028-02", current, "2027-12-31T19:02")).toEqual({
    next: "2028-01-31T16:00:00.000Z",
    end: "2028-02-29T16:00:00.000Z",
  });
  expect(grantWindow(current, current, "2027-01-31T23:59:59")?.next).toBe("2027-01-31T15:59:59.000Z");
  expect(grantWindow(current, current, "2027-02-01T00:00")).toBeUndefined();
  expect(grantWindow(current, "2027-02", "2026-11-20T17:35")).toBeUndefined();
  expect(grantWindow(current, "", "2027-01-05T09:00")).toBeUndefined();
  expect(grantWindow(current, current, "2026-11-31T03:41")).toBeUndefined();
  expect(creditLineMonth("2026-12-31T15:59:59Z")).toEqual("2026-12");
  expect(creditLineMonth("2026-12-31T16:00:00Z")).toEqual(current);
  expect(creditLineMonth("not-a-date")).toBe("");
  expect(creditLineMonth("+275760-09-13T00:00:00Z")).toBe("");
});

/** 纯收集复用金额组只应复制选项文字和编号，金额、报销、团队计入额留在原组；输入空组时不伪造选项，返回副本无需清理。 */
it("copies human text without carrying financial fields or editing the group", () => {
  const original = Object.freeze({ ...option });
  const result = surveyOptions([original]);
  expect(result).toEqual([{ id: "a", label: option.label, note: option.note, amount_usd: null }]);
  result[0].label = "Edited";
  expect(original.label).toBe(option.label);
  expect(surveyOptions([])).toEqual([]);
});

/** 对照用户给出的 1500 计入和 1000 个人额，验证净减少、恰好有余量和未授权场景。只计算差额，无服务访问。 */
it("blocks only the net team shortfall and treats a missing contribution as the personal amount", () => {
  const zero = { ...option, id: "c", pool_usd: 0, amount_usd: 0 };
  const personal = { ...option, amount_usd: 500, pool_usd: null };
  expect(choiceGap(200, option, zero)).toBe(300);
  expect(choiceGap(500, option, zero)).toBe(0);
  expect(choiceGap(0, zero, option)).toBe(0);
  expect(choiceGap(0, option, personal)).toBe(500);
  expect(choiceGap(0, option, { ...option, amount_usd: null })).toBe(0);
  expect(choiceGap(undefined, option, zero)).toBe(0);
  expect(choiceGap(0, undefined, zero)).toBe(0);
  expect(choiceGap(499.99999999999, option, zero)).toBe(0);
});

/** 组织预警按实际生效月，等于阈值、继续新增和同月预约都需提示。禁用、未授权、非正数与非法月份不提示，不产生发放。 */
it("previews the selected month including earlier bookings but never changes issued totals", () => {
  const wallet: Wallet = {
    month: current,
    ends: "",
    admin: true,
    system: false,
    spent: 0,
    available: 0,
    mine: [],
    warning: 100,
    totals: [
      { month: current, added: 90, unassigned: 10, scheduled: 0 },
      { month: "2027-02", added: 0, unassigned: 0, scheduled: 70 },
    ],
  };
  expect(warningFor(wallet, current, 10)).toEqual({ threshold: 100, added: 90, delta: 10 });
  expect(warningFor(wallet, current, 11)?.delta).toBe(11);
  expect(warningFor(wallet, current, 9)).toBeUndefined();
  expect(warningFor(wallet, "2027-02", 30)).toEqual({ threshold: 100, added: 70, delta: 30 });
  expect(warningFor(wallet, "2027-03", 100)?.added).toBe(0);
  expect(warningFor(wallet, "2026-03", 100)).toBeUndefined();
  expect(warningFor(wallet, "invalid", 200)).toBeUndefined();
  for (const n of [0, -1, NaN, Infinity]) expect(warningFor(wallet, current, n)).toBeUndefined();
  expect(warningFor({ ...wallet, warning: 0 }, current, 500)).toBeUndefined();
  expect(warningFor({ ...wallet, totals: undefined }, current, 500)).toBeUndefined();
  expect(warningFor(undefined, current, 500)).toBeUndefined();
  expect(wallet.totals?.[1].added).toBe(0);
});

/** 用同名员工跨团队与多笔来源验证成员合计，不得混入预约、作废、旧组织入账。固定样本不写存储。 */
it("keeps distinct people and source teams separate while folding active credits", () => {
  const line: CreditLine = {
    id: "1",
    member: "a",
    name: "Ada",
    team: "t",
    team_name: "Team",
    kind: "direct",
    funding: "new",
    amount: 50,
    personal: 50,
    spent: 7,
    starts: "",
    ends: "",
    state: "applied",
  };
  const result = activeMembers([
    line,
    { ...line, id: "2", personal: 10, spent: 3 },
    { ...line, id: "3", team: "s", team_name: "Sales" },
    { ...line, id: "4", member: "b", personal: 20 },
    { ...line, state: "scheduled" },
    { ...line, state: "expired" },
    { ...line, state: "failed" },
    { ...line, member: undefined },
  ]);
  expect(result.map((r) => [r.team, r.total, r.spent, r.lines.length])).toEqual([
    ["Team", 60, 10, 2],
    ["Sales", 50, 7, 1],
    ["Team", 20, 7, 1],
  ]);
  expect(activeMembers([])).toEqual([]);
});
