import type { MonthlyOption, MonthlyOrganization, MonthlyForm } from "./types";
import { useI18n } from "@/i18n";
import { formatMonthlyDate } from "./formState";
export type Step = {
  name: string;
  mode: string;
  lead: boolean;
  reviewers: string[];
  cc: string[];
  notify: string;
  threshold: number;
  reimbursement: boolean;
};
export type Template = {
  id: string;
  name: string;
  kind: string;
  version: number;
  spec: { team_ids?: string[]; user_ids?: string[]; steps?: Step[]; options?: MonthlyOption[]; default?: string };
};
export type Dispatch = {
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
  copied: boolean;
  can_vote: boolean;
  can_manage: boolean;
  payload: {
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
    votes?: { principal?: string; action: string; reason: string; by: string; at: string; step: number }[];
  };
};
export type Workspace = {
  resources?: { team: string; name: string; models: string[] }[];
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
  pool_options?: Workspace["pools"];
  pools: {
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
    cc_names?: string[];
    notify?: string;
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

/** 根据有权查看的成员表显示审批人和抄送人。未返回的成员只显示调用方提供的占位名，不用节点名或用户编号代替。 */
export function reviewerNames(org: MonthlyOrganization, ids: string[], fallback: string) {
  const people = new Map(org.members?.map((m) => [m.id, m.name]));
  return ids.map((id) => people.get(id) || fallback).join(" · ");
}

/** 从服务端可见单据中选入口。待投票优先，申请和抄送只在自己的范围内排队，空收件箱保留角色入口。 */
export function inboxStart(tickets: Ticket[], reviewer: boolean) {
  if (tickets.some((t) => t.can_vote)) return "vote";
  if (tickets.some((t) => t.mine && (t.state === "pending" || t.state === "failed"))) return "mine";
  if (tickets.length && tickets.every((t) => t.copied && !t.payload.steps?.length)) return "cc";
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
    date: (v?: string) => (v ? formatMonthlyDate(v, locale, "Asia/Shanghai") : "—"),
    money: (n: number) =>
      new Intl.NumberFormat(locale, {
        style: "currency",
        currency: "USD",
        currencyDisplay: "narrowSymbol",
        minimumFractionDigits: 0,
        maximumFractionDigits: 4,
      }).format(n),
  };
}
/** 取同时满足动作和范围的授权，界面过滤不替代服务器校验。空团队仅匹配组织授权。 */
export function covers(org: MonthlyOrganization, action: string, team = "") {
  return org.grants?.some((g) => g.action === action && (!g.team_ids.length || g.team_ids.includes(team))) ?? false;
}
/** 按当前状态选择唯一操作。单独归档走审批时，禁止从界面绕过审批。 */
export function rowOperation(row: Dispatch) {
  if (row.state === "warning" && row.verify && !row.approval) return "verify";
  if (row.batch_review === "pending" || row.batch_review === "failed") return "";
  if (row.batch_review === "required" && row.confirm && ["waiting", "ready", "failed"].includes(row.state))
    return "submitBatch";
  if (row.confirm && ["ready", "waiting"].includes(row.state)) return "confirm";
  if (row.confirm && row.state === "failed") return "retry";
  return "";
}
/** 返回筛选内允许提交的令牌，旧预检、未勾选、跨周期或不同动作的行均不纳入。 */
export function tokensFor(rows: Dispatch[], picked: string[], operation: string) {
  const chosen = rows.filter((r) => picked.includes(r.token) && operation && rowOperation(r) === operation);
  if (new Set(chosen.map((r) => r.start)).size > 1 || chosen.length > 1000) return [];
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
