package iam

import "time"

// QuotaApprovalStepRule 是组织可配置的有序审批节点；金额条件使用申请时冻结的总额或增量，所有金额为 USD。
type QuotaApprovalStepRule struct {
	ID           string  `json:"id"`
	Name         string  `json:"name"`
	Metric       string  `json:"metric"`
	When         string  `json:"when"`
	Threshold    float64 `json:"threshold"`
	ApproverType string  `json:"approver_type"`
	ApproverID   string  `json:"approver_id"`
}

// QuotaApprovalPolicyInput 是流程完整替换输入；Revision 防止旧页覆盖，通知开关不改变审批或预算结果。
type QuotaApprovalPolicyInput struct {
	Enabled              bool                    `json:"enabled"`
	NotificationsEnabled bool                    `json:"notifications_enabled"`
	Revision             int64                   `json:"revision"`
	Steps                []QuotaApprovalStepRule `json:"steps"`
}

// QuotaApprovalPolicy 保存组织当前流程；每次提交申请另存此规则快照，关闭只阻止新申请。
type QuotaApprovalPolicy struct {
	OrganizationID       string                  `xorm:"pk 'organization_id'" json:"organization_id"`
	Enabled              bool                    `json:"enabled"`
	NotificationsEnabled bool                    `xorm:"'notifications_enabled'" json:"notifications_enabled"`
	Revision             int64                   `json:"revision"`
	Steps                []QuotaApprovalStepRule `xorm:"json 'steps'" json:"steps"`
	UpdatedAt            time.Time               `xorm:"'updated_at'" json:"updated_at"`
}

// TableName 返回流程规则表名，供 xorm 持久化，无副作用。
func (QuotaApprovalPolicy) TableName() string { return "quota_approval_policies" }

// QuotaDelegationInput 是有界代理配置；不传递原审批人的权限，双方均须实时具备对应团队的审批权限。
type QuotaDelegationInput struct {
	PrincipalID string    `json:"principal_id"`
	DelegateID  string    `json:"delegate_id"`
	TeamIDs     []string  `json:"team_ids"`
	StartsAt    time.Time `json:"starts_at"`
	EndsAt      time.Time `json:"ends_at"`
	Enabled     bool      `json:"enabled"`
	Revision    int64     `json:"revision"`
}

// QuotaDelegation 保留代理历史；修改递增版本，关闭不删除曾经办理的证据。
type QuotaDelegation struct {
	ID             string    `xorm:"pk 'id'" json:"id"`
	OrganizationID string    `xorm:"'organization_id'" json:"organization_id"`
	PrincipalID    string    `xorm:"'principal_id'" json:"principal_id"`
	DelegateID     string    `xorm:"'delegate_id'" json:"delegate_id"`
	TeamIDs        []string  `xorm:"json 'team_ids'" json:"team_ids"`
	StartsAt       time.Time `xorm:"'starts_at'" json:"starts_at"`
	EndsAt         time.Time `xorm:"'ends_at'" json:"ends_at"`
	Enabled        bool      `json:"enabled"`
	Revision       int64     `json:"revision"`
	UpdatedAt      time.Time `xorm:"'updated_at'" json:"updated_at"`
	PrincipalName  string    `xorm:"-" json:"principal_name"`
	PrincipalEmail string    `xorm:"-" json:"principal_email"`
	DelegateName   string    `xorm:"-" json:"delegate_name"`
	DelegateEmail  string    `xorm:"-" json:"delegate_email"`
}

// TableName 返回代理表名，供 xorm 使用，无副作用。
func (QuotaDelegation) TableName() string { return "quota_approval_delegations" }

// QuotaApprovalContext 是当前会话可见的入口与候选；各布尔值仅用于呈现，写操作始终重新验权。
type QuotaApprovalContext struct {
	StartsAt     *time.Time           `json:"starts_at,omitempty"`
	Enabled      bool                 `json:"enabled"`
	CanConfigure bool                 `json:"can_configure"`
	CanDelegate  bool                 `json:"can_delegate"`
	CanReassign  bool                 `json:"can_reassign"`
	CanRequest   bool                 `json:"can_request"`
	Policy       *QuotaApprovalPolicy `json:"policy"`
	Permissions  []MonthlyGrant       `json:"permissions"`
	Members      []MonthlyMember      `json:"members"`
	Teams        []MonthlyTeam        `json:"teams"`
	Periods      []BudgetCyclePeriod  `json:"periods"`
}

// QuotaApprovalResolvedStep 保存提交时确定的人和处理事实；代理办理另记实际操作者及代理记录，不覆盖名义审批人。
type QuotaApprovalResolvedStep struct {
	ID            string     `json:"id"`
	Name          string     `json:"name"`
	ApproverType  string     `json:"approver_type"`
	ApproverID    string     `json:"approver_id"`
	ApproverName  string     `json:"approver_name"`
	ApproverEmail string     `json:"approver_email"`
	Status        string     `json:"status"`
	ActedBy       string     `json:"acted_by"`
	ActedName     string     `json:"acted_name"`
	DelegationID  string     `json:"delegation_id"`
	Reason        string     `json:"reason"`
	DecidedAt     *time.Time `json:"decided_at"`
}

// QuotaApprovalEvent 是追加审计事实；名字保存当时快照，改派保留前后人员及原因，不重新解释历史操作。
type QuotaApprovalEvent struct {
	Action     string    `json:"action"`
	ActorID    string    `json:"actor_id"`
	ActorName  string    `json:"actor_name"`
	Reason     string    `json:"reason"`
	CreatedAt  time.Time `json:"created_at"`
	StepID     string    `json:"step_id"`
	FromUserID string    `json:"from_user_id"`
	ToUserID   string    `json:"to_user_id"`
}

// QuotaApprovalRequest 是当期目标额度申请；审批和周期调整同事务提交，失败原因与当前可执行操作明确区分。
type QuotaApprovalRequest struct {
	ID             string                      `xorm:"pk 'id'" json:"id"`
	OrganizationID string                      `xorm:"'organization_id'" json:"organization_id"`
	PeriodID       string                      `xorm:"'period_id'" json:"period_id"`
	UserID         string                      `xorm:"'user_id'" json:"user_id"`
	Name           string                      `json:"name"`
	Email          string                      `json:"email"`
	TeamID         string                      `xorm:"'team_id'" json:"team_id"`
	TeamName       string                      `xorm:"'team_name'" json:"team_name"`
	PeriodStart    time.Time                   `xorm:"'period_start'" json:"period_start"`
	PeriodEnd      time.Time                   `xorm:"'period_end'" json:"period_end"`
	OriginalBudget float64                     `xorm:"'original_budget'" json:"original_budget"`
	TargetBudget   float64                     `xorm:"'target_budget'" json:"target_budget"`
	Reason         string                      `json:"reason"`
	PolicyRevision int64                       `xorm:"'policy_revision'" json:"policy_revision"`
	PolicySnapshot QuotaApprovalPolicy         `xorm:"json 'policy_snapshot'" json:"policy_snapshot"`
	PeriodRevision int64                       `xorm:"'period_revision'" json:"period_revision"`
	Status         string                      `json:"status"`
	Revision       int64                       `json:"revision"`
	CurrentStep    int                         `xorm:"'current_step'" json:"current_step"`
	Steps          []QuotaApprovalResolvedStep `xorm:"json 'steps'" json:"steps"`
	History        []QuotaApprovalEvent        `xorm:"json 'history'" json:"history"`
	FailureCode    string                      `xorm:"'failure_code'" json:"failure_code"`
	CreatedAt      time.Time                   `xorm:"'created_at'" json:"created_at"`
	UpdatedAt      time.Time                   `xorm:"'updated_at'" json:"updated_at"`
	Permissions    []string                    `xorm:"-" json:"permissions"`
}

// TableName 返回申请事实表名，供 xorm 持久化，无副作用。
func (QuotaApprovalRequest) TableName() string { return "quota_approval_requests" }

// QuotaApprovalRequestInput 仅申请本人当前周期；目标总额必须高于冻结原额度，幂等键用于安全重试。
type QuotaApprovalRequestInput struct {
	PeriodID       string  `json:"period_id"`
	PeriodRevision int64   `json:"period_revision"`
	TargetBudget   float64 `json:"target_budget"`
	Reason         string  `json:"reason"`
	IdempotencyKey string  `json:"idempotency_key"`
}

// QuotaApprovalCommandInput 是撤回与失败重试命令；版本、原因与幂等键均为必填。
type QuotaApprovalCommandInput struct {
	Revision       int64  `json:"revision"`
	IdempotencyKey string `json:"idempotency_key"`
	Reason         string `json:"reason"`
}

// QuotaApprovalDecisionInput 表示批准或拒绝；拒绝必须填写原因，批准可不写说明。
type QuotaApprovalDecisionInput struct {
	Revision       int64  `json:"revision"`
	IdempotencyKey string `json:"idempotency_key"`
	Decision       string `json:"decision"`
	Reason         string `json:"reason"`
}

// QuotaApprovalReassignInput 只改变待办节点；完成节点和历史审批不被覆写。
type QuotaApprovalReassignInput struct {
	Revision       int64  `json:"revision"`
	IdempotencyKey string `json:"idempotency_key"`
	Reason         string `json:"reason"`
	ApproverID     string `json:"approver_id"`
}
