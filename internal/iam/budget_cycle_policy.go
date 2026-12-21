package iam

import (
	"context"
	"errors"
	"slices"
	"time"

	"xorm.io/xorm"
)

// budgetCycleEffective 返回不早于当前周期结束的下一次规则生效时间；首次启用取下一完整边界，已生成周期不缩短。
func budgetCycleEffective(s *xorm.Session, org string, in BudgetCycleInput, now time.Time) (time.Time, time.Time, error) {
	if in.ManualStart != nil {
		return *in.ManualStart, *in.ManualEnd, nil
	}
	effective, err := budgetCycleNext(now, in.Schedule)
	if err != nil {
		return time.Time{}, time.Time{}, err
	}
	var row BudgetCyclePeriod
	ok, err := s.Where("organization_id=? AND start_at<=? AND end_at>?", org, now, now).Desc("end_at").Get(&row)
	if err != nil {
		return time.Time{}, time.Time{}, err
	}
	if ok {
		effective = row.EndAt
	} else {
		// worker尚未执行的旧到期规则仍须先完成；预览只计算该应有周期，不生成额度。
		var old BudgetCyclePolicy
		found, err := s.ID(org).Get(&old)
		if err != nil {
			return time.Time{}, time.Time{}, err
		}
		if found && old.Enabled && !now.Before(old.NextRunAt) {
			_, effective, err = budgetCycleWindow(now, old.Schedule)
			if err != nil {
				return time.Time{}, time.Time{}, err
			}
		}
	}
	end, err := budgetCycleNext(effective, in.Schedule)
	return effective, end, err
}

// budgetCyclePreview 在当前锁内验证目标、旧独立刷新、唯一归属和完整最终额度树；不持久写入任何用户字段。
// 父级消费与额度保持现状，因此只是当前容量估算；生效时仍须复核并可能明确阻断。
func budgetCyclePreview(s *xorm.Session, org string, in BudgetCycleInput, now time.Time) (*BudgetCyclePreview, error) {
	start, end, err := budgetCycleEffective(s, org, in, now)
	if err != nil {
		return nil, err
	}
	out := &BudgetCyclePreview{EffectiveAt: start, NextEnd: end, Members: []BudgetCyclePreviewMember{}, Issues: []BudgetCycleIssue{}, Warnings: []string{"budget_cycle_parent_modes"}, CanApply: true}
	var current BudgetCyclePolicy
	found, err := s.ID(org).Get(&current)
	if err != nil {
		return nil, err
	}
	if (!found && in.Revision != 0) || (found && current.Revision != in.Revision) {
		return nil, monthlyError("budget_cycle_conflict", "revision")
	}
	if in.ManualStart != nil {
		return manualCyclePreview(s, org, current, in, out, now)
	}
	// 已经切换为手工排期后，旧页面不能恢复固定名单或自动续期。
	if current.ManualEnd != nil {
		return nil, monthlyError("budget_cycle_conflict", "schedule")
	}
	// 预览与保存都使用同一快照检查发布承诺，避免先提示可保存、提交才阻断。
	var protected []MonthlyForm
	if err = s.Where("organization_id=? AND studio AND linked AND NOT voided AND status='published' AND period_start>?", org, now).Asc("id").Find(&protected); err != nil {
		return nil, err
	}
	if in.FinishPublished && (in.Enabled || !found || !current.Enabled || current.Schedule != in.Schedule || len(protected) == 0 || current.DefaultBudget != in.DefaultBudget || !slices.Equal(current.UserIDs, in.UserIDs) || !slices.Equal(current.Overrides, in.Overrides)) {
		return nil, monthlyError("budget_cycle_conflict", "schedule")
	}
	for _, f := range protected {
		out.Published = append(out.Published, f.Title)
		if (!in.Enabled && !in.FinishPublished) || !start.Equal(f.PeriodStart) || !end.Equal(f.PeriodEnd) {
			out.Issues = append(out.Issues, BudgetCycleIssue{Code: "monthly_cycle_mismatch"})
		} else if in.FinishPublished {
			out.StopAfter = &end
		}
	}
	// 表单名单不是固定续期授权。已有发布的人员不得在编辑日历时被悄悄改成固定续期，反向亦然。
	linkedMembers := map[string]bool{}
	for _, form := range protected {
		var ids []string
		if err = s.SQL("SELECT user_id FROM monthly_entries WHERE form_id=?", form.ID).Find(&ids); err != nil {
			return nil, err
		}
		for _, id := range ids {
			linkedMembers[id] = true
			if slices.Contains(current.UserIDs, id) != slices.Contains(in.UserIDs, id) {
				out.Issues = append(out.Issues, BudgetCycleIssue{Code: "monthly_cycle_member", UserID: id})
			}
		}
	}
	valid := []string{}
	for _, id := range in.UserIDs {
		// 已发布表单接管的本期金额在对应方案预检时核对，此处不能再把旧固定额度预留一次。
		if linkedMembers[id] {
			continue
		}
		u, t, err := budgetCycleUserTeam(s, id, org)
		if err != nil {
			var detail *MonthlyError
			if !errors.As(err, &detail) {
				return nil, err
			}
			out.Issues = append(out.Issues, BudgetCycleIssue{Code: detail.Code, UserID: id})
			continue
		}
		out.Members = append(out.Members, BudgetCyclePreviewMember{UserID: id, Name: u.Name, Email: u.Email, TeamID: t.ID, TeamName: t.Name, BaseBudget: budgetCycleBase(in, id), CurrentBudget: u.MaxBudget, CurrentSpend: u.Spend, BudgetResetDay: u.BudgetResetDay})
		if u.BudgetResetDay != 0 {
			out.Issues = append(out.Issues, BudgetCycleIssue{Code: "budget_cycle_personal_reset", UserID: id})
		}
		var enrollment budgetCycleEnrollment
		found, err := s.ID(id).Get(&enrollment)
		if err != nil {
			return nil, err
		}
		if found && enrollment.OrganizationID != org {
			out.Issues = append(out.Issues, BudgetCycleIssue{Code: "budget_cycle_ownership", UserID: id})
		}
		valid = append(valid, id)
	}
	if in.Enabled && len(out.Issues) == 0 && len(valid) > 0 {
		nodes, err := quotaTree(s)
		if err != nil {
			return nil, err
		}
		for _, id := range valid {
			n := nodes["user:"+id]
			amount := budgetCycleBase(in, id)
			n.Limit = &amount
			n.Spend = 0
			n.PeriodStart = &start
		}
		if err = applyBudgetHolds(s, nodes); err != nil {
			return nil, err
		}
		teams := map[string]string{}
		for _, m := range out.Members {
			teams[m.TeamID] = m.TeamName
		}
		out.Capacity = cycleCapacity(nodes, org, teams)
		if err = validateBulkUserBudgetTree(nodes, valid); err != nil {
			if errors.Is(err, ErrQuotaAllocation) {
				out.Issues = append(out.Issues, BudgetCycleIssue{Code: "budget_cycle_allocation"})
			} else {
				return nil, err
			}
		}
	}
	out.CanApply = len(out.Issues) == 0 || (!in.Enabled && !in.FinishPublished && len(protected) == 0)
	return out, nil
}

// PreviewBudgetCycle 在只读一致性快照中检查管理员权限、成员及父级容量；不执行旧刷新或持久化任何额度。
// 返回的容量只代表快照，保存和真正发放仍重新校验；数据库失败回滚只读事务。
func (db *DB) PreviewBudgetCycle(ctx context.Context, by Actor, org string, input BudgetCycleInput, now time.Time) (*BudgetCyclePreview, error) {
	in, err := normalizeBudgetCycleInput(input)
	if err != nil {
		return nil, err
	}
	s := db.session(ctx)
	defer s.Close()
	if err = s.Begin(); err != nil {
		return nil, err
	}
	defer s.Rollback()
	if _, err = s.Exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"); err != nil {
		return nil, err
	}
	a, _, err := budgetCycleAccess(s, by, org)
	if err != nil {
		return nil, err
	}
	if !a.Admin {
		return nil, monthlyError("monthly_forbidden", "budget_cycle")
	}
	out, err := budgetCyclePreview(s, org, in, now)
	if err != nil {
		return nil, err
	}
	if err = s.Commit(); err != nil {
		return nil, err
	}
	return out, nil
}

// SaveBudgetCycle 保存下一边界规则及唯一成员托管，不清消费、不修改当前周期或父级预算；旧版revision拒绝。
// 已生效用户移出名单或禁用只在当前结束后停用，托管记录保留避免旧临时额度重新可用。
func (db *DB) SaveBudgetCycle(ctx context.Context, by Actor, org string, input BudgetCycleInput, now time.Time) (*BudgetCycleView, error) {
	in, err := normalizeBudgetCycleInput(input)
	if err != nil {
		return nil, err
	}
	// 先验证操作者，再补执行已获授权且到期的旧规则，避免编辑覆盖待发放周期造成整月空档。
	s := db.session(ctx)
	a, _, err := budgetCycleAccess(s, by, org)
	var old BudgetCyclePolicy
	var found bool
	if err == nil && a.Admin {
		found, err = s.ID(org).Get(&old)
	}
	s.Close()
	if err != nil {
		return nil, err
	}
	if !a.Admin {
		return nil, monthlyError("monthly_forbidden", "budget_cycle")
	}
	if found && !now.Before(old.NextRunAt) {
		if err = db.reconcileBudgetCycleOrganization(ctx, org, now); err != nil {
			return nil, err
		}
	}
	err = db.tx(ctx, func(s *xorm.Session) error {
		a, _, err := budgetCycleAccess(s, by, org)
		if err != nil {
			return err
		}
		if !a.Admin || a.Monthly {
			return monthlyError("monthly_forbidden", "budget_cycle")
		}
		preview, err := budgetCyclePreview(s, org, in, now)
		if err != nil {
			return err
		}
		if !preview.CanApply {
			if preview.Issues[0].Code == "monthly_cycle_mismatch" {
				return monthlyError("monthly_cycle_mismatch", "schedule")
			}
			return monthlyError(preview.Issues[0].Code, "user_ids")
		}
		p := BudgetCyclePolicy{ManualEnd: in.ManualEnd, OrganizationID: org, Schedule: in.Schedule, DefaultBudget: in.DefaultBudget, UserIDs: in.UserIDs, Overrides: in.Overrides, Revision: in.Revision + 1, Enabled: in.Enabled, EffectiveAt: preview.EffectiveAt, NextRunAt: preview.EffectiveAt, UpdatedAt: now.UTC()}
		// 延后停用不改变已确认发放的日历、名单或金额，只迁移完全相同的待执行版本。
		if preview.StopAfter != nil {
			p.Enabled = true
			p.StopAfter = preview.StopAfter
			in.Enabled = true
			if _, err = s.Exec("UPDATE monthly_awards SET policy_revision=? WHERE policy_revision=? AND applied_at IS NULL AND form_id IN (SELECT id FROM monthly_forms WHERE organization_id=? AND studio AND linked AND NOT voided AND status='published' AND period_start=? AND period_end=?)", p.Revision, in.Revision, org, p.NextRunAt, *p.StopAfter); err != nil {
				return err
			}
		}
		// 从旧日历接管完全同一段已发布日期时，未执行的确认仍有效。变更窗口在预览阶段已被拒绝。
		if in.ManualEnd != nil {
			var current BudgetCyclePolicy
			if _, err = s.ID(org).Get(&current); err != nil {
				return err
			}
			if err = persistManualWindow(s, org, current, in, &p, now); err != nil {
				return err
			}
			// 手动期次的版本独立保存。只有从旧自动日历首次接管时才迁移相同时间的未执行确认。
			if current.ManualEnd == nil && len(preview.Published) > 0 {
				if _, err = s.Exec("UPDATE monthly_awards SET policy_revision=? WHERE policy_revision=? AND applied_at IS NULL AND form_id IN (SELECT id FROM monthly_forms WHERE organization_id=? AND studio AND linked AND NOT voided AND status='published' AND period_start=? AND period_end=?)", p.Revision, in.Revision, org, *in.ManualStart, *in.ManualEnd); err != nil {
					return err
				}
			}
		}
		if in.Revision == 0 {
			_, err = s.Insert(&p)
		} else {
			_, err = s.ID(org).AllCols().Update(&p)
		}
		if err != nil {
			return err
		}
		if in.Enabled {
			for _, id := range in.UserIDs {
				var e budgetCycleEnrollment
				ok, err := s.ID(id).Get(&e)
				if err != nil {
					return err
				}
				if !ok {
					if _, err = s.Insert(&budgetCycleEnrollment{UserID: id, OrganizationID: org, StartsAt: preview.EffectiveAt, Status: "managed"}); err != nil {
						return err
					}
				} else {
					// 首次执行前改日历，门禁起点必须随新排期移动；已有历史周期则不能借编辑解锁。
					has, err := s.Where("organization_id=? AND user_id=? AND start_at>=?", org, id, e.StartsAt).Exist(new(BudgetCyclePeriod))
					if err != nil {
						return err
					}
					if !has && e.Status == "managed" {
						if _, err = s.ID(id).Cols("starts_at").Update(&budgetCycleEnrollment{StartsAt: preview.EffectiveAt}); err != nil {
							return err
						}
					}
				}
			}
		}
		// 未到第一次执行即取消的托管没有临时额度可泄漏，可以安全释放；已执行过的成员必须保留门禁。
		var enrollments []budgetCycleEnrollment
		if err = s.Where("organization_id=?", org).Find(&enrollments); err != nil {
			return err
		}
		protectedIDs, err := cycleFormUsers(s, org, p.NextRunAt)
		if err != nil {
			return err
		}
		if in.ManualEnd != nil {
			// 更改一个日期不得释放其他未来表单已经登记的门禁。
			var pending []string
			if err = s.SQL("SELECT DISTINCT e.user_id FROM monthly_entries e JOIN monthly_forms f ON e.form_id=f.id WHERE f.organization_id=? AND f.linked AND NOT f.voided AND f.status='published' AND f.period_end>?", org, now).Find(&pending); err != nil {
				return err
			}
			protectedIDs = append(protectedIDs, pending...)
		}
		for _, e := range enrollments {
			if slices.Contains(protectedIDs, e.UserID) {
				continue
			}
			if in.Enabled && slices.Contains(in.UserIDs, e.UserID) {
				continue
			}
			if now.Before(e.StartsAt) {
				has, err := s.Where("organization_id=? AND user_id=? AND start_at>=?", org, e.UserID, e.StartsAt).Exist(new(BudgetCyclePeriod))
				if err != nil {
					return err
				}
				if !has {
					if _, err = s.ID(e.UserID).Delete(new(budgetCycleEnrollment)); err != nil {
						return err
					}
				}
			}
		}
		if in.ManualEnd == nil {
			if err = budgetCycleRepairBlockedScope(s, by, org, in, now); err != nil {
				return err
			}
		}
		return writeAudit(s, by, Audit{Action: "budget_cycle.configure", ObjectType: "organization", ObjectID: org, Detail: map[string]any{"revision": p.Revision, "enabled": p.Enabled, "stop_after": p.StopAfter, "effective_at": preview.EffectiveAt, "manual_end": in.ManualEnd, "replaced_start": in.ReplaceStart, "replaced_end": in.ReplaceEnd, "user_count": len(p.UserIDs), "parent_budgets_unchanged": true}})
	})
	if err != nil {
		return nil, err
	}
	return db.GetBudgetCycle(ctx, by, org, now)
}

// budgetCycleRepairBlockedScope 允许管理员取消尚未生效整批中的离职/移出成员，保留原周期事实并重试其余成员。
// 仅当前没有任何active周期时使用；已生效周期绝不被配置编辑截断，新配置金额仍从下一边界生效。
func budgetCycleRepairBlockedScope(s *xorm.Session, by Actor, org string, in BudgetCycleInput, now time.Time) error {
	active, err := s.Where("organization_id=? AND start_at<=? AND end_at>? AND status='active'", org, now, now).Exist(new(BudgetCyclePeriod))
	if err != nil || active {
		return err
	}
	var rows []BudgetCyclePeriod
	if err = s.Where("organization_id=? AND start_at<=? AND end_at>? AND status='blocked'", org, now, now).Find(&rows); err != nil {
		return err
	}
	remaining := []BudgetCyclePeriod{}
	cancelled := []string{}
	formIDs, err := cycleFormUsers(s, org, now)
	if err != nil {
		return err
	}
	for _, p := range rows {
		// 日历编辑只能取消旧固定名单，不得把等待确认的表单记录转成固定发放或误停。
		if slices.Contains(formIDs, p.UserID) {
			continue
		}
		if in.Enabled && slices.Contains(in.UserIDs, p.UserID) {
			remaining = append(remaining, p)
			continue
		}
		p.Status = "stopped"
		p.Reason = "budget_cycle_scope_removed"
		p.Revision++
		if _, err = s.ID(p.ID).Cols("status", "reason", "revision").Update(&p); err != nil {
			return err
		}
		if _, err = s.ID(p.UserID).Cols("status").Update(&budgetCycleEnrollment{Status: "stopped"}); err != nil {
			return err
		}
		cancelled = append(cancelled, p.UserID)
	}
	if len(cancelled) == 0 {
		return nil
	}
	if err = writeAudit(s, by, Audit{Action: "budget_cycle.cancel_pending", ObjectType: "organization", ObjectID: org, Detail: map[string]any{"user_ids": cancelled, "reason": "configuration_scope_removed", "policy_revision": in.Revision}}); err != nil {
		return err
	}
	if err = budgetCycleApplyPeriods(s, remaining); err != nil {
		return err
	}
	if len(remaining) > 0 {
		attempted := now.UTC()
		if _, err = s.ID(org).Cols("last_attempt_at").Update(&BudgetCyclePolicy{LastAttemptAt: &attempted}); err != nil {
			return err
		}
	}
	if len(remaining) > 0 && remaining[0].Status == "active" {
		return writeAudit(s, Actor{Kind: "system"}, Audit{Action: "budget_cycle.recovered", ObjectType: "organization", ObjectID: org, Detail: map[string]any{"period_start": remaining[0].StartAt, "period_end": remaining[0].EndAt, "member_count": len(remaining)}})
	}
	return nil
}
