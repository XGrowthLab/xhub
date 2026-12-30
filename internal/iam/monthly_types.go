package iam

import (
	"fmt"
	"time"
)

// MonthlyError 通过稳定的错误码和字段供上层处理。仅在有权预览或提交申请时附带路径诊断，
// 不把姓名、流程名称写入通用序列化或错误日志，由月度 HTTP 接口显式输出给申请人。
type MonthlyError struct {
	ReviewPath *ReviewPathProblems `json:"-"`
	Code       string              `json:"code"`
	Field      string              `json:"field,omitempty"`
}

// Error 实现 error 接口；返回机器可识别的错误码和字段，供日志和上层错误映射，无副作用。
func (e *MonthlyError) Error() string { return fmt.Sprintf("%s: %s", e.Code, e.Field) }

// MonthlyOption 分开记录网关与报销上限，只有联动表单经管理员确认才将网关金额写到指定周期。
type MonthlyOption struct {
	Note              string   `json:"note,omitempty"`
	ReimbursementText string   `json:"reimbursement_text,omitempty"`
	PoolUSD           *float64 `json:"pool_usd,omitempty"`
	Reimbursement     *float64 `json:"reimbursement_usd,omitempty"`
	ID                string   `json:"id"`
	Label             string   `json:"label"`
	AmountUSD         *float64 `json:"amount_usd"`
}

// MonthlyGrant 把一个动作与自己的团队范围绑定；空 TeamIDs 表示该动作的整个组织范围。
type MonthlyGrant struct {
	Action  string   `json:"action"`
	TeamIDs []string `json:"team_ids"`
}

// MonthlyFormInput 是新建或修改草稿的完整输入；所有时间为绝对时刻，Timezone 用于解释展示月份。
type MonthlyFormInput struct {
	DirectWindow      bool                     `json:"direct_window,omitempty"`       // 仅管理员可在旧版方案内直接指定时间，不修改其他方案的日期。
	CustomWindow      bool                     `json:"custom_window,omitempty"`       // 明确选择自定义起止时才接受客户端提供的时间，兼容旧月份选择器。
	AllowChange       bool                     `json:"allow_change,omitempty"`        // 仅适用于截止后的申请，填报期内直接修改答卷。
	AllowZeroIncrease bool                     `json:"allow_zero_increase,omitempty"` // 依据本人选项配置的额度判断，余额用完不属于零额度选项。
	QuotaMonth        string                   `json:"quota_month,omitempty"`         // 选择自然月后由服务端计算实际发放和到期时间。
	BundleID          string                   `json:"bundle_id,omitempty"`           // 仅复用时传入，验证选项快照来源，不在已发布表单建立依赖。
	PlanID            string                   `json:"plan_id,omitempty"`
	DraftUntil        *time.Time               `json:"draft_until,omitempty"`
	Approvals         map[string]DraftApproval `json:"approvals,omitempty"`
	Studio            bool                     `json:"studio"`
	Linked            bool                     `json:"linked"`
	Title             string                   `json:"title"`
	Description       string                   `json:"description"`
	Month             string                   `json:"month"`
	Timezone          string                   `json:"timezone"`
	OpensAt           time.Time                `json:"opens_at"`
	ClosesAt          time.Time                `json:"closes_at"`
	PeriodStart       time.Time                `json:"period_start"`
	PeriodEnd         time.Time                `json:"period_end"`
	Options           []MonthlyOption          `json:"options"`
	DefaultOptionID   string                   `json:"default_option_id"`
	TeamIDs           []string                 `json:"team_ids"`
	UserIDs           []string                 `json:"user_ids"`
	Revision          int64                    `json:"revision"`
}

// MonthlyForm 保存草稿或已发布周期的不可变题目配置；Revision 防止旧页面覆盖草稿。
// MonthlyClash 只向有发布权限的草稿经办人提示其授权范围内的冲突，不显示对方完整名单。
type MonthlyClash struct {
	Member string `json:"member"`
	Form   string `json:"form,omitempty"`
}
type MonthlyForm struct {
	PlanScoped        bool            `xorm:"'plan_scoped'" json:"plan_scoped,omitempty"` // 新方案的额外额度仅允许本团队本次发放名单使用。
	CustomWindow      bool            `xorm:"'custom_window'" json:"custom_window,omitempty"`
	AllowChange       bool            `xorm:"'allow_change'" json:"allow_change,omitempty"`
	AllowZeroIncrease bool            `xorm:"'allow_zero_increase'" json:"allow_zero_increase,omitempty"`
	QuotaMonth        string          `xorm:"'quota_month'" json:"quota_month,omitempty"`
	AutoPublisher     string          `xorm:"'auto_publisher'" json:"-"`
	Automatic         bool            `xorm:"-" json:"automatic,omitempty"`
	AudienceKey       string          `xorm:"-" json:"audience_key,omitempty"` // 发布预览的成员、团队快照标识，仅发给可发布的草稿读取者。
	Preview           []MonthlyMember `xorm:"-" json:"preview,omitempty"`
	Clashes           []MonthlyClash  `xorm:"-" json:"clashes,omitempty"`
	Studio            bool            `json:"studio"`
	TemplateID        string          `xorm:"'template_id'" json:"template_id,omitempty"`
	ChangeUntil       *time.Time      `xorm:"'change_until'" json:"change_until,omitempty"`
	Voided            bool            `json:"voided"`
	Linked            bool            `json:"linked"`
	ID                string          `xorm:"pk 'id'" json:"id"`
	OrganizationID    string          `xorm:"'organization_id'" json:"organization_id"`
	Title             string          `json:"title"`
	Description       string          `json:"description"`
	Month             string          `json:"month"`
	Timezone          string          `json:"timezone"`
	OpensAt           time.Time       `xorm:"'opens_at'" json:"opens_at"`
	ClosesAt          time.Time       `xorm:"'closes_at'" json:"closes_at"`
	PeriodStart       time.Time       `xorm:"'period_start'" json:"period_start"`
	PeriodEnd         time.Time       `xorm:"'period_end'" json:"period_end"`
	Options           []MonthlyOption `xorm:"json 'options'" json:"options"`
	DefaultOptionID   string          `xorm:"'default_option_id'" json:"default_option_id"`
	TeamIDs           []string        `xorm:"json 'team_ids'" json:"team_ids"`
	UserIDs           []string        `xorm:"json 'user_ids'" json:"user_ids"`
	Status            string          `json:"status"`
	Revision          int64           `json:"revision"`
	PublishedAt       *time.Time      `xorm:"'published_at'" json:"published_at"`
	CreatedAt         time.Time       `xorm:"created 'created_at'" json:"created_at"`
	UpdatedAt         time.Time       `xorm:"updated 'updated_at'" json:"updated_at"`
	State             string          `xorm:"-" json:"state"`
	ParticipantCount  int             `xorm:"-" json:"participant_count"`
	AudienceLimited   bool            `xorm:"-" json:"audience_limited"`
	MyEntry           *MonthlyEntry   `xorm:"-" json:"my_entry"`
	Permissions       []string        `xorm:"-" json:"permissions"`
}

// TableName 返回月度表单表名；由 xorm 查询和写入调用，无参数、无副作用。
func (MonthlyForm) TableName() string { return "monthly_forms" }

// MonthlyEntry 保存发布时的员工身份及最终答卷；未填记录仍存在，OptionID 为空时采用表单默认选项。
type MonthlyEntry struct {
	OriginalOption    string     `xorm:"'original_option'" json:"original_option,omitempty"`
	AppliedOptionID   string     `xorm:"-" json:"applied_option_id,omitempty"`
	Verified          bool       `json:"verified"`
	FormID            string     `xorm:"pk 'form_id'" json:"form_id"`
	UserID            string     `xorm:"pk 'user_id'" json:"user_id"`
	Name              string     `json:"name"`
	Email             string     `json:"email"`
	TeamID            string     `xorm:"'team_id'" json:"team_id"`
	TeamName          string     `xorm:"'team_name'" json:"team_name"`
	OptionID          string     `xorm:"'option_id'" json:"option_id"`
	Source            string     `json:"source"`
	Reason            string     `json:"reason"`
	Revision          int64      `json:"revision"`
	UpdatedBy         string     `xorm:"'updated_by'" json:"updated_by"`
	UpdatedAt         *time.Time `xorm:"'updated_at'" json:"updated_at"`
	CanSubmit         bool       `xorm:"-" json:"can_submit"`
	CanSupplement     bool       `xorm:"-" json:"can_supplement"`
	EffectiveOptionID string     `xorm:"-" json:"effective_option_id"`
	OptionLabel       string     `xorm:"-" json:"option_label"`
	AmountUSD         *float64   `xorm:"-" json:"amount_usd"`
}

// TableName 返回参与者快照表名；由 xorm 使用，无参数、无副作用。
func (MonthlyEntry) TableName() string { return "monthly_entries" }

// MonthlyRole 是组织自定义角色，权限目录仅包含本期能力，不授予旧平台权限。
type MonthlyRole struct {
	MemberExpiry   map[string]*time.Time `xorm:"-" json:"member_expiry,omitempty"`
	ExpiresAt      *time.Time            `xorm:"'expires_at'" json:"expires_at,omitempty"`
	ID             string                `xorm:"pk 'id'" json:"id"`
	OrganizationID string                `xorm:"'organization_id'" json:"organization_id"`
	Name           string                `json:"name"`
	Grants         []MonthlyGrant        `xorm:"json 'grants'" json:"grants"`
	Revision       int64                 `json:"revision"`
	CreatedAt      time.Time             `xorm:"created 'created_at'" json:"created_at"`
	UpdatedAt      time.Time             `xorm:"updated 'updated_at'" json:"updated_at"`
	UserIDs        []string              `xorm:"-" json:"user_ids"`
}

// TableName 返回组织业务角色表名；由 xorm 使用，无参数、无副作用。
func (MonthlyRole) TableName() string { return "monthly_roles" }

// MonthlyRoleInput 是角色完整保存输入，Revision 为创建时零、修改时的已读版本。
type MonthlyRoleInput struct {
	ExpiresAt *time.Time     `xorm:"'expires_at'" json:"expires_at,omitempty"`
	Name      string         `json:"name"`
	Grants    []MonthlyGrant `json:"grants"`
	Revision  int64          `json:"revision"`
}

// MonthlyTeam 是权限内可选团队，不携带模型或预算信息。
type MonthlyTeam struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// MonthlyMember 是仅角色管理员可见的成员选择项，不暴露认证或密钥数据。
type MonthlyMember struct {
	ID     string `xorm:"'id'" json:"id"`
	Name   string `json:"name"`
	Email  string `json:"email"`
	TeamID string `xorm:"'team_id'" json:"team_id"`
}

// MonthlyOrganizationContext 提供组织入口和按动作绑定的权限范围，供页面裁剪按钮与候选项。
type MonthlyOrganizationContext struct {
	MonthlyCredits bool            `json:"monthly_credits,omitempty"` // 来自本组织的实际账务模式，供页面区分旧排期与自然月。
	ID             string          `json:"id"`
	Name           string          `json:"name"`
	Permissions    []MonthlyGrant  `json:"permissions"`
	CanManageRoles bool            `json:"can_manage_roles"`
	Teams          []MonthlyTeam   `json:"teams"`
	Members        []MonthlyMember `json:"members,omitempty"`
}

// MonthlyContext 是已登录用户可访问的组织集合；具体操作仍须实时重新授权。
type MonthlyContext struct {
	Organizations []MonthlyOrganizationContext `json:"organizations"`
}

// MonthlyExportRow 是导出快照的一行，身份和答卷沿用发布时快照，自然月用量按扣款来源统计，历史报表保留调用时归属。
type MonthlyExportRow struct {
	Change        string         `json:"change,omitempty"`
	OriginalLabel string         `json:"original_label,omitempty"`
	ReimburseNote string         `json:"reimburse_note,omitempty"`
	Reimbursement *float64       `json:"reimbursement_usd,omitempty"`
	Executed      *MonthlyOption `json:"executed,omitempty"`
	AppliedAt     *time.Time     `json:"applied_at,omitempty"`
	MonthlyEntry
	UsageTeamID      string  `json:"usage_team_id,omitempty"`
	UsageTeamName    string  `json:"usage_team_name,omitempty"`
	Requests         int64   `json:"requests"`
	PromptTokens     int64   `json:"prompt_tokens"`
	CompletionTokens int64   `json:"completion_tokens"`
	CostUSD          float64 `json:"cost_usd"`
}

// MonthlyExport 是不可变的导出结果；Version 在同一表单内递增，不保存 XLSX 二进制。
type MonthlyExport struct {
	// CycleReport只在用量表附带授权范围内的周期额度与调整；nil兼容尚未启用周期或历史第一阶段快照。
	CycleReport    *BudgetCycleReport `json:"cycle_report,omitempty"`
	Form           MonthlyForm        `json:"form"`
	ID             string             `json:"id"`
	FormID         string             `json:"form_id"`
	OrganizationID string             `json:"organization_id"`
	Kind           string             `json:"kind"`
	Version        int64              `json:"version"`
	CreatedAt      time.Time          `json:"created_at"`
	PeriodStart    time.Time          `json:"period_start"`
	PeriodEnd      time.Time          `json:"period_end"`
	Rows           []MonthlyExportRow `json:"rows"`
}
