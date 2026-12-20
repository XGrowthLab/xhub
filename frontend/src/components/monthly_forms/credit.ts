import type { MonthlyOption } from "./types";
import { wallISO } from "./zone";

/** 仅使用接口按操作与团队裁剪后的明细。无权查看的模块不会获得数据，不能将缺省字段解释为零余额。 */
export interface CreditLine {
  id: string;
  member?: string;
  name?: string;
  team?: string;
  team_name: string;
  title?: string;
  kind: "plan" | "direct" | "increase" | "department" | "legacy" | "carried";
  funding: "new" | "organization" | "team" | "legacy";
  amount: number;
  personal: number;
  spent: number;
  starts: string;
  ends: string;
  state: "applied" | "scheduled" | "expired" | "failed";
}
export interface Wallet {
  month: string;
  ends: string;
  team?: string;
  team_name?: string;
  requestable?: number;
  available: number;
  spent: number;
  warning?: number;
  totals?: { month: string; added: number; unassigned: number; scheduled: number }[];
  system: boolean;
  admin: boolean;
  mine: CreditLine[];
  records?: CreditLine[];
  recipients?: { id: string; name: string; team_id: string }[];
}
export interface CreditNotice {
  threshold: number;
  added: number;
  delta: number;
}

const zone = "Asia/Shanghai";

/** 根据后台自然月生成下月键，供快捷按钮与月末边界共用。非法格式或不可表示的年份返回空，不使用本地时区。 */
export function followingMonth(month: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || month === "9999-12") return "";
  const year = Number(month.slice(0, 4)),
    n = Number(month.slice(-2));
  return String(year + (n === 12 ? 1 : 0)).padStart(4, "0") + "-" + String(n === 12 ? 1 : n + 1).padStart(2, "0");
}

/** 给方案和直发预览计算北京自然月的左闭右开区间。月份早于工作区当月、未填截止或截止已跨月均返回空，后台重新核验。 */
export function grantWindow(month: string, current: string, closes: string) {
  const nextMonth = followingMonth(month);
  const close = wallISO(closes, zone);
  if (!nextMonth || !followingMonth(current) || month < current || !close) return;
  const start = wallISO(month + "-01T00:00", zone);
  const end = wallISO(nextMonth + "-01T00:00", zone);
  if (!start || !end || close >= end) return;
  return { next: close > start ? close : start, end };
}

/** 将金额选项组复制为收集题，只带入文案。返回独立新数组，原选项的金额、报销和预算归属均不会提交。 */
export function surveyOptions(options: MonthlyOption[]) {
  return options.map(({ id, label, note }) => ({ id, label, note, amount_usd: null }));
}

/** 按服务端的生效月份预估新增预警。仅用于新增发放，内部划转、无权查看、未开预警或未达阈值时均不展示。 */
export function warningFor(wallet: Wallet | undefined, month: string, delta: number): CreditNotice | undefined {
  const threshold = wallet?.warning;
  if (
    !threshold ||
    !wallet?.totals ||
    !followingMonth(month) ||
    month < wallet.month ||
    !Number.isFinite(delta) ||
    delta <= 0
  )
    return;
  const bucket = wallet.totals.find((t) => t.month === month);
  // 同月已有预约会与本次一起生效，预警按预计累计额计算。实发汇总仍只取已生效数据。
  const added = (bucket?.added ?? 0) + (bucket?.scheduled ?? 0);
  if (added + delta + 1e-9 < threshold) return;
  return { threshold, added, delta };
}

/** 以团队计入额减去已下发的个人额，估计改选后的团队缺口。不可得或同意后有结余均返回零，接口会重新校验。 */
export function choiceGap(available: number | undefined, from?: MonthlyOption, to?: MonthlyOption) {
  if (available == null || from?.amount_usd == null || to?.amount_usd == null) return 0;
  const gap =
    (from.pool_usd ?? from.amount_usd) - from.amount_usd - ((to.pool_usd ?? to.amount_usd) - to.amount_usd) - available;
  return gap > 1e-9 ? gap : 0;
}

/** 把后端已授权的本月明细按来源团队和成员合并。已过期、预约、没有成员的入账不参与即时余额。
 * 返回每位成员的本金、实耗与原始行，转岗前后的同名人员或同一人不同来源团队不能混在一起。 */
export function activeMembers(lines: CreditLine[]) {
  const members = new Map<string, { name: string; team: string; total: number; spent: number; lines: CreditLine[] }>();
  for (const line of lines) {
    if (!line.member || line.state !== "applied") continue;
    const key = JSON.stringify([line.team, line.member]);
    let item = members.get(key);
    if (!item) {
      item = { name: line.name ?? "", team: line.team_name, total: 0, spent: 0, lines: [] };
      members.set(key, item);
    }
    item.total += line.personal;
    item.spent += line.spent;
    item.lines.push(line);
  }
  return [...members.values()].sort((a, b) => b.spent - a.spent || b.total - a.total);
}

/** 额度明细的生效月取北京时间，供历史筛选。UTC 月末的预约不能记入上月，非法时间返回空键。 */
export function creditLineMonth(starts: string) {
  const stamp = Date.parse(starts);
  const date = new Date(stamp + 8 * 3600 * 1000);
  return Number.isFinite(date.getTime()) && date.getUTCFullYear() >= 1 && date.getUTCFullYear() <= 9999
    ? date.toISOString().slice(0, 7)
    : "";
}
