package iam

import (
	"math"

	"xorm.io/xorm"
)

// change 在管理写事务内处理单行申请或决定；按冻结方案算出目标额，校验运行时归属，记录前后快照及执行者。
func (v *benefitSnapshot) change(s *xorm.Session, by Actor, e MonthlyEntry, in BenefitInput) error {
	f := v.form
	old := v.awards[e.UserID]
	a := old
	a.FormID = f.ID
	a.UserID = e.UserID
	a.Revision++
	r := v.row(e)
	if v.now.Before(f.ClosesAt) || !v.now.Before(f.PeriodEnd) {
		return monthlyError("monthly_conflict", "period")
	}
	switch in.Action {
	case "request":
		if r.Request != "" || benefitOption(f, in.Option).AmountUSD == nil || in.Option == r.Choice {
			return monthlyError("monthly_invalid", "option_id")
		}
		a.RequestedBy = by.ID
		a.RequestedOption = in.Option
		a.RequestReason = in.Reason
		a.Decision = "pending"
		a.DecisionReason = ""
	case "reject":
		if r.Request == "" || !r.CanDecide {
			return monthlyError("monthly_forbidden", "request")
		}
		a.Decision = "rejected"
		a.DecisionReason = in.Reason
	case "confirm":
		if !r.CanDecide {
			return monthlyError("monthly_forbidden", "request")
		}
		if r.State == "exception" {
			return monthlyError("budget_cycle_allocation", "amount")
		}
		if r.State != "review" && r.State != "requested" {
			return monthlyError("monthly_conflict", "period")
		}
		_, t, err := budgetCycleUserTeam(s, e.UserID, f.OrganizationID)
		if err != nil {
			return err
		}
		if t.ID != e.TeamID {
			return monthlyError("monthly_cycle_member", "user_id")
		}
		if !v.now.Before(f.PeriodStart) {
			p := v.periods[e.UserID]
			// 原独立提额不动，既不覆盖已消费，也不把目标总额当作增量再次累加。
			diff := r.Total - (p.BaseBudget + p.Adjustment)
			if math.Abs(diff) > 1e-9 {
				adj := BudgetCycleAdjustmentInput{Amount: diff, Revision: p.Revision, Reason: in.Reason, IdempotencyKey: "benefit:" + r.Version}
				if err = applyBudgetCycleAdjustment(s, by, f.OrganizationID, &p, adj, v.now); err != nil {
					return err
				}
			}
			a.PeriodID = p.ID
			a.AppliedAt = &v.now
		}
		a.OptionID = r.Choice
		if r.Request != "" {
			a.OptionID = r.Request
			e.Revision++
			if _, err = s.Exec("UPDATE monthly_entries SET option_id=?,source='supplement',reason=?,updated_by=?,updated_at=?,revision=? WHERE form_id=? AND user_id=?", a.OptionID, in.Reason, by.ID, v.now, e.Revision, f.ID, e.UserID); err != nil {
				return err
			}
		}
		a.ApprovedBy = by.ID
		a.ConfirmedAt = &v.now
		a.PolicyRevision = v.policy.Revision
		a.EntryRevision = e.Revision
		a.Decision = "confirmed"
		a.DecisionReason = in.Reason
	}
	if in.Action != "request" {
		a.RequestedBy = ""
		a.RequestedOption = ""
		a.RequestReason = ""
	}
	if old.Revision == 0 {
		if _, err := s.Insert(&a); err != nil {
			return err
		}
	} else if _, err := s.Where("form_id=? AND user_id=?", f.ID, e.UserID).AllCols().Update(&a); err != nil {
		return err
	}
	return writeAudit(s, by, Audit{Action: "monthly.benefit." + in.Action, ObjectType: "monthly_entry", ObjectID: f.ID + ":" + e.UserID, TeamID: e.TeamID, Detail: map[string]any{"organization_id": f.OrganizationID, "before": old, "after": a, "choice": r.Choice, "reason": in.Reason, "total": r.Total, "at": v.now}})
}

// confirmedBenefits 在整期投影前批量加载严格匹配的已确认方案；未确认、补录、撤表和改期都回退至该期原策略。
// 未通过额度树校验时不落任何新基础额，稍后重试从原始规则重新投影，避免复用旧批准。
func confirmedBenefits(s *xorm.Session, periods []BudgetCyclePeriod) (map[string]monthlyAward, error) {
	out := map[string]monthlyAward{}
	if len(periods) == 0 {
		return out, nil
	}
	p := periods[0]
	var forms []MonthlyForm
	if err := s.Where("organization_id=? AND linked AND NOT voided AND status='published' AND period_start=? AND period_end=?", p.OrganizationID, p.StartAt, p.EndAt).Find(&forms); err != nil {
		return nil, err
	}
	if len(forms) == 0 {
		return out, nil
	}
	byID := map[string]*BudgetCyclePeriod{}
	for j := range periods {
		byID[periods[j].UserID] = &periods[j]
	}
	for _, f := range forms {
		var awards []monthlyAward
		if err := s.SQL(`SELECT a.* FROM monthly_awards a JOIN monthly_entries e ON e.form_id=a.form_id AND e.user_id=a.user_id AND a.entry_revision=e.revision JOIN teams t ON t.id=e.team_id AND t.organization_id=? JOIN team_members m ON m.team_id=t.id AND m.user_id=e.user_id WHERE a.form_id=? AND a.confirmed_at IS NOT NULL AND a.applied_at IS NULL`, f.OrganizationID, f.ID).Find(&awards); err != nil {
			return nil, err
		}
		for _, a := range awards {
			row := byID[a.UserID]
			amount := benefitOption(&f, a.OptionID).AmountUSD
			if row == nil || row.Status != "blocked" || a.PolicyRevision != row.PolicyRevision || !row.StartAt.Equal(f.PeriodStart) || !row.EndAt.Equal(f.PeriodEnd) || amount == nil {
				continue
			}
			row.BaseBudget = *amount
			out[row.ID] = a
		}
	}
	return out, nil
}

// applyConfirmedBenefit 在周期与个人预算成功投影时写入实际生效记录；同事务失败则整体回滚，旧版本不可重放。
func applyConfirmedBenefit(s *xorm.Session, p *BudgetCyclePeriod, a monthlyAward) error {
	if a.Revision == 0 {
		return nil
	}
	if _, err := s.ID(p.ID).Cols("base_budget").Update(p); err != nil {
		return err
	}
	// 自动权益仅在额度树校验成功后写入，每表每人唯一。没有人工确认人或确认时间。
	if a.Decision == "automatic" {
		a.PeriodID = p.ID
		if _, err := s.Insert(&a); err != nil {
			return err
		}
		return writeAudit(s, Actor{Kind: "system"}, Audit{Action: "monthly.benefit.auto", ObjectType: "monthly_entry", ObjectID: a.FormID + ":" + p.UserID, TeamID: p.TeamID, Detail: map[string]any{"organization_id": p.OrganizationID, "period_id": p.ID, "option_id": a.OptionID, "combined_base": p.BaseBudget, "entry_revision": a.EntryRevision, "applied_at": a.AppliedAt}})
	}
	result, err := s.Exec("UPDATE monthly_awards SET period_id=?, applied_at=?, revision=revision+1 WHERE form_id=? AND user_id=? AND revision=? AND applied_at IS NULL", p.ID, p.StartAt, a.FormID, p.UserID, a.Revision)
	if err != nil {
		return err
	}
	count, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if count != 1 {
		return monthlyError("monthly_conflict", "revision")
	}
	return writeAudit(s, Actor{Kind: "system"}, Audit{Action: "monthly.benefit.apply", ObjectType: "monthly_entry", ObjectID: a.FormID + ":" + p.UserID, TeamID: p.TeamID, Detail: map[string]any{"organization_id": p.OrganizationID, "period_id": p.ID, "option_id": a.OptionID, "base": p.BaseBudget, "version": a.Revision, "approved_by": a.ApprovedBy}})
}
