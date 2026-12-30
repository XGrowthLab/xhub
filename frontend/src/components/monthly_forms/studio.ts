import type { MonthlyOption, MonthlyOrganization, MonthlyForm } from "./types";
import { useI18n } from "@/i18n";
import { formatMonthlyDate } from "./formState";
export type Step = {
  name: string;
  mode: string;
  lead: boolean;
  org_admin?: boolean;
  reviewers: string[];
};
/** 将节点的互斥角色映射到编辑器来源选项。传入已保存或编辑中的节点，返回组织、团队或指定人员。
 * 历史模板可能没有组织标记，不回写模板；冲突配置留给后端拒绝，不能把动态角色当作固定人员。 */
export function reviewerKind(step: Pick<Step, "org_admin" | "lead">) {
  if (step.org_admin) return "org";
  if (step.lead) return "team";
  return "named";
}
/** 保存方案只存配置，不携带员工答卷、已生效金额及审批单。复用后向草稿接口重新验证权限。 */
export type Bundle = Pick<
  MonthlyForm,
  | "title"
  | "description"
  | "opens_at"
  | "closes_at"
  | "period_start"
  | "period_end"
  | "options"
  | "default_option_id"
  | "team_ids"
  | "user_ids"
> & { plan_id?: string; draft_until?: string; approvals?: Record<string, { template: string }> };
export type ScheduleRange = { start: string; end: string };
export type Template = {
  id: string;
  name: string;
  kind: string;
  version: number;
  spec: {
    bundle?: Bundle;
    team_ids?: string[];
    user_ids?: string[];
    steps?: Step[];
    options?: MonthlyOption[];
    default?: string;
  };
};
export type Dispatch = {
  automatic?: boolean;
  whole?: boolean;
  partial?: boolean;
  auto_default?: boolean;
  answered?: string;
  granted?: boolean;
  limit?: number;
  own?: { total: number; spend: number };
  batch_review?: string;
  form: string;
  title: string;
  user: string;
  name: string;
  team: string;
  team_name: string;
  start: string;
  end?: string;
  month: string;
  source: string;
  state: string;
  detail: string;
  amount: number;
  choice: string;
  token: string;
  verify: boolean;
  confirm: boolean;
  option: string;
  linked: boolean;
  approval: boolean;
};
export type Ticket = {
  requester?: string;
  start?: string;
  people?: Record<string, string>;
  before_plan?: string;
  after_plan?: string;
  before_note?: string;
  after_note?: string;
  execution?: { expired?: number; applied: number; scheduled: number; failed: number; batches?: string[] };
  id: string;
  kind: string;
  team: string;
  form: string;
  state: string;
  revision: number;
  created_at: string;
  end: string;
  mine: boolean;
  can_vote: boolean;
  can_override?: boolean;
  can_manage: boolean;
  payload: {
    monthly?: boolean;
    size?: number;
    title?: string;
    template_name: string;
    version: number;
    index: number;
    applicant: string;
    reason?: string;
    old: number;
    delta: number;
    accepted: number;
    failure?: string;
    target?: string;
    original?: string;
    steps?: Step[];
    votes?: {
      operator?: string;
      principal?: string;
      delegation?: string;
      action: string;
      reason: string;
      by: string;
      at: string;
      step: number;
    }[];
  };
};
export type Workspace = {
  // 入口仅来自服务端裁剪后的匹配结果。未加载或未关联时不默认授予任何操作。
  request_routes?: { personal: boolean; change?: string[]; increase?: string[]; department?: string[] };
  wallet?: import("./credit").Wallet;
  can_activate?: boolean;
  balance?: { count: number; available: number; first_end?: string; first_amount: number };
  resources?: { team: string; name: string; models: string[] }[];
  presets?: ScheduleRange[];
  windows?: ScheduleRange[];
  next?: string;
  end?: string;
  rows: Dispatch[];
  templates: Template[];
  links: { scope: string; trigger: string; template: string }[];
  tickets: Ticket[];
  history: {
    batch: string;
    user: string;
    form: string;
    actor: string;
    amount: number;
    updated_at: string;
    state: string;
    detail: string;
    reason: string;
  }[];
  // 单独有提额权的团队不会出现在额度快照中，申请入口只需要名称和不可申请的原因。
  pool_requests?: { team: string; name: string; request_block: string }[];
  pool_options?: Workspace["pools"];
  pools: {
    plans?: import("./planScope").PlanBalance[];
    unscoped?: number;
    sources?: Array<{
      active?: boolean;
      form: string;
      title: string;
      start: string;
      end: string;
      option: string;
      count: number;
      pending: number;
      amount?: number;
      assigned: number;
      spent: number;
      shared?: boolean;
    }>;
    mode?: string;
    version?: number;
    fixed?: number;
    suspended?: boolean;
    derived?: number;
    limit?: number | null;
    original?: number | null;
    manage?: boolean;
    active?: boolean;
    start?: string;
    fingerprint?: string;
    used?: number;
    team_spent?: number;
    team: string;
    name: string;
    count: number;
    assigned: number;
    base: number;
    extra: number;
    available: number;
    end: string;
  }[];
};
export type RouteInfo = {
  id: string;
  flow_name: string;
  path: {
    name: string;
    mode: string;
    reviewers: number;
    approver_names?: string[];
    self?: boolean;
  }[];
};
export type Operations = {
  busy?: boolean;
  error?: unknown;
  accessToken: string;
  org: MonthlyOrganization;
  forms: MonthlyForm[];
  data: Workspace & { observedAt: number };
  send: (body: Record<string, unknown>) => Promise<boolean>;
  refresh: () => Promise<void>;
};
/** 发起人选定的提额上限内首位赞成者可批准部分增量，之后的会签和后续节点只能核对已签金额。 */
export function canChooseIncrease(t: Ticket) {
  return t.can_vote && t.kind === "increase" && !(t.payload.votes ?? []).some((v) => v.action === "approve");
}

/** 审批表单展示的拟变动额。首次审批可改为部分金额，空输入沿用服务端金额，超出请求范围返回空以阻止批准。后续审批只读，忽略残留输入。 */
export function reviewAmount(ticket: Ticket, part: string) {
  if (!canChooseIncrease(ticket) || !part.trim()) return ticket.payload.accepted;
  const value = Number(part);
  return Number.isFinite(value) && value > 0 && value <= ticket.payload.delta ? value : null;
}

/** 根据有权查看的成员表显示审批人。未返回的成员只显示调用方提供的占位名，不用节点名或用户编号代替。 */
export function reviewerNames(org: MonthlyOrganization, ids: string[], fallback: string) {
  const people = new Map(org.members?.map((m) => [m.id, m.name]));
  return ids.map((id) => people.get(id) || fallback).join(" · ");
}

/** 从服务端可见单据中选入口。待投票优先，本人未办结的申请其次，空收件箱保留角色入口。 */
export function inboxStart(tickets: Ticket[], reviewer: boolean) {
  if (tickets.some((t) => t.can_vote)) return "vote";
  if (tickets.some((t) => t.mine && (t.state === "pending" || t.state === "failed"))) return "mine";
  if (!tickets.length && reviewer) return "vote";
  return tickets.length && tickets.every((t) => t.mine) ? "mine" : "total";
}

/** 列出当前节点中仍需表决的授权主体。代办使用被代理人，或签已拒绝与会签已批准均扣除，改派不统计为投票。 */
export function awaitingVotes(t: Ticket) {
  const b = t.payload;
  const acted = new Set(
    (b.votes ?? [])
      .filter((v) => v.step === b.index && (v.action === "approve" || v.action === "reject"))
      .map((v) => v.principal || v.by),
  );
  return t.state === "pending" ? (b.steps?.[b.index]?.reviewers ?? []).filter((id) => !acted.has(id)) : [];
}

/** 工作区翻译与北京时间。显示值不依赖浏览器所在时区，空值不猜测生效日期。 */
export function useStudioText() {
  const { t, locale } = useI18n();
  return {
    locale,
    s: (key: string, params?: Record<string, string | number>) => t("monthlyForms.studio." + key, params),
    date: (v?: string) => (v ? formatMonthlyDate(v, locale, "Asia/Shanghai", new Date(v).getUTCSeconds() > 0) : "—"),
    money: (n: number, digits = 4) =>
      new Intl.NumberFormat(locale, {
        style: "currency",
        currency: "USD",
        currencyDisplay: "narrowSymbol",
        minimumFractionDigits: digits === 2 ? 2 : 0,
        maximumFractionDigits: digits,
      }).format(n),
  };
}
/** 取同时满足动作和范围的授权，界面过滤不替代服务器校验。空团队仅匹配组织授权。 */
export function covers(org: MonthlyOrganization, action: string, team = "") {
  return org.grants?.some((g) => g.action === action && (!g.team_ids.length || g.team_ids.includes(team))) ?? false;
}
/** 根据发放行返回历史表可执行的操作。自动表没有手工操作，也不能再发起批次审批。 */
export function rowOperation(row: Dispatch) {
  if (row.automatic) return "";
  if (row.state === "warning" && row.verify && !row.approval) return "verify";
  if (row.batch_review && row.batch_review !== "approved") return "";
  if (row.confirm && ["ready", "waiting"].includes(row.state)) return "confirm";
  if (row.confirm && row.state === "failed") return "retry";
  return "";
}
/** 返回筛选内允许提交的令牌，旧预检、未勾选、跨周期或不同动作的行均不纳入。 */
export function tokensFor(rows: Dispatch[], picked: string[], operation: string) {
  const chosen = rows.filter((r) => picked.includes(r.token) && operation && rowOperation(r) === operation);
  if (new Set(chosen.map((r) => windowKey(r.start, r.end))).size > 1 || chosen.length > 1000) return [];
  return chosen.map((r) => r.token);
}
/** 定位不可变版本，改名生成新模板，原名保存仅允许从当前最新版本递增。 */
export function versionFor(list: Template[], name: string, base?: Template) {
  if (base?.name === name.trim()) return base.version;
  return list.some((t) => t.name === name.trim()) ? -1 : 0;
}
export const column = "grid min-w-0 gap-1.5 text-sm font-medium";
export const box = "min-w-0 space-y-4 rounded-2xl border bg-card p-4 text-sm shadow-sm sm:p-5";
export const hint = "text-sm leading-6 text-muted-foreground";

/** 返回正式排期选项，旧服务仅有单期时保持兼容。界面不根据月份自动推算任何已保存时间。 */
export function calendarRanges(space?: Workspace): ScheduleRange[] {
  return space?.windows ?? (space?.next && space.end ? [{ start: space.next, end: space.end }] : []);
}
/** 用完整起止时间标识下拉选项和草稿来源。历史记录无截止值时仅保留起点，不解析或更改原时区。 */
export function windowKey(start: string, end?: string) {
  return end ? start + "|" + end : start;
}
/** 依起止匹配已保存区间，等价时区允许复用。旧链接只给起点时须唯一命中，失效和歧义均留空请用户重选。 */
export function selectWindow(list: ScheduleRange[], chosen: string) {
  const parts = chosen.split("|");
  if (parts.length > 2) return;
  const matches = chosen
    ? list.filter(
        (w) =>
          Date.parse(w.start) === Date.parse(parts[0]) &&
          (parts.length === 1 || Date.parse(parts[1]) === Date.parse(w.end)),
      )
    : list;
  return matches.length === 1 ? { next: matches[0].start, end: matches[0].end } : undefined;
}
/** 模板按名称取最新修订，原始列表仍用于查找历史关联与并发检测。 */
export function latestTemplates(list: Template[], kind: string) {
  const map = new Map<string, Template>();
  for (const item of list)
    if (item.kind === kind && (map.get(item.name)?.version ?? -1) < item.version) map.set(item.name, item);
  return Array.from(map.values());
}

/** 按同名流程找最新可见版本，用于复用旧方案。看不到原版本时保留原标识，由服务端校验，避免意外回落到默认审批。 */
export function currentFlows(choices: Record<string, string>, templates: Template[]) {
  const latest = latestTemplates(templates, "flow");
  return Object.fromEntries(
    Object.entries(choices).map(([kind, id]) => {
      const prior = templates.find((t) => t.kind === "flow" && t.id === id);
      return [kind, latest.find((t) => t.name === prior?.name)?.id ?? id];
    }),
  );
}
/** 只从当前节点待审席位生成改派列表。空选择表示保留原人，无法用于提交已投票或上一审批步骤的改派。 */
export function assignmentChanges(ticket: Ticket, choices: Record<string, string>) {
  return awaitingVotes(ticket)
    .filter((id) => choices[id] && choices[id] !== id)
    .map((from) => ({ from, to: choices[from] }));
}
/** 以审批快照人数为基数扣除已处理项，返回批次各状态的互斥汇总。后续重试统计以服务端最终状态为准。 */
export function outcomeCounts(t: Ticket) {
  const e = t.execution;
  if (!e) return [];
  return [
    ["applied", e.applied],
    ["plannedCount", e.scheduled],
    ["remainCount", Math.max(0, (t.payload.size ?? 0) - e.applied - e.scheduled - e.failed - (e.expired ?? 0))],
    ["failed", e.failed],
  ] as const;
}
