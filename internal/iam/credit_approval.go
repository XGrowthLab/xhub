package iam

import (
	"math"
	"time"

	"xorm.io/xorm"
)

// prepareCreditIncrease 供个人提额的预览与提交复用。定向方案须已到账且仍属原团队，未指定方案只使用通用余额。
// 传入当前用户、命令、单据与业务时刻。余额不足或身份变化不留单，成功创建的待办即为预留凭据。
func prepareCreditIncrease(s *xorm.Session, a *monthlyAccess, in StudioCommand, t *CycleTicket, now time.Time) error {
	_, team, err := budgetCycleUserTeam(s, a.UserID, a.OrganizationID)
	if err != nil {
		return err
	}
	if in.Amount <= 0 || !a.allows("quota.request", team.ID) || in.Team != "" && in.Team != team.ID {
		return monthlyError("monthly_forbidden", "quota.request")
	}
	if in.Form != "" {
		f, aw, e := memberCreditPlan(s, t.Org, team.ID, in.Form, a.UserID, now)
		if e != nil {
			return e
		}
		t.Payload.Title, t.Payload.Original = f.Title, aw.OptionID
	} else if allowed, e := commonRaiseAllowed(s, t.Org, team.ID, a.UserID, now); e != nil {
		return e
	} else if !allowed {
		return monthlyError("monthly_forbidden", "form")
	}
	pool, err := readCyclePool(s, t.Org, team.ID, now)
	if err != nil {
		return err
	}
	pool, err = selectCreditPool(pool, in.Form)
	if err != nil {
		return err
	}
	if in.Amount > pool.Available+1e-9 {
		return monthlyError("credit_insufficient", "team")
	}
	t.Team, t.StartAt, t.EndAt = team.ID, pool.Start, pool.End
	t.Payload.Delta = in.Amount
	// 审批展示的原余额仅包含当前资金来源，不能混入重叠方案、原部门或已失效的入账。
	_, err = s.SQL(`SELECT coalesce(sum(greatest(p.base_budget+p.adjustment-p.consumed,0)),0)
		FROM budget_cycle_periods p JOIN monthly_credit_issues i ON i.period_id=p.id
		LEFT JOIN monthly_forms f ON f.organization_id=i.org AND f.id=i.form_id
		WHERE p.organization_id=? AND p.user_id=? AND p.team_id=? AND p.start_at<=? AND p.end_at>? AND p.status='active'
		AND (CASE WHEN f.plan_scoped THEN f.id ELSE '' END)=?`, t.Org, a.UserID, t.Team, now, now, in.Form).Get(&t.Payload.Old)
	return err
}

// creditTicketGrant 在最后一票后按申请原归属及原到期时间发放，跨月方案沿用实际结束时间。组织批准团队提额直接新增，个人提额使用该单的既有预留。
// 传入实时申请权限和已批准单据，写入一次发放及扣款台账。重试失败单没有预留，必须重新核算余额。
func creditTicketGrant(s *xorm.Session, a *monthlyAccess, t *CycleTicket, pool CyclePool, now time.Time) error {
	pool, err := selectCreditPool(pool, t.FormID)
	if err != nil {
		return err
	}
	if !a.Monthly || !t.StartAt.Equal(pool.Start) || !t.EndAt.Equal(pool.End) || !now.Before(t.EndAt) {
		return monthlyError("quota_approval_expired", "period")
	}
	if ok, err := s.Where("id=? AND organization_id=? AND status=?", t.Team, t.Org, StatusActive).Exist(new(Team)); err != nil {
		return err
	} else if !ok {
		return monthlyError("monthly_not_found", "team")
	}
	b := t.Payload
	issue := creditIssue{ID: t.ID, FormID: t.FormID, Org: t.Org, Team: t.Team, Actor: t.Requester, Kind: t.Kind, Funding: "new", TeamAmount: b.Accepted, Reason: b.Reason, Starts: now.UTC().Truncate(time.Microsecond), Ends: t.EndAt}
	if t.Kind == "department" {
		if !a.allows("pool.request", t.Team) {
			return monthlyError("monthly_forbidden", "pool.request")
		}
	} else {
		if !a.allows("quota.request", t.Team) {
			return monthlyError("monthly_forbidden", "quota.request")
		}
		if t.FormID != "" {
			_, aw, e := memberCreditPlan(s, t.Org, t.Team, t.FormID, t.Requester, now)
			if e != nil {
				return e
			}
			if aw.OptionID != b.Original {
				return monthlyError("quota_approval_stale", "option")
			}
		} else if allowed, e := commonRaiseAllowed(s, t.Org, t.Team, t.Requester, now); e != nil {
			return e
		} else if !allowed {
			return monthlyError("monthly_forbidden", "form")
		}
		// 外层最终决定尚未写回，数据库中的 pending 行已经从余额扣掉，只能把自己的预留加回一次。
		own := 0.0
		if _, err := s.SQL(`SELECT coalesce(sum((payload->>'delta')::numeric),0) FROM cycle_tickets WHERE id=? AND org=? AND team=? AND form_id=? AND state='pending' AND end_at>?`, t.ID, t.Org, t.Team, t.FormID, now).Get(&own); err != nil {
			return err
		}
		if b.Accepted > pool.Available+own+1e-9 {
			return monthlyError("credit_insufficient", "team")
		}
		issue.Funding, issue.Member, issue.TeamAmount, issue.Personal = "team", t.Requester, 0, b.Accepted
	}
	return saveCreditIssue(s, &issue, now)
}

// changeShortfall 同时折算个人发放额与团队计入额，仅返回团队改选后的缺口。输入必须为后台核验后的完整选项。
// 已使用部分不能再次从团队可分配额扣减，浮点尾差不应拦截正好足额的改选。
func changeShortfall(available float64, orig, target MonthlyOption) float64 {
	if orig.AmountUSD == nil || target.AmountUSD == nil {
		return math.Inf(1)
	}
	missing := *target.AmountUSD - *orig.AmountUSD - contribution(target) + contribution(orig) - available
	if missing <= 1e-9 {
		return 0
	}
	return missing
}

// carriedOptions 为旧方案改选核对结转余额，返回仅按个人金额计入的选项副本。
// 调用方负责按期次和成员读取已入账流水。来源不符、额外贡献或金额不一致时拒绝改选，不修改原模板。
func carriedOptions(p *BudgetCyclePeriod, line creditIssue, orig, target MonthlyOption) (MonthlyOption, MonthlyOption, error) {
	if p.CreditRef != "" || line.Kind != "carried" || math.Abs(line.TeamAmount-line.Personal) > 1e-9 || math.Abs(line.Personal-p.BaseBudget-p.Adjustment) > 1e-9 {
		return MonthlyOption{}, MonthlyOption{}, monthlyError("monthly_conflict", "period")
	}
	orig.PoolUSD, target.PoolUSD = orig.AmountUSD, target.AmountUSD
	return orig, target, nil
}

// checkCarriedChange 在迁移旧期次的预览、提交和终审时校验真实结转流水。传入当前事务、原期次、
// 原选项、目标选项和业务时间。该类流水没有团队额外贡献，不能从旧模板推算需收回金额。
// 缺失或不一致时拒绝写入。复用个人消费与在途校验，成功后由调用方原子更新期次与结转流水。
func checkCarriedChange(s *xorm.Session, p *BudgetCyclePeriod, orig, target MonthlyOption, now time.Time) error {
	var line creditIssue
	found, err := s.Where("id=? AND org=? AND team=? AND member=? AND period_id=? AND kind='carried' AND state='applied'", "carried:"+p.ID, p.OrganizationID, p.TeamID, p.UserID, p.ID).Get(&line)
	if err != nil {
		return err
	}
	if !found {
		return monthlyError("monthly_conflict", "period")
	}
	orig, target, err = carriedOptions(p, line, orig, target)
	if err != nil {
		return err
	}
	return checkCreditChange(s, p, orig, target, CyclePool{}, now)
}

// checkCreditChange 供改选预览、提交和终审共同检查。按原个人来源核对消费和排在该来源上的在途费用，并校验团队余额。
// 余额不足时不改变方案或任一侧的投影；只返回业务错误，不泄露其他成员的在途单据。
func checkCreditChange(s *xorm.Session, p *BudgetCyclePeriod, orig, target MonthlyOption, pool CyclePool, now time.Time) error {
	if target.AmountUSD == nil || orig.AmountUSD == nil {
		return monthlyError("monthly_invalid", "option")
	}
	next := p.BaseBudget + p.Adjustment + *target.AmountUSD - *orig.AmountUSD
	if next+1e-9 < p.Spend {
		return monthlyError("credit_personal_used", "option")
	}
	if *target.AmountUSD < *orig.AmountUSD {
		// 其他更早到期的额度先抵扣预占；本笔应承担的在途部分最多等于其原本剩余，避免把后续额度一起冻结。
		var reserved float64
		if _, err := s.SQL(`SELECT greatest(0,
            (SELECT coalesce(sum(amount),0) FROM budget_reservations WHERE user_id=? AND org_id=? AND started_at>=? AND started_at<?) -
            (SELECT coalesce(sum(greatest(0,base_budget+adjustment-consumed)),0) FROM budget_cycle_periods
            WHERE user_id=? AND organization_id=? AND status='active' AND start_at<=? AND end_at>?
            AND (end_at,start_at,id)<(?::timestamptz,?::timestamptz,?)))`, p.UserID, p.OrganizationID, p.StartAt, p.EndAt, p.UserID, p.OrganizationID, now, now, p.EndAt, p.StartAt, p.ID).Get(&reserved); err != nil {
			return err
		}
		if next+1e-9 < p.Spend+reserved {
			return monthlyError("credit_settling", "option")
		}
	}
	if changeShortfall(pool.Available, orig, target) > 0 {
		return monthlyError("credit_change_short", "team")
	}
	return nil
}

// applyCreditChange 在终审保存点内同时调整方案来源、个人网关投影和已选结果。原选项版本或消费已变化时整笔拒绝。
// 仅使用服务端冻结的方案金额，调用前已核验成员仍属于原团队，任何数据库错误都由调用方回滚。
func applyCreditChange(s *xorm.Session, by Actor, t *CycleTicket, p *BudgetCyclePeriod, orig, target MonthlyOption, pool CyclePool, now time.Time) error {
	if err := checkCreditChange(s, p, orig, target, pool, now); err != nil {
		return err
	}
	b := t.Payload
	if b.Accepted != 0 {
		if err := applyCheckedAdjustment(s, by, t.Org, p, BudgetCycleAdjustmentInput{Revision: p.Revision, Amount: b.Accepted, Reason: b.Reason, IdempotencyKey: "studio:" + t.ID}, now, true); err != nil {
			return err
		}
	}
	res, err := s.Exec(`UPDATE monthly_credit_issues SET team_amount=?,personal=? WHERE org=? AND team=? AND period_id=? AND form_id=? AND member=? AND state='applied'`,
		contribution(target), *target.AmountUSD, t.Org, t.Team, p.ID, t.FormID, t.Requester)
	if err != nil {
		return err
	}
	if n, e := res.RowsAffected(); e != nil {
		return e
	} else if n != 1 {
		return monthlyError("monthly_conflict", "option")
	}
	_, err = s.Exec("UPDATE monthly_awards SET option_id=?,revision=revision+1,applied_at=?,decision_reason=? WHERE form_id=? AND user_id=?", b.Target, now, b.Reason, t.FormID, t.Requester)
	return err
}

// creditSelfReview 在月度原节点校验申请人的自审资格，平台管理员可自审三类申请，团队管理员仅限两类提额。
// 预览、提交和实际投票均读取在任关系，申请人离开团队后不能再使用快照中的权限。
func creditSelfReview(s *xorm.Session, t *CycleTicket) (bool, error) {
	if !t.Payload.Monthly || (t.Kind != "increase" && t.Kind != "department" && t.Kind != "change") {
		return false, nil
	}
	var u User
	if found, err := s.ID(t.Requester).Get(&u); err != nil {
		return false, err
	} else if found && u.Admin() {
		return true, nil
	}
	if t.Kind == "change" {
		return false, nil
	}
	return s.Where("team_id=? AND user_id=? AND role=?", t.Team, t.Requester, TeamAdmin).Exist(new(TeamMembership))
}
