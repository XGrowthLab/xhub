export type MonthlyAction =
  | "model.read"
  | "cycle.confirm"
  | "cycle.read"
  | "pool.allocate"
  | "pool.request"
  | "pool.read"
  | "entry.verify"
  | "workflow.manage"
  | "form.read"
  | "form.write"
  | "form.publish"
  | "entry.read"
  | "entry.supplement"
  | "entry.export"
  | "usage.export"
  | "quota.request"
  | "quota.review"
  | "quota.increase.review" // 仅来自在任团队管理员，不作为可分配角色动作。
  | "quota.change.review" // 仅用于本团队已分派的月度改选，不能由自定义角色授予。
  | "quota.configure"
  | "quota.delegate"
  | "quota.reassign";

export interface MonthlyOrganization {
  monthly_credits?: boolean;
  id: string;
  name: string;
  permissions: MonthlyAction[];
  grants?: { action: MonthlyAction; team_ids: string[] }[];
  teams: { id: string; name: string }[];
  members?: { id: string; name: string; email: string; team_id?: string }[];
  can_manage_roles: boolean;
}

/** 侧栏及目录权限响应。仅含标识、名称、授权动作与范围，成员和团队目录必须进入业务页再加载。 */
export type QuotaScope = Omit<MonthlyOrganization, "teams" | "members">;

export interface MonthlyOption {
  note?: string;
  reimbursement_text?: string;
  pool_usd?: number | null;
  reimbursement_usd?: number | null;
  id: string;
  label: string;
  amount_usd: number | null;
}

export interface MonthlyForm {
  quota_month?: string;
  plan_scoped?: boolean;
  custom_window?: boolean;
  allow_change?: boolean;
  allow_zero_increase?: boolean;
  audience_key?: string;
  my_entry?: MonthlyEntry | null;
  studio?: boolean;
  automatic?: boolean;
  preview?: { id: string; name: string; email: string; team_id?: string }[];
  clashes?: { member: string; form?: string }[];
  template_id?: string;
  change_until?: string;
  linked?: boolean;
  voided?: boolean;
  id: string;
  organization_id: string;
  title: string;
  description: string;
  month: string;
  timezone: string;
  opens_at: string;
  closes_at: string;
  period_start: string;
  period_end: string;
  options: MonthlyOption[];
  default_option_id: string;
  team_ids: string[];
  user_ids?: string[];
  status: "draft" | "published";
  revision: number;
  state?: "draft" | "upcoming" | "open" | "closed" | "voided";
  participant_count?: number;
  audience_limited?: boolean;
  permissions?: MonthlyAction[];
}

export interface MonthlyEntry {
  form_id: string;
  user_id: string;
  name: string;
  email: string;
  team_id: string;
  team_name: string;
  option_id: string;
  effective_option_id: string;
  applied_option_id?: string;
  verified?: boolean;
  original_option?: string;
  source: "unfilled" | "self" | "supplement";
  revision: number;
  updated_at: string | null;
  reason?: string;
  can_submit?: boolean;
  can_supplement?: boolean;
}

export interface MonthlyRole {
  expires_at?: string | null;
  member_expiry?: Record<string, string | null>;
  id: string;
  organization_id: string;
  name: string;
  grants: { action: MonthlyAction; team_ids: string[] }[];
  user_ids: string[];
  revision: number;
}

export interface MonthlyDetail {
  form: MonthlyForm;
  my_entry: MonthlyEntry | null;
  permissions: MonthlyAction[];
}
export const monthlyActions: MonthlyAction[] = [
  "form.read",
  "form.write",
  "form.publish",
  "entry.read",
  "entry.verify",
  "cycle.confirm",
  "cycle.read",
  "pool.allocate",
  "pool.read",
  "pool.request",
  "workflow.manage",
  "model.read",
  "entry.supplement",
  "entry.export",
  "usage.export",
  "quota.request",
  "quota.review",
  "quota.configure",
  "quota.delegate",
  "quota.reassign",
];

/** 服务端核算的单人方案差异。实名与财务信息只在已授权范围展示，确认时仅回传行凭据。 */
export interface BenefitRow {
  user_id: string;
  name: string;
  team: string;
  source: string;
  choice: string;
  request?: string;
  reason?: string;
  decision?: string;
  note?: string;
  effective?: string;
  applied_at?: string;
  base: number;
  extra: number;
  spend: number;
  held: number;
  total: number;
  balance: number;
  state: "collecting" | "review" | "scheduled" | "applied" | "requested" | "blocked" | "exception" | "ended";
  version: string;
  override: boolean;
  can_decide: boolean;
}
/** 名单、容量及权限由同一后台快照返回，员工无父级信息。 */
export interface BenefitPlan {
  rows: BenefitRow[];
  capacity?: import("../budget_cycles/types").CycleCapacity[];
  admin: boolean;
}
