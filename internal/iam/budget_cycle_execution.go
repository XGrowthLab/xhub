package iam

import (
	"context"
	"errors"
	"slices"
	"time"

	"xorm.io/xorm"
)

// budgetCycleApplyPeriods 尝试原子安装同组织本周期全部个人投影；失败保留blocked台账，不保留部分额度。
// 保存点仅包围投影和额度树校验，业务阻断提交明确原因；SQL故障仍回滚整个组织事务供后续重试。
func budgetCycleApplyPeriods(s *xorm.Session, periods []BudgetCyclePeriod) error {
	if len(periods) == 0 {
		return nil
	}
	awards, err := confirmedBenefits(s, periods)
	if err != nil {
		return err
	}
	grouped := make(map[string][]monthlyAward, len(awards))
	for id, a := range awards {
		grouped[id] = []monthlyAward{a}
	}
	return projectPeriodAwards(s, periods, grouped)
}

// projectPeriodAwards 供到期任务与旧确认路径共用。合并同人仍有效的其他周期额度和消费，保留每期的独立余额及团队计入额。
// 输入是同一期待处理的周期、按周期编号归组的权益。原地写回状态，业务失败回滚整个投影，存储错误交给外层事务。
func projectPeriodAwards(s *xorm.Session, periods []BudgetCyclePeriod, awards map[string][]monthlyAward) error {
	var err error
	blocked := false
	for i := range periods {
		p := &periods[i]
		p.Reason = ""
		u, team, err := budgetCycleUserTeam(s, p.UserID, p.OrganizationID)
		if err != nil {
			var detail *MonthlyError
			if !errors.As(err, &detail) {
				return err
			}
			p.Reason = detail.Code
			blocked = true
			continue
		}
		if list := awards[p.ID]; len(list) > 0 && list[0].Decision == "automatic" && team.ID != p.TeamID {
			p.Reason = "monthly_cycle_member"
			blocked = true
			continue
		}
		if u.BudgetResetDay != 0 {
			p.Reason = "budget_cycle_personal_reset"
			blocked = true
		}
	}
	if !blocked {
		if err := budgetCycleUsage(s, periods); err != nil {
			return err
		}
		if _, err := s.Exec("SAVEPOINT budget_cycle_projection"); err != nil {
			return err
		}
		if err = raisePlanPools(s, periods, awards); err != nil {
			return err
		}
		ids := make([]string, len(periods))
		for i, p := range periods {
			amount := p.BaseBudget + p.Adjustment
			ids[i] = p.UserID
			// 本期仍为 blocked，先只在保存点内投影，避免失败时污染已有余额。
			if _, err = s.Exec(`WITH other AS (SELECT SUM(base_budget+adjustment) AS cap,SUM(consumed) AS spent,min(start_at) AS starts
     FROM budget_cycle_periods WHERE organization_id=? AND user_id=? AND status='active' AND id<>?)
     UPDATE users SET max_budget=coalesce(other.cap,0)+?,spend=coalesce(other.spent,0)+?,
     budget_period_start=least(other.starts,?::timestamptz),budget_reset_day=0,budget_reset_at=NULL FROM other WHERE users.id=?`,
				p.OrganizationID, p.UserID, p.ID, amount, p.Spend, p.StartAt, p.UserID); err != nil {
				return err
			}
			if _, err = s.Exec("UPDATE budget_cycle_periods SET consumed=? WHERE id=?", p.Spend, p.ID); err != nil {
				return err
			}
		}
		nodes, err := quotaTree(s)
		if err != nil {
			return err
		}
		if err = applyBudgetHolds(s, nodes); err != nil {
			return err
		}
		err = validateBulkUserBudgetTree(nodes, ids)
		if err != nil {
			if !errors.Is(err, ErrQuotaAllocation) && !errors.Is(err, ErrMultipleTeams) && !errors.Is(err, ErrInvalid) {
				return err
			}
			if _, rollbackErr := s.Exec("ROLLBACK TO SAVEPOINT budget_cycle_projection"); rollbackErr != nil {
				return rollbackErr
			}
			blocked = true
			for i := range periods {
				periods[i].Reason = "budget_cycle_allocation"
			}
		}
		if _, err = s.Exec("RELEASE SAVEPOINT budget_cycle_projection"); err != nil {
			return err
		}
	}
	for i := range periods {
		p := &periods[i]
		previous := p.Status
		p.Status = "active"
		if blocked {
			p.Status = "blocked"
			if p.Reason == "" {
				p.Reason = "budget_cycle_group_blocked"
			}
		}
		if previous != p.Status {
			p.Revision++
		}
		if _, err := s.ID(p.ID).Cols("status", "reason", "revision").Update(p); err != nil {
			return err
		}
		if !blocked {
			for _, award := range awards[p.ID] {
				if err := applyConfirmedBenefit(s, p, award); err != nil {
					return err
				}
			}
			if _, err := s.ID(p.UserID).Cols("status").Update(&budgetCycleEnrollment{Status: "managed"}); err != nil {
				return err
			}
		}
	}
	// 一次性旧方案可能在组织启用自然月后才生效。其生效与写入余额来源必须在同一事务完成。
	if !blocked && len(periods) > 0 && periods[0].CreditRef == "" {
		return recordCarriedCredits(s, periods[0].OrganizationID)
	}
	return nil
}

// reconcileBudgetCycleOrganization 只执行指定组织。自动表逐人合并后原子发放，老表沿用按批次投影。未通过校验则留待重试。
// 手工排期逐个核对所有有效窗口，旧自动续期沿用单期策略。停机期间已过期的窗口不会补发。
func (db *DB) reconcileBudgetCycleOrganization(ctx context.Context, org string, now time.Time) error {
	return db.tx(ctx, func(s *xorm.Session) error {
		var policy BudgetCyclePolicy
		found, err := s.ID(org).Get(&policy)
		if err != nil || !found {
			return err
		}
		if policy.ManualEnd != nil && policy.Enabled {
			return reconcileManualWindows(s, &policy, now)
		}
		var retry []BudgetCyclePeriod
		if err = s.Where("organization_id=? AND start_at<=? AND end_at>? AND status='blocked' AND reason NOT IN ('cycle_waiting','cycle_failed')", org, now, now).Asc("user_id").Find(&retry); err != nil {
			return err
		}
		// 同一全局事务内复核持久退避，跨网关并发也不会反复更新千人失败批次；新周期不受退避影响。
		if len(retry) > 0 && budgetCycleRetryDeferred(&policy, now) {
			return nil
		}
		// 到期时仅释放当前仍由该自动周期托管的余额，避免未续报成员挤占下一期团队预算。
		// 不覆盖新周期或已解除托管的上限，已结算费用、预留及历史发放记录全部保留。
		if _, err = s.Exec(`UPDATE users u SET max_budget=0
			FROM budget_cycle_periods p
			JOIN budget_cycle_enrollments e ON e.organization_id=p.organization_id AND e.user_id=p.user_id
			WHERE p.organization_id=? AND p.status='active' AND p.end_at<=? AND e.status='managed'
			AND u.id=p.user_id AND u.budget_period_start=p.start_at
			AND EXISTS (SELECT 1 FROM monthly_awards a WHERE a.period_id=p.id AND a.decision='automatic' AND a.applied_at IS NOT NULL)`, org, now); err != nil {
			return err
		}
		// 过期台账仍明确关闭，不能让旧临时提额在本月失败时继续使用。
		if _, err = s.Where("organization_id=? AND end_at<=? AND status IN ('active','blocked')", org, now).Cols("status").Update(&BudgetCyclePeriod{Status: "closed"}); err != nil {
			return err
		}
		if len(retry) > 0 {
			attempted := now.UTC()
			policy.LastAttemptAt = &attempted
			if _, err = s.ID(org).Cols("last_attempt_at").Update(&policy); err != nil {
				return err
			}
			if err = applyCycleRows(s, retry, now); err != nil {
				return err
			}
			// 失败周期恢复单独留痕；仍blocked的重复检查不制造无意义的成功审计。
			recovered := 0
			for _, item := range retry {
				if item.Status == "active" {
					recovered++
				}
			}
			if recovered > 0 {
				if err = writeAudit(s, Actor{Kind: "system"}, Audit{Action: "budget_cycle.recovered", ObjectType: "organization", ObjectID: org, Detail: map[string]any{"period_start": retry[0].StartAt, "period_end": retry[0].EndAt, "member_count": recovered}}); err != nil {
					return err
				}
			}
		}
		if now.Before(policy.NextRunAt) {
			return nil
		}
		// 先检查计划停用，再把本期表单名单加入内存副本，防止未续填的人员永久获得固定额度。
		// 保存下一期前也可能触发一次核对。已结束的单次周期不能再次自增修订号，否则每次保存都会报冲突。
		if policy.Enabled && (policy.StopAfter != nil && !now.Before(*policy.StopAfter)) {
			policy.Enabled = false
			policy.StopAfter = nil
			policy.Revision++
			if _, err = s.ID(org).Cols("enabled", "stop_after", "revision").Update(&policy); err != nil {
				return err
			}
		}
		if policy.Enabled {
			if err = mergeFormUsers(s, &policy, now); err != nil {
				return err
			}
		}
		// 保存后的名单在下一次边界生效；名单外托管不删除，停止后只有显式新周期可恢复调用。
		var enrollments []budgetCycleEnrollment
		if err = s.Where("organization_id=?", org).Find(&enrollments); err != nil {
			return err
		}
		for _, e := range enrollments {
			if policy.Enabled && e.StartsAt.After(now) {
				continue
			}
			if !policy.Enabled || !slices.Contains(policy.UserIDs, e.UserID) {
				if _, err = s.ID(e.UserID).Cols("status").Update(&budgetCycleEnrollment{Status: "stopped"}); err != nil {
					return err
				}
			}
		}
		if !policy.Enabled {
			return rollPoolWindows(s, org, policy.NextRunAt, false)
		}
		start, end, err := runningCycleWindow(now, policy)
		if err != nil {
			return err
		}
		if start.Before(policy.NextRunAt) {
			start = policy.NextRunAt
		}
		if start.Before(policy.EffectiveAt) {
			start = policy.EffectiveAt
		}
		if !end.After(start) {
			return monthlyError("budget_cycle_conflict", "period")
		}
		if err = rollPoolWindows(s, org, start, true); err != nil {
			return err
		}
		periods := make([]BudgetCyclePeriod, 0, len(policy.UserIDs))
		in := budgetCycleInput(&policy)
		for _, id := range policy.UserIDs {
			var existing BudgetCyclePeriod
			ok, err := s.Where("organization_id=? AND user_id=? AND start_at=?", org, id, start).Get(&existing)
			if err != nil {
				return err
			}
			if ok {
				periods = append(periods, existing)
				continue
			}
			var u User
			_, err = s.ID(id).Get(&u)
			if err != nil {
				return err
			}
			p := BudgetCyclePeriod{ID: newID(), OrganizationID: org, UserID: id, Name: u.Name, Email: u.Email, StartAt: start, EndAt: end, Timezone: policy.Schedule.Timezone, BaseBudget: budgetCycleBase(in, id), Status: "blocked", Reason: "budget_cycle_not_ready", Revision: 1, PolicyRevision: policy.Revision}
			// 停用只影响是否发放，不抹掉已知部门；财务台账仍能定位离职成员的原组织内团队。
			var snapshotTeams []Team
			if err = s.SQL("SELECT t.* FROM teams t JOIN team_members m ON m.team_id=t.id WHERE m.user_id=? AND t.organization_id=?", id, org).Find(&snapshotTeams); err != nil {
				return err
			}
			if len(snapshotTeams) == 1 {
				p.TeamID = snapshotTeams[0].ID
				p.TeamName = snapshotTeams[0].Name
			}
			if _, err = s.Insert(&p); err != nil {
				return err
			}
			periods = append(periods, p)
		}
		if err = applyCycleRows(s, periods, now); err != nil {
			return err
		}
		policy.NextRunAt = end
		attempted := now.UTC()
		policy.LastAttemptAt = &attempted
		if _, err = s.ID(org).Cols("next_run_at", "last_attempt_at").Update(&policy); err != nil {
			return err
		}
		return writeAudit(s, Actor{Kind: "system"}, Audit{Action: "budget_cycle.execute", ObjectType: "organization", ObjectID: org, Detail: map[string]any{"period_start": start, "period_end": end, "policy_revision": policy.Revision, "member_count": len(periods)}})
	})
}

// ReconcileManagedBudgetCycles 补执行全部到期或可重试组织；业务blocked不返回全局错误，存储故障汇总且继续其他组织。
// 后台独立调用，不能加入每个账单事务前置步骤；失败保留原账单和周期证据，下次幂等重试。
func (db *DB) ReconcileManagedBudgetCycles(ctx context.Context, now time.Time) error {
	s := db.session(ctx)
	// 零余额团队可能没有任何发放排期，不能依靠个人额度调度顺便关单。只在命中到期单时才取全局写锁。
	const expired = `state IN ('pending','failed') AND end_at<=? AND payload->>'monthly'='true'`
	var hasExpired bool
	if _, err := s.SQL("SELECT EXISTS(SELECT 1 FROM cycle_tickets WHERE "+expired+")", now).Get(&hasExpired); err != nil {
		s.Close()
		return err
	}
	if hasExpired {
		if err := db.tx(ctx, func(w *xorm.Session) error {
			_, e := w.Exec("UPDATE cycle_tickets SET state='expired',revision=revision+1 WHERE "+expired, now)
			return e
		}); err != nil {
			s.Close()
			return err
		}
	}
	var ids []string
	err := s.SQL(`SELECT p.organization_id FROM budget_cycle_policies p WHERE (p.next_run_at<=? AND (p.enabled OR EXISTS(SELECT 1 FROM budget_cycle_enrollments e WHERE e.organization_id=p.organization_id AND e.status='managed'))) OR ((p.last_attempt_at IS NULL OR p.last_attempt_at<=?) AND EXISTS(SELECT 1 FROM budget_cycle_periods r WHERE r.organization_id=p.organization_id AND r.status='blocked' AND r.reason NOT IN ('cycle_waiting','cycle_failed') AND r.start_at<=? AND r.end_at>?)) ORDER BY p.organization_id`, now, now.Add(-5*time.Second), now, now).Find(&ids)
	s.Close()
	if err != nil {
		return err
	}
	var errs []error
	for _, id := range ids {
		if err = db.reconcileBudgetCycleOrganization(ctx, id, now); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// CheckBudgetCycleReady 在每个新请求受理时校验当前用户托管周期；未托管和首次生效前沿用既有软预算。
// 多个重叠期优先选仍有效的额度；指定组织到期才惰性执行，过期/停用/归属异常明确拒绝；已开始账单不调用这里并保留原TS结算。
func (db *DB) CheckBudgetCycleReady(ctx context.Context, userID string, now time.Time) error {
	if userID == "" {
		return nil
	}
	s := db.session(ctx)
	var e budgetCycleEnrollment
	found, err := s.ID(userID).Get(&e)
	if err != nil || !found {
		s.Close()
		return err
	}
	if _, _, err = budgetCycleUserTeam(s, userID, e.OrganizationID); err != nil {
		s.Close()
		return err
	}
	if now.Before(e.StartsAt) && e.Status == "managed" {
		s.Close()
		return nil
	}
	// 一个短期结束或另一份额度开始时，即使长周期仍生效也必须先重投影，避免后台轮询前使用过期余额。
	var schedule BudgetCyclePolicy
	hasSchedule, err := s.ID(e.OrganizationID).Get(&schedule)
	if err != nil {
		s.Close()
		return err
	}
	if hasSchedule && schedule.Enabled && schedule.ManualEnd != nil && !now.Before(schedule.NextRunAt) {
		s.Close()
		if err = db.reconcileBudgetCycleOrganization(ctx, e.OrganizationID, now); err != nil {
			return err
		}
		s = db.session(ctx)
		e = budgetCycleEnrollment{}
		if found, err = s.ID(userID).Get(&e); err != nil || !found {
			s.Close()
			return err
		}
	}
	var p BudgetCyclePeriod
	ok, err := s.Where("organization_id=? AND user_id=? AND start_at<=? AND end_at>?", e.OrganizationID, userID, now, now).Asc("status", "end_at").Get(&p)
	if err == nil && ok && p.Status == "blocked" {
		if p.Reason == "cycle_waiting" || p.Reason == "cycle_failed" {
			s.Close()
			return budgetCyclePeriodError(p)
		}
		var policy BudgetCyclePolicy
		var exists bool
		exists, err = s.ID(e.OrganizationID).Get(&policy)
		if err == nil && exists && budgetCycleRetryDeferred(&policy, now) {
			s.Close()
			return budgetCyclePeriodError(p)
		}
	}
	s.Close()
	if err != nil {
		return err
	}
	if ok && p.Status == "active" && e.Status == "managed" {
		return nil
	}
	if err = db.reconcileBudgetCycleOrganization(ctx, e.OrganizationID, now); err != nil {
		return err
	}
	s = db.session(ctx)
	defer s.Close()
	found, err = s.ID(userID).Get(&e)
	if err != nil {
		return err
	}
	if !found || e.Status != "managed" {
		return monthlyError("budget_cycle_not_ready", "period")
	}
	p = BudgetCyclePeriod{}
	ok, err = s.Where("organization_id=? AND user_id=? AND start_at<=? AND end_at>?", e.OrganizationID, userID, now, now).Asc("status", "end_at").Get(&p)
	if err != nil {
		return err
	}
	if !ok || p.Status != "active" {
		return budgetCyclePeriodError(p)
	}
	return nil
}

// budgetCycleRetryDeferred 判断同周期失败批次是否仍在固定5秒退避内；只减少重试写锁，不作为准入许可。
// 调用者必须已确认当前存在blocked周期；next_run_at到期意味着新周期，立即绕过旧批次退避。
func budgetCycleRetryDeferred(p *BudgetCyclePolicy, now time.Time) bool {
	return now.Before(p.NextRunAt) && p.LastAttemptAt != nil && now.Before(p.LastAttemptAt.Add(5*time.Second))
}

// budgetCyclePeriodError 保留已持久的具体阻断原因；退避和实际执行失败使用一致响应，绝不以nil放行。
func budgetCyclePeriodError(p BudgetCyclePeriod) error {
	reason := p.Reason
	if reason == "" {
		reason = "budget_cycle_not_ready"
	}
	return monthlyError(reason, "period")
}
