package iam

import (
	"math"
	"time"

	"xorm.io/xorm"
)

// PlanBalance 是本团队一份已发布方案的有效余额，不包含个人身份。
// Held 仅用于团队核对，Available 已扣除该数额，Unused 只统计成员未消费的部分。
type PlanBalance struct {
	Form      string    `json:"form" xorm:"'form'"`
	Title     string    `json:"title"`
	Start     time.Time `json:"start" xorm:"'begins'"`
	End       time.Time `json:"end" xorm:"'ends'"`
	Incoming  float64   `json:"incoming"`
	Assigned  float64   `json:"assigned"`
	Used      float64   `json:"used"`
	Unused    float64   `json:"unused"`
	Held      float64   `json:"held"`
	Available float64   `json:"available" xorm:"-"`
}

// creditPools 供团队总览、成员余额和所有写入前的复核读取。指定组织、团队与业务时间，
// 一次汇总当前所有有效方案，空表单代表未按方案划分的存量及直发。先聚合在审申请，避免多人时重复扣减。
// 已消费属于已分配，不能重复减少可分配额。上游成员权限单独检查，查询失败不得用零替代。
func creditPools(s *xorm.Session, org, team string, now time.Time) ([]PlanBalance, error) {
	var plans []PlanBalance
	err := s.SQL(`WITH funding AS (
		SELECT CASE WHEN f.plan_scoped THEN f.id ELSE '' END AS form,
			CASE WHEN f.plan_scoped THEN f.title ELSE '' END AS title,
			CASE WHEN f.plan_scoped THEN f.period_start ELSE i.starts END AS begins, i.ends,
			i.team_amount, i.personal, coalesce(p.consumed,0) AS spent
		FROM monthly_credit_issues i
		LEFT JOIN monthly_forms f ON f.organization_id=i.org AND f.id=i.form_id
		LEFT JOIN budget_cycle_periods p ON p.id=i.period_id
		WHERE i.org=? AND i.team=? AND i.state='applied' AND i.starts<=? AND i.ends>?
	), holds AS (
		SELECT form_id, sum((payload->>'delta')::numeric) AS held FROM cycle_tickets
		WHERE org=? AND team=? AND kind='increase' AND state='pending'
			AND start_at<=? AND end_at>? GROUP BY form_id
	)
	SELECT a.form, max(a.title) AS title, min(a.begins) AS begins, min(a.ends) AS ends,
		sum(a.team_amount) AS incoming, sum(a.personal) AS assigned, sum(a.spent) AS used,
		sum(greatest(a.personal-a.spent,0)) AS unused, coalesce(max(h.held),0) AS held
	FROM funding a LEFT JOIN holds h ON h.form_id=a.form GROUP BY a.form
	ORDER BY ends, a.form`, org, team, now, now, org, team, now, now).Find(&plans)
	if err != nil {
		return nil, err
	}
	for i := range plans {
		p := &plans[i]
		p.Available = math.Max(0, p.Incoming-p.Assigned-p.Held)
	}
	return plans, nil
}

// selectCreditPool 把团队总览收窄到实际申请的方案。空编号仅能使用未绑定方案的余额；
// 未发放、已结束、跨团队和无效编号统一拒绝，绝不回退到团队总余额。不修改输入。
func selectCreditPool(pool CyclePool, form string) (CyclePool, error) {
	if pool.Mode != "monthly" {
		return CyclePool{}, monthlyError("budget_cycle_not_ready", "team")
	}
	if form == "" {
		pool.Available = pool.Unscoped
		return pool, nil
	}
	for _, plan := range pool.Plans {
		if plan.Form == form {
			pool.Available = plan.Available
			pool.Start, pool.End = plan.Start, plan.End
			return pool, nil
		}
	}
	return CyclePool{}, monthlyError("budget_cycle_not_ready", "form")
}

// planRaiseAllowed 校验个人提额指向同一次已到账方案。输入冻结表单、当期选项和个人期次，
// 返回是否允许在本方案申请；零额度开关只检查选项配置，不检查消费后的余额。
func planRaiseAllowed(f *MonthlyForm, option MonthlyOption, p *BudgetCyclePeriod) bool {
	return f.PlanScoped && p.CreditRef == f.ID && option.AmountUSD != nil &&
		(*option.AmountUSD > 0 || *option.AmountUSD == 0 && f.AllowZeroIncrease) &&
		p.StartAt.Equal(f.PeriodStart) && p.EndAt.Equal(f.PeriodEnd)
}

// memberCreditPlan 由申请预览、提交和终审调用，按当前成员与已发放来源重新校验资格。
// 只返回本人当前团队的有效选项，已转组、未入选或零额未授权时不透露余额。
func memberCreditPlan(s *xorm.Session, org, team, form, user string, now time.Time) (*MonthlyForm, *monthlyAward, error) {
	f, aw, p, _, err := activeAward(s, org, form, user, now)
	if err != nil {
		return nil, nil, err
	}
	if team != p.TeamID || !planRaiseAllowed(f, benefitOption(f, aw.OptionID), p) {
		return nil, nil, monthlyError("monthly_forbidden", "award")
	}
	return f, aw, nil
}

// commonRaiseAllowed 供个人额度入口、申请和终审统一判定未指定表单的提额资格。
// 只参加了定向方案的员工必须指定来源，不能省略表单绕过零额度开关。没有定向方案的原用户，
// 或同时持有本团队独立通用额度的用户，仍可使用原通用入口。查询仅检查本人有效记账，不依赖剩余用量。
func commonRaiseAllowed(s *xorm.Session, org, team, user string, now time.Time) (bool, error) {
	var allowed bool
	_, err := s.SQL(`SELECT count(*) FILTER (WHERE f.plan_scoped AND i.kind='plan')=0 OR
		count(*) FILTER (WHERE NOT coalesce(f.plan_scoped,false) AND i.personal>0)>0
		FROM monthly_credit_issues i LEFT JOIN monthly_forms f ON f.organization_id=i.org AND f.id=i.form_id
		WHERE i.org=? AND i.team=? AND i.member=? AND i.state='applied' AND i.starts<=? AND i.ends>?`, org, team, user, now, now).Get(&allowed)
	return allowed, err
}

// teamSeatAllowed 供月度审批路径校验和投票共用，输入当前权限与目标申请，返回在任负责人是否可办理本人席位。
// 两个内部动作只由团队身份产生。排除后台管理员的全权匹配，让其仍经过原有的席位和代理校验。
func teamSeatAllowed(a *monthlyAccess, t *CycleTicket) bool {
	if a.Admin || !a.Monthly || !t.Payload.Monthly || a.OrganizationID != t.Org || t.Team == "" {
		return false
	}
	switch t.Kind {
	case "increase":
		return a.allows("quota.increase.review", t.Team)
	case "change":
		return a.allows("quota.change.review", t.Team)
	default:
		return false
	}
}

// creditReviewAllowed 供模板解析、可见性和投票检查当前用户对目标申请的审批资格。
// 返回显式授权或本团队负责人资格，实际办理仍需匹配当前审批席位和自审规则。
func creditReviewAllowed(a *monthlyAccess, t *CycleTicket) bool {
	return a.allows("quota.review", t.Team) || teamSeatAllowed(a, t)
}

// checkTicketReviewer 在模板解析与改派时读取最新身份。输入当前事务、目标申请及候选人，
// 返回当前账号是否有对应权限；非成员、跨组织和被停用人员保留原错误。
func checkTicketReviewer(s *xorm.Session, t *CycleTicket, user string) error {
	access, err := monthlyAccessFor(s, Actor{Kind: "session", ID: user}, t.Org)
	if err != nil {
		return err
	}
	if !creditReviewAllowed(access, t) {
		return monthlyError("monthly_forbidden", "quota.review")
	}
	return nil
}

// changeEnabled 为流程关联、员工提交与审批复核统一读取改选开关。仅用于已关联额度的表单，
// 已发布的旧表单没有该开关，保留原行为。调用方仍须核对截止时刻、人员和金额，不修改表单。
func (f *MonthlyForm) changeEnabled() bool {
	return !f.PlanScoped || f.AllowChange
}

// changePool 将改选校验限定在表单所属余额。传入已核对的原表单和团队总览，
// 旧方案保留通用资金来源，新方案不允许用其他专项抵消不足。调用方负责在预览和终审分别重读。
func changePool(pool CyclePool, f *MonthlyForm) (CyclePool, error) {
	if f.PlanScoped {
		return selectCreditPool(pool, f.ID)
	}
	return selectCreditPool(pool, "")
}
