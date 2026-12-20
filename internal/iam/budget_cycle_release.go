package iam

import (
	"context"
	"errors"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"xorm.io/xorm"
)

// budgetCycleReleaseFlags 为最新可见周期标注客观停续期状态，再按既有组织管理权限添加退出入口。
// 只读取可见用户托管状态，不把配置名单返回普通员工；所有角色看到相同状态，只有管理员有操作能力。
func budgetCycleReleaseFlags(s *xorm.Session, by Actor, org string, rows []BudgetCyclePeriod, admin bool, now time.Time) error {
	if len(rows) == 0 {
		return nil
	}
	var policy BudgetCyclePolicy
	found, err := s.ID(org).Get(&policy)
	if err != nil || !found {
		return err
	}
	visible := []string{}
	seen := map[string]bool{}
	for _, p := range rows {
		if !seen[p.UserID] {
			visible = append(visible, p.UserID)
			seen[p.UserID] = true
		}
	}
	var enrollments []budgetCycleEnrollment
	if err = s.Where("organization_id=?", org).In("user_id", visible).Find(&enrollments); err != nil {
		return err
	}
	managed := map[string]string{}
	for _, e := range enrollments {
		managed[e.UserID] = e.Status
	}
	var actor User
	allowed := map[string]bool{}
	if admin {
		if _, err = s.ID(by.ID).Get(&actor); err != nil {
			return err
		}
		if !actor.Admin() {
			var members []TeamMembership
			if err = s.Table("team_members").Where("team_id IN (SELECT id FROM teams WHERE organization_id=?)", org).In("user_id", visible).Find(&members); err != nil {
				return err
			}
			for _, member := range members {
				allowed[member.UserID] = true
			}
		}
	}
	// 最新起点可能属于已经结束的短期。仍有生效或待处理长周期时，不提供退出托管操作，也不把历史短期标记为已停用。
	seen = map[string]bool{}
	for _, p := range rows {
		if p.EndAt.After(now) {
			seen[p.UserID] = true
		}
	}
	for i := range rows {
		p := &rows[i]
		if seen[p.UserID] {
			continue
		}
		seen[p.UserID] = true
		stoppedByPolicy := !now.Before(policy.EffectiveAt) && (!policy.Enabled || !slices.Contains(policy.UserIDs, p.UserID))
		ended := !now.Before(p.EndAt)
		if managed[p.UserID] != "" && ended && (managed[p.UserID] == "stopped" || stoppedByPolicy) {
			p.Status = "stopped"
		}
		p.CanRelease = admin && managed[p.UserID] != "" && (actor.Admin() || allowed[p.UserID]) && ended && stoppedByPolicy
	}
	return nil
}

// ReleaseBudgetCycle 在旧周期结束且停止续期后显式转为累计个人预算；仅组织/平台管理员可调用。
// MaxBudget是新累计总额，保留Spend和PeriodStart，金额及父级关系验证成功后才删除托管，失败全部回滚。
func (db *DB) ReleaseBudgetCycle(ctx context.Context, by Actor, org, userID string, in BudgetCycleReleaseInput, now time.Time) (*User, error) {
	if !budgetCycleAmount(in.MaxBudget) {
		return nil, monthlyError("monthly_invalid", "max_budget")
	}
	if strings.TrimSpace(in.Reason) == "" || utf8.RuneCountInString(in.Reason) > 1000 {
		return nil, monthlyError("monthly_invalid", "reason")
	}
	var out User
	err := db.tx(ctx, func(s *xorm.Session) error {
		a, _, err := budgetCycleAccess(s, by, org)
		if err != nil {
			return err
		}
		if !a.Admin || a.Monthly {
			return monthlyError("monthly_forbidden", "budget_cycle_release")
		}
		// 原组织管理员不能借退出操作修改已转到其他组织或无团队的个人额度；平台管理员仍有原全局权限。
		var actor User
		if _, err = s.ID(by.ID).Get(&actor); err != nil {
			return err
		}
		if !actor.Admin() {
			var count int64
			_, err := s.SQL("SELECT count(*) FROM team_members m JOIN teams t ON t.id=m.team_id WHERE m.user_id=? AND t.organization_id=?", userID, org).Get(&count)
			if err != nil {
				return err
			}
			if count != 1 {
				return monthlyError("monthly_forbidden", "budget_cycle_release")
			}
		}
		var enrollment budgetCycleEnrollment
		found, err := s.ID(userID).Get(&enrollment)
		if err != nil {
			return err
		}
		if !found || enrollment.OrganizationID != org {
			return monthlyError("monthly_not_found", "user_id")
		}
		var policy BudgetCyclePolicy
		found, err = s.ID(org).Get(&policy)
		if err != nil {
			return err
		}
		if !found || now.Before(policy.EffectiveAt) || (policy.Enabled && slices.Contains(policy.UserIDs, userID)) {
			return monthlyError("budget_cycle_not_ready", "period")
		}
		active, err := s.Where("organization_id=? AND user_id=? AND end_at>?", org, userID, now).Exist(new(BudgetCyclePeriod))
		if err != nil {
			return err
		}
		if active {
			return monthlyError("budget_cycle_not_ready", "period")
		}
		found, err = s.ID(userID).Get(&out)
		if err != nil {
			return err
		}
		if !found {
			return monthlyError("monthly_not_found", "user_id")
		}
		before := out.MaxBudget
		out.MaxBudget = &in.MaxBudget
		out.BudgetResetDay = 0
		out.BudgetResetAt = nil
		if _, err = s.ID(userID).Cols("max_budget", "budget_reset_day", "budget_reset_at").Update(&out); err != nil {
			return err
		}
		if err = validateQuota(s, "user", userID); err != nil {
			if errors.Is(err, ErrQuotaAllocation) {
				return monthlyError("budget_cycle_allocation", "max_budget")
			}
			return err
		}
		if _, err = s.ID(userID).Delete(new(budgetCycleEnrollment)); err != nil {
			return err
		}
		return writeAudit(s, by, Audit{Action: "budget_cycle.release", ObjectType: "user", ObjectID: userID, Detail: map[string]any{"organization_id": org, "previous_max_budget": before, "max_budget": in.MaxBudget, "spend": out.Spend, "period_start": out.BudgetPeriodStart, "reason": in.Reason}})
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}
