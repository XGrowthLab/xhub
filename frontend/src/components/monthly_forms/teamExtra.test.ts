import { expect, it } from "vitest";
import { grantOption, optionDraft, teamColumn, teamTotal } from "./teamExtra";

const gateway = { id: "A", label: "公司网关", amount_usd: 1000, pool_usd: 1500 };

/** 已有选项打开、改个人额度、取消额外发放时，检查差额不随个人输入漂移、合计只加一次，且不改原快照。纯函数无需清理。 */
it("edits only the extra amount and never submits the editable field", () => {
  const draft = optionDraft(Object.freeze(gateway));
  expect(draft.extra).toBe(500);
  expect(grantOption(draft, true)).toEqual(gateway);
  expect(grantOption({ ...draft, amount_usd: 800 }, true)).toEqual({ ...gateway, amount_usd: 800, pool_usd: 1300 });
  expect(grantOption(draft, false)).toEqual({ ...gateway, pool_usd: null });
  expect(optionDraft({ ...gateway, pool_usd: null }).extra).toBeNull();
  expect(optionDraft({ ...gateway, pool_usd: 1000 }).extra).toBe(0);
});

/** 以小数金额和零额度往返编辑器，验证展示和写入没有二进制加减残差，测试不访问外部资源。 */
it("round trips fractional dollars and explicit zero", () => {
  const choice = { ...gateway, amount_usd: 0.1, pool_usd: 0.3 };
  expect(optionDraft(choice).extra).toBe(0.2);
  expect(grantOption(optionDraft(choice), true)).toEqual(choice);
  expect(teamTotal(0, 0)).toBe(0);
  expect(teamTotal(0, 12.34)).toBe(12.34);
});

/** 空值、异常值、负数和超限金额必须阻止保存，后端金额上限本身可取。仅使用内存数据，无需清理。 */
it("rejects missing, negative, non-finite or excessive amounts", () => {
  for (const bad of [null, -0.01, NaN, Infinity]) {
    expect(teamTotal(0, bad)).toBeNull();
    expect(teamTotal(bad, 0)).toBeNull();
  }
  expect(teamTotal(1e12, 0)).toBe(1e12);
  expect(teamTotal(1e12, 0.0001)).toBeNull();
});

/** 管理列表和预览复用同一列定义，低于个人额度的旧组应整组展示原计入额，不能把负数当作额外发放。无外部状态。 */
it("keeps legacy shortfalls out of the extra column", () => {
  const old = { ...gateway, pool_usd: 300 };
  expect(teamColumn([gateway, old])).toEqual({ label: "optionTeam", values: [1500, 300] });
  expect(teamColumn([gateway])).toEqual({ label: "optionExtra", values: [500] });
  expect(teamColumn([]).values).toEqual([]);
  expect(teamColumn([{ ...gateway, amount_usd: null, pool_usd: null }]).values).toEqual([null]);
});
