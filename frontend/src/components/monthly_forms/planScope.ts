import Decimal from "decimal.js-light";
import { followingMonth, grantWindow, type Wallet } from "./credit";
import type { MonthlyForm } from "./types";
import { wallInput, wallISO } from "./zone";

/** 服务端按查看权限返回的一次发布、一支团队的金额。available 已扣除暂占，unused 是成员个人尚未消费的部分。 */
export interface PlanBalance {
  form: string;
  title: string;
  start: string;
  end: string;
  incoming: number;
  assigned: number;
  used: number;
  available: number;
  held: number;
  unused: number;
}

export type TeamPlan = PlanBalance & { team: string; name: string };

/** 为团队额度页现有的自动刷新选取下次间隔（毫秒）。传入已授权的团队快照和当前毫秒时间。
 * 临近到期时等过边界再请求一次，保留原 30 秒轮询上限；忽略无效或已过期日期，不在客户端扣减额度。 */
export function poolRefreshDelay(pools: { plans?: PlanBalance[]; end?: string }[] | undefined, now: number) {
  let delay = 30000;
  for (const pool of pools ?? []) {
    for (const item of [pool, ...(pool.plans ?? [])]) {
      const left = Date.parse(item.end ?? "") - now;
      if (left > 0) delay = Math.min(delay, left + 350);
    }
  }
  return delay;
}

/** 申请弹窗使用的来源快照。团队提额没有可申请上限，个人来源不允许从所有方案合计反推。 */
export type RaiseSource = { form: string; title?: string; start?: string; end: string; available?: number };

/** 个人额度卡和方案详情共用同一组真实可选来源。参数是接口按当前用户裁剪的钱包。
 * 只看有效的本人方案本金行，提额入账行、其他团队和未授权的来源不进入下拉框。通用入口单独由后台授权。 */
export function personalSources(wallet: Wallet): RaiseSource[] {
  const result: RaiseSource[] = [];
  for (const line of wallet.mine) {
    if (
      line.kind !== "plan" ||
      line.state !== "applied" ||
      !line.form ||
      !line.can_increase ||
      line.team !== wallet.team ||
      line.plan_available == null
    )
      continue;
    result.push({
      form: line.form,
      title: line.title,
      start: line.starts,
      end: line.ends,
      available: line.plan_available,
    });
  }
  result.sort((a, b) => Date.parse(a.end) - Date.parse(b.end));
  if (wallet.team && wallet.requestable != null)
    result.push({ form: "", end: wallet.ends, available: wallet.requestable });
  return result;
}

/** 取当前团队可申请增量的方案，不返回余额或其他团队名称。团队无有效方案时依然可申请独立通用额度。
 * 用于申请弹窗，传入后台返回的团队方案和通用额度到期时点，仅返回标识、名称与期限。 */
export function departmentSources(plans: PlanBalance[] | undefined, end: string): RaiseSource[] {
  return [
    ...(plans ?? []).map((p) => ({ form: p.form, title: p.title, start: p.start, end: p.end })),
    { form: "", end },
  ];
}

/** 合计本次发布已经生效的个人提额。用于员工查看已获额度，改选仍单独核算原选项与对应消费，不重置提额。
 * 输入钱包和发布编号，旧的通用提额没有方案归属，不能将其并入任一表单。 */
export function additions(wallet: Wallet | undefined, form: string) {
  let amount = 0,
    spent = 0;
  for (const line of wallet?.mine ?? []) {
    if (line.form === form && line.kind === "increase" && line.state === "applied" && line.plan_scoped) {
      amount += line.personal;
      spent += line.spent;
    }
  }
  return { amount, spent };
}

/** 编辑器第一次切换到自定义日期时，接收已明确选择的月份、当前月份和北京时间截止值。
 * 已选月份沿用预览区间。未选月份只预填发放时刻，让经办人自行指定到期时间，避免月末误建一分钟方案。
 * 无效截止值返回空白字段。只返回控件的本地时间，不写入草稿或覆盖已编辑的日期。 */
export function initialCustomDates(month: string, current: string, closes: string) {
  const preset = grantWindow(month, current, closes);
  if (preset) return { start: wallInput(preset.next, "Asia/Shanghai"), end: wallInput(preset.end, "Asia/Shanghai") };
  return { start: wallISO(closes, "Asia/Shanghai") ? closes : "", end: "" };
}

/** 通过共用的北京时间转换器验证方案的自定义区间，供草稿校验与写入使用。
 * 截止和发放允许相同，按到期点回收，不允许早于本月、无效日期或超出报表可覆盖的区间。 */
export function customGrantWindow(start: string, end: string, close: string, current: string) {
  const values = [start, end, close].map((value) => wallISO(value, "Asia/Shanghai"));
  const [begins, ends, closes] = values;
  if (
    !begins ||
    !ends ||
    !closes ||
    !followingMonth(current) ||
    start.slice(0, 7) < current ||
    closes > begins ||
    begins >= ends
  )
    return;
  if (Date.parse(ends) - Date.parse(begins) > 366 * 86400000) return;
  return { next: begins, end: ends };
}

/** 按后台已筛选的快照逐人核对团队归属，计算默认选项下每组的个人与团队份额。
 * 供发布确认页使用；重复人员仅计算一次，未归属或归属不明不计入合计，并要求重新核对。 */
export function estimateTeams(form: Pick<MonthlyForm, "preview" | "options" | "default_option_id">) {
  const option = form.options.find((o) => o.id === form.default_option_id);
  const list = new Map<string, { team: string; name: string }>();
  for (const person of form.preview ?? []) {
    const previous = list.get(person.id);
    const team = person.team_id ?? "";
    list.set(person.id, { team: previous && previous.team !== team ? "" : team, name: person.name || person.email });
  }
  const counts = new Map<string, number>(),
    invalid: string[] = [];
  for (const { team, name } of list.values()) {
    if (!team) invalid.push(name);
    else counts.set(team, (counts.get(team) ?? 0) + 1);
  }
  if (option?.amount_usd == null || !Number.isFinite(option.amount_usd)) return { invalid, rows: [], total: null };
  if (option.pool_usd != null && !Number.isFinite(option.pool_usd)) return { invalid, rows: [], total: null };
  const indiv = new Decimal(option.amount_usd);
  const overall = new Decimal(option.pool_usd ?? option.amount_usd);
  if (indiv.lt(0) || overall.lt(indiv)) return { invalid, rows: [], total: null };
  // 以十进制计算，不对单个人员先行四舍五入，确保与接口合计一致。
  const sum = (count: number) => ({
    count,
    personal: indiv.times(count).toNumber(),
    shared: overall.minus(indiv).times(count).toNumber(),
    amount: overall.times(count).toNumber(),
  });
  return {
    invalid,
    rows: [...counts].map(([team, count]) => ({ team, ...sum(count) })),
    total: sum(list.size - invalid.length),
  };
}

/** 挑出当前团队范围内最先到期的所有方案，返回时间、名称和预计收回额。
 * 输入仅含已生效的授权方案。同一时刻的暂占只计一次，忽略零余额或过时快照。无下一次回收时不显示提醒。 */
export function nearestExpiry(plans: TeamPlan[], now: number) {
  const active = plans.filter((p) => Date.parse(p.end) > now && p.unused + p.available + p.held > 0);
  if (!active.length) return;
  const at = active.reduce((first, p) => Math.min(first, Date.parse(p.end)), Infinity);
  const rows = active.filter((p) => Date.parse(p.end) === at);
  const total = (key: "unused" | "available" | "held") => rows.reduce((sum, p) => sum.plus(p[key]), new Decimal(0));
  const unused = total("unused"),
    available = total("available"),
    held = total("held");
  return {
    rows,
    end: rows[0].end,
    unused: unused.toNumber(),
    available: available.toNumber(),
    held: held.toNumber(),
    amount: unused.plus(available).plus(held).toNumber(),
  };
}
