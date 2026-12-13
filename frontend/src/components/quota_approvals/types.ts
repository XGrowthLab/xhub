import type { BudgetCyclePeriod } from "@/components/budget_cycles/types";

/** 组织审批规则的一个顺序节点；条件按提交时额度判断，名称保留组织输入原文。 */
export interface QuotaStepRule {
  id: string;
  name: string;
  metric: "total" | "delta";
  when: "always" | "gt" | "gte";
  threshold: number;
  approver_type: "user" | "team_admin";
  approver_id: string;
}
/** 审批策略写入契约；不包含候选人或权限，revision 防止覆盖别人刚保存的规则。 */
export interface QuotaPolicyInput {
  enabled: boolean;
  notifications_enabled: boolean;
  revision: number;
  steps: QuotaStepRule[];
}
/** 已保存的组织规则；现有申请保留自己的不可变快照。 */
export interface QuotaPolicy extends QuotaPolicyInput {
  organization_id: string;
  updated_at?: string;
}
/** 当前调用者的最小授权视图；权限由后端实时计算，不从组织名称推断。 */
export interface QuotaContext {
  enabled: boolean;
  can_configure: boolean;
  can_delegate: boolean;
  can_reassign: boolean;
  starts_at?: string;
  can_request: boolean;
  policy: QuotaPolicy | null;
  permissions: { action: string; team_ids: string[] }[];
  members: { id: string; name: string; email: string; team_id?: string }[];
  teams: { id: string; name: string }[];
  periods: BudgetCyclePeriod[];
}
/** 有限期直接代理命令；空团队列表表示组织范围，须经后台单独授权。 */
export interface QuotaDelegationInput {
  principal_id: string;
  delegate_id: string;
  team_ids: string[];
  starts_at: string;
  ends_at: string;
  enabled: boolean;
  revision: number;
}
/** 代理记录附带可识别名称；撤销保留记录，不删除历史审批证据。 */
export interface QuotaDelegation extends QuotaDelegationInput {
  id: string;
  organization_id: string;
  principal_name: string;
  principal_email: string;
  delegate_name: string;
  delegate_email: string;
  updated_at?: string;
}
/** 实际审批节点及处理人快照；代理办理时保留原审批人和实际处理人。 */
export interface QuotaResolvedStep {
  id: string;
  name: string;
  approver_type: string;
  approver_id: string;
  approver_name: string;
  approver_email: string;
  status: "waiting" | "pending" | "approved" | "rejected";
  acted_by: string;
  acted_name: string;
  delegation_id: string;
  reason: string;
  decided_at: string | null;
}
/** 不可变处理记录；当前权限由请求的 permissions 独立提供，历史不用于授予权限。 */
export interface QuotaEvent {
  action: string;
  actor_id: string;
  actor_name: string;
  reason: string;
  created_at: string;
  step_id: string;
  from_user_id: string;
  to_user_id: string;
}
export type QuotaCommand = "withdraw" | "approve" | "reject" | "retry" | "reassign";
export type QuotaStatus = "pending" | "execution_failed" | "applied" | "rejected" | "withdrawn" | "expired";
/** 申请详情与列表共用快照；仅 applied 表示预算写入完成，failure_code 必须清楚显示。 */
export interface QuotaRequest {
  id: string;
  organization_id: string;
  period_id: string;
  user_id: string;
  name: string;
  email: string;
  team_id: string;
  team_name: string;
  period_start: string;
  period_end: string;
  original_budget: number;
  target_budget: number;
  reason: string;
  policy_revision: number;
  policy_snapshot: QuotaPolicy;
  period_revision: number;
  status: QuotaStatus;
  revision: number;
  current_step: number;
  steps: QuotaResolvedStep[];
  history: QuotaEvent[];
  failure_code: string;
  created_at: string;
  updated_at: string;
  permissions: QuotaCommand[];
}
/** 请求命令中的幂等和版本标识；重复尝试相同操作时必须保留原值。 */
export interface QuotaCommandInput {
  revision: number;
  idempotency_key: string;
  reason: string;
}
/** 本人申请命令；不允许指定他人编号或覆盖后台计算的差额。 */
export interface QuotaRequestInput {
  period_id: string;
  period_revision: number;
  target_budget: number;
  reason: string;
  idempotency_key: string;
}
