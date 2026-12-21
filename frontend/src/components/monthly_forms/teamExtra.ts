import Decimal from "decimal.js-light";
import type { MonthlyOption } from "./types";

/** 选项编辑器单独保存团队额外金额，个人金额改动时不反向挤占团队的份额。 */
export type OptionDraft = Omit<MonthlyOption, "pool_usd"> & { extra?: number | null };

/** 从接口或表单读取金额时排除空值和非有限数，供计算前缩小类型，显式零有效。 */
function finiteAmount(value?: number | null): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** 管理选项和方案预览从接口选项中拆出每人额外金额。未配置返回空，显式零保留。
 * 旧版允许团队计入少于个人额度，原样返回负差额以便编辑时提示，禁止悄悄补齐。
 */
export function optionDraft({ pool_usd, ...fields }: MonthlyOption): OptionDraft {
  const personal = fields.amount_usd;
  const extra =
    finiteAmount(pool_usd) && finiteAmount(personal)
      ? new Decimal(pool_usd).minus(personal).toNumber()
      : null;
  return { ...fields, extra };
}

/** 列表与预览共用同一列口径。不能拆成非负额外额度的旧组选项保留原计入总额，避免误读为新增额度。 */
export function teamColumn(options: MonthlyOption[]) {
  const extras = options.map((o) => optionDraft(o).extra);
  const legacy = options.some((o, i) => o.pool_usd != null && (extras[i] ?? -1) < 0);
  return {
    label: legacy ? "optionTeam" : "optionExtra",
    values: legacy ? options.map((o) => o.pool_usd) : extras,
  };
}

/** 编辑和保存时以十进制加总每人的个人与团队额外金额。任一未填、无效或合计超过接口限制时返回空，阻止提交。 */
export function teamTotal(personal: number | null, extra?: number | null): number | null {
  if (!finiteAmount(personal) || !finiteAmount(extra)) return null;
  if (personal < 0 || extra < 0) return null;
  const total = new Decimal(personal).plus(extra);
  return total.gt(1e12) ? null : total.toNumber();
}

/** 保存已校验的发放选项时将草稿还原为旧接口的合计金额。关闭额外发放时清空计入额，草稿字段不发送。 */
export function grantOption(draft: OptionDraft, enabled: boolean): MonthlyOption {
  const { extra, ...fields } = draft;
  return { ...fields, pool_usd: enabled ? teamTotal(fields.amount_usd, extra) : null };
}
