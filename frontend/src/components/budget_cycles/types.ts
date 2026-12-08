/** 月度额度接口的显式配置；金额均为 USD，day=0 表示月底，名单与覆盖金额必须显式提交。 */
export interface BudgetCycleInput {
  schedule: { day: number; hour: number; minute: number; timezone: string };
  default_budget: number;
  user_ids: string[];
  overrides: { user_id: string; budget: number }[];
  revision: number;
  enabled: boolean;
}

/** 服务端保存的下一次执行策略；页面不能修改生效时间或已执行周期。 */
export interface BudgetCyclePolicy extends BudgetCycleInput {
  organization_id: string;
  effective_at: string;
  next_run_at: string;
  updated_at?: string;
}

/** 已授权周期快照；can_adjust 来自既有个人预算权限，不从财务角色或组织名称推断。 */
export interface BudgetCyclePeriod {
  id: string;
  organization_id: string;
  user_id: string;
  name: string;
  email: string;
  team_id: string;
  team_name: string;
  start_at: string;
  end_at: string;
  timezone?: string;
  base_budget: number;
  adjustment: number;
  total_budget: number;
  spend: number;
  requests?: number;
  prompt_tokens?: number;
  completion_tokens?: number;
  status: "active" | "blocked" | "closed" | "stopped";
  reason: string;
  revision: number;
  policy_revision?: number;
  can_adjust: boolean;
  can_release?: boolean;
}

/** 可纳入周期的授权成员；只包含识别信息，不携带登录凭据。 */
export interface BudgetCycleMember {
  id: string;
  name: string;
  email: string;
  team_id?: string;
}

/** 读取接口的权限裁剪视图；普通成员看不到策略与其他员工名单。 */
export interface BudgetCycleView {
  policy: BudgetCyclePolicy | null;
  can_manage: boolean;
  members: BudgetCycleMember[];
  periods: BudgetCyclePeriod[];
  warnings: string[];
}

/** 服务器校验诊断；可附成员编号供授权范围内的名称关联。 */
export interface BudgetCycleIssue {
  code: string;
  user_id?: string;
}
/** 无写入预览结果；生效边界由服务器计算，can_apply 不保证未来容量。 */
export interface BudgetCyclePreview {
  effective_at: string;
  next_end: string;
  members: {
    user_id: string;
    name: string;
    email: string;
    team_id: string;
    team_name: string;
    base_budget: number;
    current_budget: number | null;
    current_spend: number;
    budget_reset_day: number;
  }[];
  issues: BudgetCycleIssue[];
  warnings: string[];
  can_apply: boolean;
}

/** 当期调整命令；amount 是差额，revision 与幂等键在相同操作重试时保持不变。 */
export interface BudgetCycleAdjustment {
  amount: number;
  reason: string;
  idempotency_key: string;
  revision: number;
}
