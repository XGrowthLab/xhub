package iam

import (
	"math"
	"time"
	"xorm.io/xorm"
)

// CyclePool 只统计明确配置计入额的已生效方案；未填金额与显式填零严格区分。
type CyclePool struct {
	Plans       []PlanBalance `json:"plans,omitempty"`
	Unscoped    float64       `json:"unscoped"`
	Sources     []PoolSource  `json:"sources,omitempty"`
	Suspended   bool          `json:"suspended,omitempty"`
	Mode        string        `json:"mode"`
	Version     int64         `json:"version"`
	Manage      bool          `json:"manage"`
	Fixed       float64       `json:"fixed"`
	Derived     float64       `json:"derived"`
	Limit       *float64      `json:"limit"`
	Original    *float64      `json:"original"`
	Used        float64       `json:"used"`
	TeamSpent   float64       `json:"team_spent"`
	Active      bool          `json:"active"`
	Fingerprint string        `json:"fingerprint"`
	Team        string        `json:"team"`
	Name        string        `json:"name"`
	Count       int           `json:"count"`
	Base        float64       `json:"base"`
	Extra       float64       `json:"extra"`
	Assigned    float64       `json:"assigned"`
	Available   float64       `json:"available"`
	Start       time.Time     `json:"start"`
	End         time.Time     `json:"end"`
}

// readCyclePool 供额度池展示和保存时校验。按事务内的组织、团队和业务时间读取有效周期，返回按周期去重的额度快照。
// 仅使用本团队的生效窗口。组织与团队不匹配时返回业务错误，存储故障原样上抛，不在读取时变更账本。
func readCyclePool(s *xorm.Session, org, team string, now time.Time) (CyclePool, error) {
	var scope Team
	if ok, err := s.Where("id=? AND organization_id=?", team, org).Get(&scope); err != nil {
		return CyclePool{}, err
	} else if !ok {
		return CyclePool{}, monthlyError("monthly_not_found", "team")
	}
	if scope.CycleMode == "monthly" {
		return monthlyTeamPool(s, org, team, now)
	}
	p := CyclePool{Team: team}
	var rows []struct {
		Person  string
		PID     string          `xorm:"'pid'"`
		Options []MonthlyOption `xorm:"json"`
		Choice  string
		Amount  float64
		Begins  time.Time
		Ends    time.Time
	}
	err := s.SQL(`SELECT p.id AS pid,p.user_id AS person,f.options,a.option_id AS choice,p.base_budget+p.adjustment AS amount,p.start_at AS begins,p.end_at AS ends
 FROM budget_cycle_periods p JOIN monthly_awards a ON a.period_id=p.id AND a.user_id=p.user_id
 JOIN monthly_forms f ON f.id=a.form_id WHERE f.studio AND f.linked AND NOT f.voided AND a.applied_at IS NOT NULL
 AND p.status='active' AND p.organization_id=? AND p.team_id=? AND p.start_at<=? AND p.end_at>?`, org, team, now, now).Find(&rows)
	if err != nil {
		return p, err
	}
	people := map[string]bool{}
	seen := map[string]bool{}
	for _, r := range rows {
		o := benefitOption(&MonthlyForm{Options: r.Options}, r.Choice)
		if o.PoolUSD == nil {
			continue
		}
		// 同人多表逐项增加池上限，人数和已下发金额只按个人周期统计一次。
		p.Base += *o.PoolUSD
		if seen[r.PID] {
			continue
		}
		seen[r.PID] = true
		if p.Start.IsZero() || r.Begins.Before(p.Start) {
			p.Start = r.Begins
		}
		if p.End.IsZero() || r.Ends.Before(p.End) {
			p.End = r.Ends
		}
		if !people[r.Person] {
			people[r.Person] = true
			p.Count++
		}
		p.Assigned += r.Amount
	}
	p.Derived = p.Base
	owner := scope
	p.Mode, p.Version, p.Fixed, p.Original, p.TeamSpent = owner.CycleMode, owner.CycleVersion, owner.CycleFixed, owner.CycleOriginal, owner.Spend
	if !isMonthlyTeam(p.Mode) {
		p.Original = owner.MaxBudget
	}
	if p.Count == 0 {
		var period BudgetCyclePeriod
		// 未计入额度池的个人周期也能确定窗口，范围与 syncManualPools 一致。
		// 其他团队的窗口不能触发本团队提前切换上限，已关闭的周期也不再启用。
		ok, e := s.Where("organization_id=? AND team_id=? AND status IN ('active','blocked') AND start_at<=? AND end_at>?", org, team, now, now).
			Asc("end_at", "start_at").Get(&period)
		if e != nil {
			return p, e
		}
		if ok {
			p.Start, p.End = period.StartAt, period.EndAt
		}
	}
	p.Active = !p.Start.IsZero()
	if p.Active {
		// 周期团队同时承担无个人归属的调用，按团队真实投影展示，累计团队只统计有效个人周期。
		if isMonthlyTeam(p.Mode) && owner.BudgetPeriodStart != nil {
			p.Used = owner.Spend
		} else if _, err = s.SQL("SELECT coalesce(sum(consumed),0) FROM budget_cycle_periods WHERE team_id=? AND organization_id=? AND status='active' AND start_at<=? AND end_at>?", team, org, now, now).Get(&p.Used); err != nil {
			return p, err
		}
		if _, err = s.SQL("SELECT coalesce(sum(base_budget+adjustment),0) FROM budget_cycle_periods WHERE team_id=? AND organization_id=? AND status='active' AND start_at<=? AND end_at>?", team, org, now, now).Get(&p.Assigned); err != nil {
			return p, err
		}
	}
	p.Fingerprint = quotaFingerprint("pool", team, []any{p.Start, p.Version, owner.MaxBudget, p.Assigned, p.Derived})
	var extras []CycleTicket
	if err = s.Where("org=? AND team=? AND kind='department' AND state='applied' AND start_at<=? AND end_at>?", org, team, now, now).Find(&extras); err != nil {
		return p, err
	}
	for _, x := range extras {
		p.Extra += x.Payload.Accepted
	}
	if p.Mode == "fixed" {
		p.Base = p.Fixed
	}
	p.Available = p.Base + p.Extra - p.Assigned
	limit := p.Base + p.Extra
	p.Limit = &limit
	// 若滚动时组织无法覆盖固定上限，显示真实暂停状态，禁止将配置值冒充可发放金额。
	if p.Mode == "fixed" && owner.BudgetPeriodStart != nil && owner.MaxBudget != nil && *owner.MaxBudget+1e-9 < limit {
		p.Suspended = true
		p.Limit = owner.MaxBudget
		p.Available = *owner.MaxBudget - p.Assigned
	}
	if !isMonthlyTeam(p.Mode) && owner.MaxBudget != nil {
		// 已配置累计预算的团队继续服从原准入规则，显示可支配额时同时考虑其历史消费。
		p.Limit = owner.MaxBudget
		p.Available = *owner.MaxBudget - owner.Spend
		if p.Active {
			p.Available -= math.Max(0, p.Assigned-p.Used)
		}
		p.Base = *owner.MaxBudget
		p.Extra = 0
	} else if p.Mode == "cumulative" {
		p.Limit = nil
		p.Available = 0
	}
	if p.Mode == "" && owner.MaxBudget != nil {
		p.Mode = "cumulative"
	}
	return p, nil
}

// activeAward 约束当期归属和表单周期，避免通过切换表单编号使用他人的额度。
func activeAward(s *xorm.Session, org, form, user string, now time.Time) (*MonthlyForm, *monthlyAward, *BudgetCyclePeriod, *User, error) {
	var f MonthlyForm
	var a monthlyAward
	var p BudgetCyclePeriod
	ok, err := s.Where("id=? AND organization_id=? AND linked AND studio AND NOT voided AND status='published'", form, org).Get(&f)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	if !ok {
		return nil, nil, nil, nil, monthlyError("monthly_not_found", "form")
	}
	ok, err = s.Where("form_id=? AND user_id=? AND applied_at IS NOT NULL", form, user).Get(&a)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	if !ok {
		return nil, nil, nil, nil, monthlyError("monthly_forbidden", "award")
	}
	ok, err = s.Where("id=? AND user_id=? AND organization_id=? AND start_at<=? AND end_at>? AND status='active'", a.PeriodID, user, org, now, now).Get(&p)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	if !ok {
		return nil, nil, nil, nil, monthlyError("budget_cycle_not_ready", "period")
	}
	u, t, err := budgetCycleUserTeam(s, user, org)
	if err != nil {
		return nil, nil, nil, nil, err
	}
	if t.ID != p.TeamID {
		return nil, nil, nil, nil, monthlyError("monthly_cycle_member", "team")
	}
	// 改选只检查目标期承担的消费，其他周期的花费不能阻止本期合法降额。
	if _, err = s.SQL("SELECT consumed FROM budget_cycle_periods WHERE id=?", p.ID).Get(&p.Spend); err != nil {
		return nil, nil, nil, nil, err
	}
	return &f, &a, &p, u, nil
}

// archiveVersion 冻结单个团队的独立收集结果，审批中若有补录必须重新发起，不能让过期审核覆盖新答卷。
func archiveVersion(s *xorm.Session, f *MonthlyForm, team string) (string, error) {
	var entries []MonthlyEntry
	if err := s.Where("form_id=? AND team_id=?", f.ID, team).Asc("user_id").Find(&entries); err != nil {
		return "", err
	}
	if len(entries) == 0 {
		return "", monthlyError("monthly_invalid", "members")
	}
	return quotaFingerprint("archive", f.ID, entries), nil
}

// newCycleTicket 只创建改选、个人提额或团队提额申请。身份与金额按当前数据库重新解析，冻结模板与节点。
func newCycleTicket(s *xorm.Session, a *monthlyAccess, in StudioCommand, now time.Time) (*CycleTicket, error) {
	t := &CycleTicket{ID: newID(), Org: in.Org, Team: in.Team, Requester: a.UserID, Kind: in.Kind, FormID: in.Form, Revision: 1, State: "pending", CreatedAt: now}
	b := &t.Payload
	b.Reason = in.Reason
	var person User
	if _, err := s.ID(a.UserID).Get(&person); err != nil {
		return nil, err
	}
	b.Applicant = person.Name
	b.Monthly = a.Monthly
	switch in.Kind {
	case "department":
		if !a.allows("pool.request", in.Team) || (!a.Monthly && in.Form != "") || in.Amount <= 0 {
			return nil, monthlyError("monthly_forbidden", "pool.request")
		}
		pool, err := readCyclePool(s, in.Org, in.Team, now)
		if err != nil {
			return nil, err
		}
		if pool.Mode == "monthly" {
			pool, err = selectCreditPool(pool, in.Form)
			if err != nil {
				return nil, err
			}
			for _, plan := range pool.Plans {
				if plan.Form == in.Form {
					b.Title = plan.Title
					break
				}
			}
			if valid, e := s.Where("organization_id=? AND id=? AND status=?", t.Org, t.Team, StatusActive).Exist(new(Team)); e != nil {
				return nil, e
			} else if !valid {
				return nil, monthlyError("monthly_not_found", "team")
			}
		} else if pool.Mode == "cumulative" || pool.Count == 0 {
			return nil, monthlyError("budget_cycle_not_ready", "pool")
		}
		t.StartAt = pool.Start
		t.EndAt = pool.End
		b.Delta = in.Amount
		// 月度团队申请只冻结本次增量。申请资格不授予查看团队余额的权限，提交时点的余额也不代表到账后的余额。
		if pool.Mode != "monthly" {
			b.Old = pool.Base + pool.Extra
		}
	case "change", "increase":
		if a.Monthly && in.Kind == "increase" {
			if err := prepareCreditIncrease(s, a, in, t, now); err != nil {
				return nil, err
			}
			break
		}
		f, aw, p, _, err := activeAward(s, in.Org, in.Form, a.UserID, now)
		if err != nil {
			return nil, err
		}
		t.Team = p.TeamID
		t.StartAt = p.StartAt
		t.EndAt = p.EndAt
		b.Old = p.BaseBudget + p.Adjustment
		b.Original = aw.OptionID
		if in.Kind == "increase" {
			// 旧版非月度方案仍不支持零额提额，定向方案的开关由上方月度入口单独核对。
			base := benefitOption(f, aw.OptionID)
			if base.AmountUSD == nil || *base.AmountUSD == 0 || !a.allows("quota.request", t.Team) || in.Amount <= 0 {
				return nil, monthlyError("monthly_forbidden", "quota.request")
			}
			b.Delta = in.Amount
		} else {
			if !f.changeEnabled() {
				return nil, monthlyError("monthly_closed", "change")
			}
			orig, target := benefitOption(f, aw.OptionID), benefitOption(f, in.Option)
			if target.AmountUSD == nil || in.Option == aw.OptionID || orig.AmountUSD == nil {
				return nil, monthlyError("monthly_invalid", "option")
			}
			if f.ChangeUntil != nil && !now.Before(*f.ChangeUntil) {
				return nil, monthlyError("monthly_closed", "until")
			}
			// 截止未完成的改选按过期处理，界面、投票及最终执行统一边界，避免展示已无法通过的待办。
			if f.ChangeUntil != nil && f.ChangeUntil.Before(t.EndAt) {
				t.EndAt = *f.ChangeUntil
			}
			b.Delta = *target.AmountUSD - *orig.AmountUSD
			b.Target = in.Option
			if f.QuotaMonth != "" {
				pool, e := readCyclePool(s, t.Org, t.Team, now)
				if e != nil {
					return nil, e
				}
				pool, e = changePool(pool, f)
				if e != nil {
					return nil, e
				}
				if e = checkCreditChange(s, p, orig, target, pool, now); e != nil {
					return nil, e
				}
			} else if a.Monthly {
				if e := checkCarriedChange(s, p, orig, target, now); e != nil {
					return nil, e
				}
			} else if p.Spend > b.Old+b.Delta+1e-9 {
				return nil, monthlyError("budget_cycle_allocation", "amount")
			}
		}
	default:
		return nil, monthlyError("monthly_invalid", "kind")
	}
	b.Until = t.EndAt
	b.Accepted = b.Delta
	// 改选成功后同一表当期不再改选；三类申请均不能并发重复提交。
	{
		q := s.Where("org=? AND kind=? AND start_at=? AND team=? AND form_id=?", t.Org, t.Kind, t.StartAt, t.Team, t.FormID)
		if t.Kind == "change" || t.Kind == "increase" {
			q = q.And("requester=?", a.UserID)
		}
		if t.Kind == "change" {
			q = q.And("state IN ('applied','pending','failed')")
		} else {
			q = q.And("state IN ('pending','failed')")
		}

		pending, err := q.Exist(new(CycleTicket))
		if err != nil {
			return nil, err
		}
		if pending {
			return nil, monthlyError("quota_approval_pending", "ticket")
		}
	}
	// 月度提额单上的表单号只确定余额归属，不能以此切换到旧表配置的审批人。
	flowForm := t.FormID
	if b.Monthly && (t.Kind == "increase" || t.Kind == "department") {
		flowForm = ""
	}
	flow, err := resolveFlow(s, t.Org, t.Kind, flowForm, t.Team)
	if err != nil {
		return nil, err
	}
	if in.Template != "" && in.Template != flow.ID {
		return nil, monthlyError("monthly_conflict", "template")
	}
	if err = resolveSteps(s, t, flow); err != nil {
		return nil, err
	}
	return t, nil
}

// applyTicket 按审批通过时最新的团队、操作资格和已结算消费复核。业务失败上层回退到保存点并保留原因。
func applyTicket(s *xorm.Session, by Actor, t *CycleTicket, now time.Time) error {
	b := &t.Payload
	applicant, err := monthlyAccessFor(s, Actor{ID: t.Requester, Kind: "session"}, t.Org)
	if err != nil {
		return err
	}
	if t.Kind == "batch" {
		if !applicant.allows("cycle.confirm", t.Team) {
			return monthlyError("monthly_forbidden", "cycle.confirm")
		}
		// 这里只写审批结果。成员指纹改变后，即使批准也不能用于变动后的发放。
		return nil
	}
	if t.Kind == "archive" {
		if !applicant.allows("entry.verify", t.Team) {
			return monthlyError("monthly_forbidden", "archive")
		}
		var f MonthlyForm
		ok, err := s.Where("id=? AND organization_id=? AND NOT linked AND NOT voided AND status='published'", t.FormID, t.Org).Get(&f)
		if err != nil {
			return err
		}
		if !ok {
			return monthlyError("monthly_conflict", "archive")
		}
		digest, err := archiveVersion(s, &f, t.Team)
		if err != nil {
			return err
		}
		if digest != b.Digest {
			return monthlyError("monthly_conflict", "revision")
		}
		_, err = s.Exec("UPDATE monthly_entries SET verified=true WHERE form_id=? AND team_id=?", t.FormID, t.Team)
		return err
	}
	pool, err := readCyclePool(s, t.Org, t.Team, now)
	if err != nil {
		return err
	}
	if b.Monthly && (t.Kind == "department" || t.Kind == "increase") {
		return creditTicketGrant(s, applicant, t, pool, now)
	}
	if t.Kind == "department" {
		if !applicant.allows("pool.request", t.Team) || pool.Mode == "cumulative" || pool.Count == 0 || !pool.Start.Equal(t.StartAt) {
			return monthlyError("monthly_forbidden", "pool.request")
		}
		nodes, err := quotaTree(s)
		if err != nil {
			return err
		}
		if err = applyBudgetHolds(s, nodes); err != nil {
			return err
		}
		n := nodes["team:"+t.Team]
		if n == nil || n.Parent != "org:"+t.Org {
			return monthlyError("monthly_cycle_member", "team")
		}
		target := pool.Base + pool.Extra + b.Accepted
		if isMonthlyTeam(pool.Mode) {
			return installTeamCeiling(s, t.Team, target)
		}
		if !budgetCycleAmount(target) || (n.Limit != nil && target > *n.Limit) {
			return monthlyError("budget_cycle_allocation", "team")
		}
		if n.Limit == nil {
			n.Limit = &target
		}
		if _, err = quotaUnused(nodes[n.Parent]); err != nil {
			return monthlyError("budget_cycle_allocation", "organization")
		}
		return nil
	}
	f, aw, p, _, err := activeAward(s, t.Org, t.FormID, t.Requester, now)
	if err != nil {
		return err
	}
	if p.TeamID != t.Team || aw.OptionID != b.Original || !p.StartAt.Equal(t.StartAt) {
		return monthlyError("quota_approval_stale", "period")
	}
	orig := benefitOption(f, aw.OptionID)
	change := t.Kind == "change"
	poolDelta := 0.0
	if change {
		target := benefitOption(f, b.Target)
		if target.AmountUSD == nil || orig.AmountUSD == nil || math.Abs(*target.AmountUSD-*orig.AmountUSD-b.Accepted) > 1e-9 {
			return monthlyError("monthly_conflict", "option")
		}
		if f.ChangeUntil != nil && !now.Before(*f.ChangeUntil) {
			return monthlyError("quota_approval_expired", "until")
		}
		if f.QuotaMonth != "" {
			if !f.changeEnabled() {
				return monthlyError("monthly_closed", "change")
			}
			pool, err = changePool(pool, f)
			if err != nil {
				return err
			}
			return applyCreditChange(s, by, t, p, orig, target, pool, now)
		}
		if pool.Mode == "monthly" {
			// 迁移期次只按实际个人余额入账，变更时团队与个人同步等额调整，不动用其他方案。
			if err = checkCarriedChange(s, p, orig, target, now); err != nil {
				return err
			}
		} else if pool.Mode != "fixed" && pool.Mode != "cumulative" && orig.PoolUSD != nil && target.PoolUSD != nil {
			poolDelta = *target.PoolUSD - *orig.PoolUSD
		}
	} else if !applicant.allows("quota.request", t.Team) {
		return monthlyError("monthly_forbidden", "quota.request")
	}
	if !(change && pool.Mode == "monthly") && pool.Mode != "cumulative" && orig.PoolUSD != nil && pool.Available+poolDelta+1e-9 < b.Accepted {
		return monthlyError("budget_cycle_allocation", "pool")
	}
	if p.BaseBudget+p.Adjustment+b.Accepted+1e-9 < p.Spend {
		return monthlyError("budget_cycle_allocation", "amount")
	}
	// 池增加时先扩大团队再调整个人，缩小时顺序相反；任何一步失败都由审批保存点回滚。
	if pool.Mode == "plan" && poolDelta > 0 {
		if err = installTeamCeiling(s, t.Team, pool.Base+pool.Extra+poolDelta); err != nil {
			return err
		}
	}
	if b.Accepted != 0 {
		err = applyCheckedAdjustment(s, by, t.Org, p, BudgetCycleAdjustmentInput{Revision: p.Revision, Amount: b.Accepted, Reason: b.Reason, IdempotencyKey: "studio:" + t.ID}, now, change)
		if err != nil {
			return err
		}
	}
	if pool.Mode == "plan" && poolDelta < 0 {
		if err = installTeamCeiling(s, t.Team, pool.Base+pool.Extra+poolDelta); err != nil {
			return err
		}
	}
	if change {
		if pool.Mode == "monthly" {
			// 自然月方案已由上方专用分支执行，只有切换前已发布的方案改选才会到达这里。
			if err = recordCarriedCredits(s, t.Org); err != nil {
				return err
			}
		}
		_, err = s.Exec("UPDATE monthly_awards SET option_id=?,revision=revision+1,applied_at=?,decision_reason=? WHERE form_id=? AND user_id=?", b.Target, now, b.Reason, t.FormID, t.Requester)
	}
	return err
}
