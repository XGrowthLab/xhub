package iam

import (
	"time"

	"xorm.io/xorm"
)

// enableMonthlyCredits 由平台管理员显式切换一个组织。全局写锁内校验在途调用及旧审批，保留旧台账和密钥/项目限额。
// 原有单次安排仍按原期次执行；历史刷新器及旧上限退出。组织、团队和个人投影任一失败则全部回滚。
func enableMonthlyCredits(s *xorm.Session, a *monthlyAccess, now time.Time) error {
	org := a.OrganizationID
	var blocked bool
	if _, err := s.SQL(`SELECT EXISTS(SELECT 1 FROM budget_reservations WHERE org_id=?)
      OR EXISTS(SELECT 1 FROM quota_approval_requests WHERE organization_id=? AND status IN ('pending','execution_failed') AND period_end>?)
      OR EXISTS(SELECT 1 FROM cycle_tickets WHERE org=? AND state IN ('pending','failed') AND end_at>?)
      OR EXISTS(SELECT 1 FROM budget_cycle_policies WHERE organization_id=? AND enabled AND (manual_end IS NULL OR stop_after IS NOT NULL))`, org, org, now, org, now, org).Get(&blocked); err != nil {
		return err
	}
	if blocked {
		return monthlyError("credit_migration_busy", "organization")
	}
	if _, err := s.Exec(`UPDATE organizations SET monthly_credits=true,monthly_warning=0,max_budget=NULL,budget_duration='',budget_reset_at=NULL
        WHERE id=? AND NOT monthly_credits`, org); err != nil {
		return err
	}
	if _, err := s.Exec(`UPDATE teams SET cycle_original=coalesce(cycle_original,max_budget),cycle_mode='monthly',max_budget=NULL,
        cycle_version=cycle_version+1 WHERE organization_id=?`, org); err != nil {
		return err
	}
	var ids []string
	if err := s.SQL(`SELECT m.user_id FROM team_members m JOIN teams t ON t.id=m.team_id
        JOIN users u ON u.id=m.user_id WHERE t.organization_id=? AND t.status=? AND u.status=? ORDER BY m.user_id`, org, StatusActive, StatusActive).Find(&ids); err != nil {
		return err
	}
	for _, id := range ids {
		if err := migrateCreditOwner(s, org, id, now); err != nil {
			return err
		}
	}
	if err := recordCarriedCredits(s, org); err != nil {
		return err
	}
	return scheduleCredits(s, org, now)
}

// recordCarriedCredits 在开户、旧方案自动到账或获批改选后，把月度组织仍生效的历史期次关联到账本。
// 入参是已加锁事务和组织。按旧期次去重而非按每张表发一遍，保留原截止、已用和已分配金额；
// 历史团队上限不是新到账的可分配余额，不能再发一次。未启用月度的组织没有写入，出错由调用方回滚。
func recordCarriedCredits(s *xorm.Session, org string) error {
	_, err := s.Exec(`INSERT INTO monthly_credit_issues
    (id,org,team,member,actor,kind,funding,team_amount,personal,period_id,form_id,reason,state,starts,ends,created_at)
    SELECT 'carried:'||p.id,p.organization_id,p.team_id,p.user_id,'system','carried','legacy',
        p.base_budget+p.adjustment,p.base_budget+p.adjustment,p.id,'','','applied',p.start_at,p.end_at,now()
    FROM budget_cycle_periods p JOIN organizations o ON o.id=p.organization_id
    WHERE p.organization_id=? AND o.monthly_credits AND p.credit_ref='' AND p.status='active'
    ON CONFLICT(id) DO UPDATE SET team_amount=excluded.team_amount,personal=excluded.personal
    WHERE monthly_credit_issues.kind='carried' AND monthly_credit_issues.period_id=excluded.period_id
        AND monthly_credit_issues.personal IS DISTINCT FROM excluded.personal`, org)
	return err
}

// migrateCreditOwner 在组织开户或首次入组时冻结旧余额，传入组织、用户及业务时刻。已领取的发放记录优先，禁止重复换算。
// 有限手填额度只迁移剩余部分；共享上级额度没有个人余额。到期后门禁仍保留，避免回到无限额状态。
func migrateCreditOwner(s *xorm.Session, org, id string, now time.Time) error {
	u, t, err := budgetCycleUserTeam(s, id, org)
	if err != nil {
		return err
	}
	var en budgetCycleEnrollment
	ok, err := s.ID(id).Get(&en)
	if err != nil {
		return err
	}
	if ok && en.OrganizationID != org {
		return monthlyError("budget_cycle_ownership", "user_ids")
	}
	if ok && !en.StartsAt.After(now) {
		// 已接入过发放的用户（包括转入的员工）直接使用原台账，既不转移消费，也不挪用已分配余额。
		if _, err = s.Exec("UPDATE users SET budget_reset_day=0,budget_reset_at=NULL WHERE id=? AND budget_reset_day<>0", id); err != nil {
			return err
		}
		return nil
	}
	if busy, e := s.Where("user_id=?", id).Exist(new(BudgetReservation)); e != nil {
		return e
	} else if busy {
		return monthlyError("credit_migration_busy", "user")
	}
	if err = ensureCreditOwner(s, org, id, now); err != nil {
		return err
	}
	amount := 0.0
	if u.MaxBudget != nil {
		amount = max(0, *u.MaxBudget-u.Spend)
	}
	if amount == 0 {
		_, err = s.Exec("UPDATE users SET max_budget=0,spend=0,budget_period_start=?,budget_reset_day=0,budget_reset_at=NULL WHERE id=?", now, id)
		return err
	}
	_, _, until := creditMonth(now)
	issue := creditIssue{ID: newID(), Org: org, Team: t.ID, Member: id, Actor: "system", Kind: "legacy", Funding: "legacy",
		TeamAmount: amount, Personal: amount, Starts: now.UTC().Truncate(time.Microsecond), Ends: until, State: "applied", CreatedAt: now}
	if err = addCreditPeriod(s, &issue, now); err != nil {
		return err
	}
	_, err = s.Insert(&issue)
	return err
}

// eligibleMonthMembers 在发布或入组时按来源判断当月转岗。已从其他团队领取本月方案的员工不自动重复领取；
// 明确勾选的名单、下月方案及同团队叠加保留。只从副本中过滤，不更改原团队记录或财务流水。
func eligibleMonthMembers(s *xorm.Session, f *MonthlyForm, members []MonthlyMember, now time.Time) ([]MonthlyMember, error) {
	current, start, end := creditMonth(now)
	if f.QuotaMonth != current || len(f.UserIDs) > 0 || len(members) == 0 {
		return members, nil
	}
	var rows []struct{ Member, Team string }
	if err := s.SQL(`SELECT DISTINCT member,team FROM monthly_credit_issues WHERE org=? AND kind='plan' AND state='applied'
        AND starts>=? AND starts<? AND ends>?`, f.OrganizationID, start, end, now).Find(&rows); err != nil {
		return nil, err
	}
	sources := map[string][]string{}
	for _, r := range rows {
		sources[r.Member] = append(sources[r.Member], r.Team)
	}
	out := make([]MonthlyMember, 0, len(members))
	for _, m := range members {
		moved := false
		for _, id := range sources[m.ID] {
			if id != m.TeamID {
				moved = true
				break
			}
		}
		if m.TeamID != "" && !moved {
			out = append(out, m)
		}
	}
	return out, nil
}

// expireMemberTickets 在手工移出及目录转岗的同一事务按原团队和用户取消未完成个人单，保留历史与已批准的发放。
// 预留按有效待办实时求和，因此失效同时释放，重入也不会恢复旧申请。转岗后取消尚未生效的原团队预约。
func expireMemberTickets(s *xorm.Session, team, user string, now time.Time) error {
	if _, err := s.Exec(`UPDATE cycle_tickets SET state=CASE WHEN end_at<=? THEN 'expired' ELSE 'transferred' END,revision=revision+1
        WHERE team=? AND requester=? AND payload->>'monthly'='true' AND kind IN ('increase','change') AND state IN ('pending','failed')`, now, team, user); err != nil {
		return err
	}
	if _, err := s.Exec("UPDATE monthly_credit_issues SET state='expired' WHERE team=? AND member=? AND state='scheduled'", team, user); err != nil {
		return err
	}
	// 下月已发布且针对整团队的名单随人员迁移。已提交答卷保留可审计记录，调度器按当前团队过滤旧表。
	_, err := s.Exec(`UPDATE budget_cycle_periods SET status='stopped',reason='monthly_cycle_member'
        WHERE team_id=? AND user_id=? AND credit_ref<>'' AND status='blocked' AND end_at>?`, team, user, now)
	return err
}

// moveUnissuedEntries 在月中调动后修正同一份跨团队方案中已登记的未来名册。输入为目标团队、人员和业务时钟。
// 只处理尚未发放且覆盖目标团队的整团队方案，保留员工已填的选项。来源已冻结或指定人员的条目不移动。
// 调用方持入组事务，名册版本和审计记录同时写入，任一步出错时整个入组回滚。
func moveUnissuedEntries(s *xorm.Session, team Team, userID string, now time.Time) error {
	var forms []MonthlyForm
	if err := s.Table("monthly_forms").Alias("f").Join("INNER", "monthly_entries e", "e.form_id=f.id").
		Select("f.*").Where(`f.organization_id=? AND f.quota_month<>'' AND f.period_start>? AND f.status='published'
        AND NOT f.voided AND e.user_id=? AND e.team_id<>?`, team.OrganizationID, now, userID, team.ID).Find(&forms); err != nil {
		return err
	}
	for i := range forms {
		f := &forms[i]
		if !acceptsNewMember(f, team.ID, now, now) {
			continue
		}
		eligible, err := eligibleMonthMembers(s, f, []MonthlyMember{{ID: userID, TeamID: team.ID}}, now)
		if err != nil {
			return err
		}
		if len(eligible) == 0 {
			continue
		}
		if _, err = s.Exec(`UPDATE monthly_entries SET team_id=?,team_name=?,revision=revision+1 WHERE form_id=? AND user_id=?`, team.ID, team.Name, f.ID, userID); err != nil {
			return err
		}
		if err = writeAudit(s, Actor{Kind: "system"}, Audit{Action: "monthly.form.transfer", ObjectType: "monthly_entry", ObjectID: f.ID + ":" + userID, TeamID: team.ID, Detail: map[string]any{"organization_id": team.OrganizationID, "form_id": f.ID, "user_id": userID}}); err != nil {
			return err
		}
	}
	return nil
}
