package iam

import "time"

// BudgetCycleOverride 指定成员的周期基础额度；仅覆盖组织默认金额，不改变上级预算模式。
type BudgetCycleOverride struct {
	UserID string  `json:"user_id"`
	Budget float64 `json:"budget"`
}

// BudgetCycleInput 是组织管理员保存的完整规则；Revision 防止覆盖，显式名单最多1000人，金额单位USD。
// FromForms 允许仅建日历，名单从已发布表单按期读取。FinishPublished 明确要求完成已发布期后停用。
type BudgetCycleInput struct {
	// 手工期次只接收一段绝对时间，名单和金额由已发布的关联表单提供。
	AddWindow       bool                  `json:"add_window,omitempty"`
	ReplaceEnd      *time.Time            `json:"replace_end,omitempty"`
	ReplaceStart    *time.Time            `json:"replace_start,omitempty"`
	ManualStart     *time.Time            `json:"manual_start,omitempty"`
	ManualEnd       *time.Time            `json:"manual_end,omitempty"`
	FromForms       bool                  `json:"from_forms,omitempty"`
	FinishPublished bool                  `json:"finish_published,omitempty"`
	Schedule        BudgetCycleSchedule   `json:"schedule"`
	DefaultBudget   float64               `json:"default_budget"`
	UserIDs         []string              `json:"user_ids"`
	Overrides       []BudgetCycleOverride `json:"overrides"`
	Revision        int64                 `json:"revision"`
	Enabled         bool                  `json:"enabled"`
}

// BudgetCyclePolicy 保存组织下一次执行的规则及服务器确定的生效边界；编辑不改写已存在的周期。
type BudgetCyclePolicy struct {
	// ManualEnd 与 EffectiveAt 确定本次起止。执行后 NextRunAt 移至此截止点，仅做关账。
	ManualEnd      *time.Time            `xorm:"'manual_end'" json:"manual_end,omitempty"`
	StopAfter      *time.Time            `xorm:"'stop_after'" json:"stop_after,omitempty"`
	OrganizationID string                `xorm:"pk 'organization_id'" json:"organization_id"`
	Schedule       BudgetCycleSchedule   `xorm:"json 'schedule'" json:"schedule"`
	DefaultBudget  float64               `xorm:"'default_budget'" json:"default_budget"`
	UserIDs        []string              `xorm:"json 'user_ids'" json:"user_ids"`
	Overrides      []BudgetCycleOverride `xorm:"json 'overrides'" json:"overrides"`
	Revision       int64                 `json:"revision"`
	Enabled        bool                  `json:"enabled"`
	EffectiveAt    time.Time             `xorm:"'effective_at'" json:"effective_at"`
	NextRunAt      time.Time             `xorm:"'next_run_at'" json:"next_run_at"`
	UpdatedAt      time.Time             `xorm:"'updated_at'" json:"updated_at"`
	LastAttemptAt  *time.Time            `xorm:"'last_attempt_at'" json:"-"`
}

// TableName 返回组织周期规则表名，供xorm持久化使用，无副作用。
func (BudgetCyclePolicy) TableName() string { return "budget_cycle_policies" }

// budgetCycleEnrollment 固定个人额度托管的唯一组织；移出团队或停止规则不删除此记录，防止恢复旧额度绕过限制。
type budgetCycleEnrollment struct {
	UserID         string    `xorm:"pk 'user_id'"`
	OrganizationID string    `xorm:"'organization_id'"`
	StartsAt       time.Time `xorm:"'starts_at'"`
	Status         string
}

// TableName 返回唯一成员托管表名，供xorm读取和写入使用，无副作用。
func (budgetCycleEnrollment) TableName() string { return "budget_cycle_enrollments" }

// BudgetCyclePeriod 保存不可变的人员、归属和起止快照；金额调整另有追加记录，Spend 按账单的实际分摊汇总，Automatic 区分同期历史手工单。
// Status为active/blocked/closed/stopped；CanAdjust由实时既有个人预算权限计算，不是持久授权。
type BudgetCyclePeriod struct {
	CreditRef        string    `xorm:"'credit_ref'" json:"-"` // 方案编号或直发流水，空值保留旧期次分组。
	Automatic        bool      `xorm:"'automatic'" json:"automatic,omitempty"`
	ID               string    `xorm:"pk 'id'" json:"id"`
	OrganizationID   string    `xorm:"'organization_id'" json:"organization_id"`
	UserID           string    `xorm:"'user_id'" json:"user_id"`
	Name             string    `json:"name"`
	Email            string    `json:"email"`
	TeamID           string    `xorm:"'team_id'" json:"team_id"`
	TeamName         string    `xorm:"'team_name'" json:"team_name"`
	Timezone         string    `json:"timezone"`
	StartAt          time.Time `xorm:"'start_at'" json:"start_at"`
	EndAt            time.Time `xorm:"'end_at'" json:"end_at"`
	BaseBudget       float64   `xorm:"'base_budget'" json:"base_budget"`
	Adjustment       float64   `json:"adjustment"`
	PolicyRevision   int64     `xorm:"'policy_revision'" json:"policy_revision"`
	Revision         int64     `json:"revision"`
	Status           string    `json:"status"`
	Reason           string    `json:"reason"`
	TotalBudget      float64   `xorm:"-" json:"total_budget"`
	Spend            float64   `xorm:"-" json:"spend"`
	Requests         int64     `xorm:"-" json:"requests"`
	PromptTokens     int64     `xorm:"-" json:"prompt_tokens"`
	CompletionTokens int64     `xorm:"-" json:"completion_tokens"`
	CanAdjust        bool      `xorm:"-" json:"can_adjust"`
	CanRelease       bool      `xorm:"-" json:"can_release"`
}

// BudgetCycleReleaseInput 显式指定退出托管后的累计总额度及原因；不代表新增可用额度，不清除旧消费。
type BudgetCycleReleaseInput struct {
	MaxBudget float64 `json:"max_budget"`
	Reason    string  `json:"reason"`
}

// TableName 返回成员周期台账表名，供xorm持久化使用，无副作用。
func (BudgetCyclePeriod) TableName() string { return "budget_cycle_periods" }

// BudgetCycleAdjustmentInput 是一次当期额度差额命令；相同幂等键必须重发相同载荷，Revision为已读周期版本。
type BudgetCycleAdjustmentInput struct {
	Amount         float64 `json:"amount"`
	Reason         string  `json:"reason"`
	IdempotencyKey string  `json:"idempotency_key"`
	Revision       int64   `json:"revision"`
}

// budgetCycleAdjustment 保存不可变调整事实；唯一组织幂等键避免网络重试重复提额，不改写历史消费。
type budgetCycleAdjustment struct {
	ID               string `xorm:"pk 'id'"`
	OrganizationID   string `xorm:"'organization_id'"`
	PeriodID         string `xorm:"'period_id'"`
	IdempotencyKey   string `xorm:"'idempotency_key'"`
	Amount           float64
	Reason           string
	ActorID          string    `xorm:"'actor_id'"`
	ExpectedRevision int64     `xorm:"'expected_revision'"`
	CreatedAt        time.Time `xorm:"'created_at'"`
}

// TableName 返回调整事实表名，供xorm读取和写入使用，无副作用。
func (budgetCycleAdjustment) TableName() string { return "budget_cycle_adjustments" }

// BudgetCycleIssue 返回无需猜测的配置/执行诊断；Code用于i18n，UserID仅在获授权的管理预览返回。
type BudgetCycleIssue struct {
	Code   string `json:"code"`
	UserID string `json:"user_id,omitempty"`
}

// BudgetCyclePreviewMember 展示变更前后的金额、归属及旧独立刷新冲突；只返回显式目标成员。
type BudgetCyclePreviewMember struct {
	UserID         string   `json:"user_id"`
	Name           string   `json:"name"`
	Email          string   `json:"email"`
	TeamID         string   `json:"team_id"`
	TeamName       string   `json:"team_name"`
	BaseBudget     float64  `json:"base_budget"`
	CurrentBudget  *float64 `json:"current_budget"`
	CurrentSpend   float64  `json:"current_spend"`
	BudgetResetDay int      `json:"budget_reset_day"`
}

// BudgetCyclePreview 是同一事务快照下的下一次执行估算；CanApply不是未来授权或余额保证，执行时重新校验。
type BudgetCyclePreview struct {
	Published   []string                   `json:"published,omitempty"`
	StopAfter   *time.Time                 `json:"stop_after,omitempty"`
	Capacity    []CycleCapacity            `json:"capacity,omitempty"`
	EffectiveAt time.Time                  `json:"effective_at"`
	NextEnd     time.Time                  `json:"next_end"`
	Members     []BudgetCyclePreviewMember `json:"members"`
	Issues      []BudgetCycleIssue         `json:"issues"`
	Warnings    []string                   `json:"warnings"`
	CanApply    bool                       `json:"can_apply"`
}

// BudgetCycleView 是页面初始化响应；非组织管理员不返回政策名单和金额覆盖配置，成员只看到授权周期。
type BudgetCycleView struct {
	StartsAt      *time.Time          `json:"starts_at,omitempty"`
	LimitTeams    []LimitTeam         `json:"limit_teams,omitempty"`
	LimitRequests []TeamLimitRequest  `json:"limit_requests,omitempty"`
	RequestTeams  []string            `json:"request_teams,omitempty"`
	Policy        *BudgetCyclePolicy  `json:"policy"`
	CanManage     bool                `json:"can_manage"`
	Members       []MonthlyMember     `json:"members"`
	Periods       []BudgetCyclePeriod `json:"periods"`
	Warnings      []string            `json:"warnings"`
}
