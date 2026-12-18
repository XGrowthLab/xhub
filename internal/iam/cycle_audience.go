package iam

import (
	"slices"
	"time"
	"xorm.io/xorm"
)

// cycleFormUsers 按组织和执行时刻查询仍有效的已发布额度表，返回去重名单；只收集和作废表不参与。
func cycleFormUsers(s *xorm.Session, org string, at time.Time) ([]string, error) {
	var ids []string
	err := s.SQL(`SELECT DISTINCT e.user_id FROM monthly_entries e JOIN monthly_forms f ON f.id=e.form_id
 WHERE f.organization_id=? AND f.studio AND f.linked AND f.status='published' AND NOT f.voided AND f.period_start<=? AND f.period_end>? ORDER BY e.user_id`, org, at, at).Find(&ids)
	return ids, err
}

// mergeFormUsers 在预检或到期执行时合并本期名单，仅修改传入的策略副本。禁止写回固定名单，避免次月无表仍发放。
func mergeFormUsers(s *xorm.Session, p *BudgetCyclePolicy, at time.Time) error {
	ids, err := cycleFormUsers(s, p.OrganizationID, at)
	if err != nil {
		return err
	}
	p.UserIDs = append(slices.Clone(p.UserIDs), ids...)
	slices.Sort(p.UserIDs)
	p.UserIDs = slices.Compact(p.UserIDs)
	if len(p.UserIDs) > MaxBulkUserBudgets {
		return monthlyError("monthly_invalid", "members")
	}
	return nil
}

// registerCycleAudience 在发布事务内按快照登记到期门禁。增加托管范围需要发放权限，跨组织和旧重置策略一律拒绝；任何失败回滚整张表。
func registerCycleAudience(s *xorm.Session, f *MonthlyForm, members []MonthlyMember, canEnroll bool) error {
	var p BudgetCyclePolicy
	if ok, err := s.ID(f.OrganizationID).Get(&p); err != nil {
		return err
	} else if !ok {
		return monthlyError("monthly_cycle_mismatch", "schedule")
	}
	if err := mergeFormUsers(s, &p, f.PeriodStart); err != nil {
		return err
	}
	count := len(p.UserIDs)
	for _, m := range members {
		if slices.Contains(p.UserIDs, m.ID) {
			continue
		}
		if !canEnroll {
			return monthlyError("monthly_forbidden", "cycle.confirm")
		}
		count++
		if count > MaxBulkUserBudgets {
			return monthlyError("monthly_invalid", "members")
		}
		u, t, err := budgetCycleUserTeam(s, m.ID, f.OrganizationID)
		if err != nil {
			return err
		}
		if t.ID != m.TeamID || u.BudgetResetDay != 0 {
			return monthlyError("monthly_cycle_member", "user_ids")
		}
		var existing budgetCycleEnrollment
		ok, err := s.ID(m.ID).Get(&existing)
		if err != nil {
			return err
		}
		if ok {
			if existing.OrganizationID != f.OrganizationID {
				return monthlyError("budget_cycle_ownership", "user_ids")
			}
			// 允许逆序发布。同一人首次登记若还在更远的期次，必须提前门禁，避免已到期未确认时漏拦。
			if existing.StartsAt.After(f.PeriodStart) {
				if _, err = s.ID(m.ID).Cols("starts_at").Update(&budgetCycleEnrollment{StartsAt: f.PeriodStart}); err != nil {
					return err
				}
			}
			// 已停用门禁只在新周期真实执行时恢复，发布不提前授予调用权限。
			continue
		}
		if _, err = s.Insert(&budgetCycleEnrollment{UserID: m.ID, OrganizationID: f.OrganizationID, StartsAt: f.PeriodStart, Status: "managed"}); err != nil {
			return err
		}
	}
	return nil
}
