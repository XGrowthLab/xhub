package iam

import (
	"context"
	"errors"
	"slices"
	"time"

	"xorm.io/xorm"
)

// AdjustBudgetCycle 以既有个人额度权限调整指定当前周期；幂等键、版本、额度树和流水同事务提交。
// 参数amount为差额而非新总额；不清消费、不改父级，不让已到期临时提额延长到下一周期；失败全部回滚。
func (db *DB) AdjustBudgetCycle(ctx context.Context, by Actor, org, periodID string, in BudgetCycleAdjustmentInput, now time.Time) (*BudgetCyclePeriod, error) {
	if err := validateBudgetCycleAdjustment(in); err != nil {
		return nil, err
	}
	var out BudgetCyclePeriod
	err := db.tx(ctx, func(s *xorm.Session) error {
		a, teams, err := budgetCycleAccess(s, by, org)
		if err != nil {
			return err
		}
		if a.Monthly {
			return monthlyError("budget_cycle_managed", "period_id")
		}
		ok, err := s.ID(periodID).Get(&out)
		if err != nil {
			return err
		}
		if !ok || out.OrganizationID != org {
			return monthlyError("monthly_not_found", "period_id")
		}
		_, team, err := budgetCycleUserTeam(s, out.UserID, org)
		if err != nil {
			return err
		}
		// 写入必须同时能读旧周期快照和管理当前团队，防止提交后才因历史范围返回拒绝。
		if !a.Admin && (!slices.Contains(teams, team.ID) || !slices.Contains(teams, out.TeamID)) {
			return monthlyError("monthly_forbidden", "budget_cycle_adjustment")
		}
		var previous budgetCycleAdjustment
		exists, err := s.Where("organization_id=? AND idempotency_key=?", org, in.IdempotencyKey).Get(&previous)
		if err != nil {
			return err
		}
		if exists {
			if previous.PeriodID != periodID || previous.Amount != in.Amount || previous.Reason != in.Reason || previous.ActorID != by.ID || previous.ExpectedRevision != in.Revision {
				return monthlyError("budget_cycle_conflict", "idempotency_key")
			}
			return nil
		}
		if out.Status != "active" || now.Before(out.StartAt) || !now.Before(out.EndAt) {
			return monthlyError("budget_cycle_not_ready", "period_id")
		}
		if out.Revision != in.Revision {
			return monthlyError("budget_cycle_conflict", "revision")
		}
		// 手工入口不能代替关联方案的改选或提额审批。
		managed, err := s.SQL("SELECT 1 FROM monthly_awards a JOIN monthly_forms f ON a.form_id=f.id WHERE a.period_id=? AND f.studio AND a.applied_at IS NOT NULL", periodID).Exist()
		if err != nil {
			return err
		}
		if managed {
			return monthlyError("monthly_forbidden", "workflow")
		}
		return applyBudgetCycleAdjustment(s, by, org, &out, in, now)
	})
	if err != nil {
		return nil, err
	}
	rows, err := db.ListBudgetCyclePeriods(ctx, by, org, now)
	if err != nil {
		return nil, err
	}
	for _, p := range rows {
		if p.ID == out.ID {
			return &p, nil
		}
	}
	return nil, monthlyError("monthly_forbidden", "period_id")
}

// applyBudgetCycleAdjustment 在调用方已完成身份、当前周期、版本与幂等校验后写入额度和追加流水。
// 供直接调额与最终审批共用；同一事务内仍执行既有父级/Key分配限制，失败要求调用方回滚或回滚至保存点。
func applyBudgetCycleAdjustment(s *xorm.Session, by Actor, org string, period *BudgetCyclePeriod, in BudgetCycleAdjustmentInput, now time.Time) error {
	return applyCheckedAdjustment(s, by, org, period, in, now, false)
}

// applyCheckedAdjustment 根据可信的内部业务来源选择降额校验口径，用户输入不能覆盖校验策略。失败由调用方回滚。
func applyCheckedAdjustment(s *xorm.Session, by Actor, org string, period *BudgetCyclePeriod, in BudgetCycleAdjustmentInput, now time.Time, settledOnly bool) error {
	total := period.BaseBudget + period.Adjustment + in.Amount
	if !budgetCycleAmount(total) {
		return monthlyError("monthly_invalid", "amount")
	}
	// 调整只改变目标周期；合计值必须保留同一人其他所有有效期的上限。
	if _, err := s.Exec(`UPDATE users SET max_budget=?+(SELECT COALESCE(SUM(base_budget+adjustment),0) FROM budget_cycle_periods
 WHERE user_id=? AND organization_id=? AND id<>? AND status='active' AND start_at<=? AND end_at>?) WHERE id=?`, total, period.UserID, org, period.ID, now, now, period.UserID); err != nil {
		return err
	}
	if err := validateQuotaLimit(s, "user", period.UserID, settledOnly); err != nil {
		if errors.Is(err, ErrQuotaAllocation) {
			return monthlyError("budget_cycle_allocation", "amount")
		}
		return err
	}
	period.Adjustment += in.Amount
	period.Revision++
	if _, err := s.ID(period.ID).Cols("adjustment", "revision").Update(period); err != nil {
		return err
	}
	row := budgetCycleAdjustment{ID: newID(), OrganizationID: org, PeriodID: period.ID, IdempotencyKey: in.IdempotencyKey, Amount: in.Amount, Reason: in.Reason, ActorID: by.ID, ExpectedRevision: in.Revision, CreatedAt: now.UTC()}
	if _, err := s.Insert(&row); err != nil {
		return err
	}
	return writeAudit(s, by, Audit{Action: "budget_cycle.adjust", ObjectType: "budget_cycle_period", ObjectID: period.ID, TeamID: period.TeamID, Detail: map[string]any{"organization_id": org, "user_id": period.UserID, "amount": in.Amount, "total_budget": total, "reason": in.Reason, "adjustment_id": row.ID, "period_end": period.EndAt}})
}
