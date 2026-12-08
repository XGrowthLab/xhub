import type { QuotaContext, QuotaPolicy, QuotaRequest, QuotaDelegation } from "@/components/quota_approvals/types";
import { period } from "./budgetCycleFixtures";

/** 构造完整规则快照；参数覆盖测试边界，每次返回独立引用，无真实后台副作用。 */
export function approvalPolicy(patch: Partial<QuotaPolicy> = {}): QuotaPolicy {
  return {
    organization_id: "org",
    enabled: true,
    notifications_enabled: true,
    revision: 2,
    steps: [
      {
        id: "step1",
        name: "Department review",
        metric: "total",
        when: "always",
        threshold: 0,
        approver_type: "user",
        approver_id: "reviewer",
      },
    ],
    ...patch,
  };
}
/** 构造授权上下文；默认所有管理能力明确为真，权限裁剪场景需显式覆盖相应布尔值。 */
export function approvalContext(patch: Partial<QuotaContext> = {}): QuotaContext {
  return {
    enabled: true,
    can_configure: true,
    can_delegate: true,
    can_reassign: true,
    can_request: true,
    policy: approvalPolicy(),
    permissions: [{ action: "quota.delegate", team_ids: [] }],
    members: [
      { id: "reviewer", name: "Reviewer", email: "reviewer@example.com" },
      { id: "delegate", name: "Delegate", email: "delegate@example.com" },
      { id: "u1", name: "员工 Alpha", email: "alpha@example.com" },
    ],
    teams: [{ id: "team", name: "Engineering" }],
    periods: [period()],
    ...patch,
  };
}
/** 构造一条待审批申请；原始中文原因用于检验语言切换不改变用户输入，测试只模拟HTTP。 */
export function approvalRequest(patch: Partial<QuotaRequest> = {}): QuotaRequest {
  return {
    id: "request1",
    organization_id: "org",
    period_id: "p1",
    user_id: "u1",
    name: "员工 Alpha",
    email: "alpha@example.com",
    team_id: "team",
    team_name: "Engineering",
    period_start: "2099-01-15T01:30:00Z",
    period_end: "2099-02-15T01:30:00Z",
    original_budget: 100,
    target_budget: 200,
    reason: "项目需要额度",
    policy_revision: 2,
    policy_snapshot: approvalPolicy(),
    period_revision: 1,
    status: "pending",
    revision: 1,
    current_step: 0,
    steps: [
      {
        id: "step1",
        name: "Department review",
        approver_type: "user",
        approver_id: "reviewer",
        approver_name: "Reviewer",
        approver_email: "reviewer@example.com",
        status: "pending",
        acted_by: "",
        acted_name: "",
        delegation_id: "",
        reason: "",
        decided_at: null,
      },
    ],
    history: [
      {
        action: "submitted",
        actor_id: "u1",
        actor_name: "员工 Alpha",
        reason: "项目需要额度",
        created_at: "2099-01-16T00:00:00Z",
        step_id: "",
        from_user_id: "",
        to_user_id: "",
      },
    ],
    failure_code: "",
    created_at: "2099-01-16T00:00:00Z",
    updated_at: "2099-01-16T00:00:00Z",
    permissions: ["withdraw"],
    ...patch,
  };
}
/** 构造有限期代理；返回身份名称和UTC时间，测试后不需要清理真实数据库。 */
export function approvalDelegation(patch: Partial<QuotaDelegation> = {}): QuotaDelegation {
  return {
    id: "delegation1",
    organization_id: "org",
    principal_id: "reviewer",
    delegate_id: "delegate",
    principal_name: "Reviewer",
    principal_email: "reviewer@example.com",
    delegate_name: "Delegate",
    delegate_email: "delegate@example.com",
    team_ids: ["team"],
    starts_at: "2099-01-01T00:00:00Z",
    ends_at: "2099-02-01T00:00:00Z",
    enabled: true,
    revision: 1,
    ...patch,
  };
}
