package iam

import (
	"errors"
	"strings"
	"time"

	"xorm.io/xorm"
)

// creditIssue 将发放方式、实际资金来源和归属团队分开记账。TeamAmount 为团队收到的总额（包括同时下发给个人的部分），
// Personal 是同一次已分配给成员的金额。组织直接给个人时两者相等，团队再次分配时前者为零。仅旧记录可能没有归属团队。
type creditIssue struct {
	ID         string `xorm:"pk 'id'"`
	Org        string
	Team       string
	Member     string
	Actor      string
	Kind       string
	Funding    string
	TeamAmount float64 `xorm:"'team_amount'"`
	Personal   float64
	PeriodID   string `xorm:"'period_id'"`
	FormID     string `xorm:"'form_id'"`
	Reason     string
	State      string
	Starts     time.Time
	Ends       time.Time
	CreatedAt  time.Time `xorm:"'created_at'"`
}

// TableName 指定发放账表，映射只依赖模型，没有租户拼表或存储副作用。
func (creditIssue) TableName() string { return "monthly_credit_issues" }

// formCreditRef 给自然月方案的个人额度使用独立来源；历史表继续按原区间归并，避免升级后重复发放。
func formCreditRef(f MonthlyForm) string {
	if f.QuotaMonth != "" {
		return f.ID
	}
	return ""
}

// creditPlanIssue 在自动发放事务中把本张表的最终选项记到统一账户。失败由发放事务整体回滚，不允许只记个人而漏记团队。
// 入参为待写的单份自然月额度、冻结选项和发放时间。旧排期不补造月度发放。
func creditPlanIssue(s *xorm.Session, p BudgetCyclePeriod, aw monthlyAward, now time.Time) error {
	if p.CreditRef == "" {
		return nil
	}
	var f MonthlyForm
	if ok, err := s.Where("organization_id=? AND id=? AND quota_month<>''", p.OrganizationID, p.CreditRef).Get(&f); err != nil {
		return err
	} else if !ok || aw.FormID != f.ID {
		return monthlyError("monthly_conflict", "form")
	}
	opt := benefitOption(&f, aw.OptionID)
	if opt.AmountUSD == nil || *opt.AmountUSD != p.BaseBudget {
		return monthlyError("monthly_conflict", "option")
	}
	amount := contribution(opt)
	_, err := s.Insert(&creditIssue{ID: newID(), Org: p.OrganizationID, Team: p.TeamID, Member: p.UserID, Actor: f.AutoPublisher,
		Kind: "plan", Funding: "new", TeamAmount: amount, Personal: p.BaseBudget, PeriodID: p.ID, FormID: f.ID,
		State: "applied", Starts: p.StartAt, Ends: p.EndAt, CreatedAt: now})
	if err == nil && p.BaseBudget > 0 {
		err = monthlyNotice(s, p.OrganizationID, "issued", f.ID, p.ID, p.UserID)
	}
	return err
}

// contribution 返回选项记入组织新增额与团队收款的金额。未单列团队计入额时以个人额补齐，纯收集返回零。
func contribution(o MonthlyOption) float64 {
	if o.PoolUSD != nil {
		return *o.PoolUSD
	}
	if o.AmountUSD != nil {
		return *o.AmountUSD
	}
	return 0
}

// addCreditPeriod 在已有写锁内为直接发放、个人提额和迁移额度添加独立扣款台账，金额只投影一次。
// 接收已确定来源和归属的流水，校验成员仍在指定团队，写入期次与门禁；任一步失败交外层撤销。
func addCreditPeriod(s *xorm.Session, issue *creditIssue, now time.Time) error {
	if issue.Member == "" {
		return nil
	}
	u, team, err := budgetCycleUserTeam(s, issue.Member, issue.Org)
	if err != nil {
		return err
	}
	if issue.Team != team.ID {
		return monthlyError("monthly_cycle_member", "team")
	}
	if err = ensureCreditOwner(s, issue.Org, issue.Member, issue.Starts); err != nil {
		return err
	}
	p := BudgetCyclePeriod{ID: newID(), CreditRef: "grant:" + issue.ID, UserID: u.ID, TeamID: team.ID, TeamName: team.Name, OrganizationID: team.OrganizationID,
		Name: u.Name, Email: u.Email, Timezone: "Asia/Shanghai", BaseBudget: issue.Personal, Revision: 1, PolicyRevision: 1, StartAt: issue.Starts, EndAt: issue.Ends, Status: "active"}
	if _, err = s.Insert(&p); err != nil {
		return err
	}
	issue.PeriodID = p.ID
	// 沿用网关的可用额投影，绝不以新的一笔覆盖其他在用来源。旧请求迟到由结算分摊表单独处理。
	if _, err = s.Exec(`WITH live AS (
        SELECT SUM(base_budget+adjustment) AS cap,SUM(consumed) AS spent,MIN(start_at) AS begins
        FROM budget_cycle_periods WHERE organization_id=? AND user_id=? AND status='active' AND start_at<=? AND end_at>?)
        UPDATE users SET max_budget=live.cap,spend=live.spent,budget_period_start=live.begins,
        budget_reset_day=0,budget_reset_at=NULL FROM live WHERE users.id=?`, issue.Org, u.ID, now, now, u.ID); err != nil {
		return err
	}
	_, err = s.Exec("UPDATE budget_cycle_enrollments SET status='managed' WHERE user_id=? AND organization_id=?", u.ID, issue.Org)
	return err
}

// ensureCreditOwner 建立或提前成员的月度准入门禁。组织不可跨越；只有实际到账才能重新激活已停用的门禁。
func ensureCreditOwner(s *xorm.Session, org, member string, start time.Time) error {
	res, err := s.Exec(`INSERT INTO budget_cycle_enrollments(user_id,organization_id,starts_at,status) VALUES(?,?,?,'managed')
        ON CONFLICT (user_id) DO UPDATE SET starts_at=least(budget_cycle_enrollments.starts_at,excluded.starts_at)
        WHERE budget_cycle_enrollments.organization_id=excluded.organization_id`, member, org, start)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err == nil && n != 1 {
		return monthlyError("budget_cycle_ownership", "user_ids")
	}
	return err
}

// saveCreditIssue 统一写入已核验的直发或审批结果。传入流水及当前时间，预约发放只进入队列；本月额度同步到账。
// 身份校验、发放、账单和调度处于同一事务内，外层写入命令回执保证重试幂等。
func saveCreditIssue(s *xorm.Session, issue *creditIssue, now time.Time) error {
	issue.CreatedAt = now
	issue.State = "applied"
	if issue.Starts.After(now) {
		issue.State = "scheduled"
		if issue.Member != "" {
			if err := ensureCreditOwner(s, issue.Org, issue.Member, issue.Starts); err != nil {
				return err
			}
		}
	} else if err := addCreditPeriod(s, issue, now); err != nil {
		return err
	}
	if _, err := s.Insert(issue); err != nil {
		return err
	}
	if err := directCreditNotice(s, issue); err != nil {
		return err
	}
	return scheduleCredits(s, issue.Org, now)
}

// activateScheduledCredits 在组织调度事务内兑现到期直发。参数为组织、业务时钟和用于刷新快照的团队集合。
// 已错过整月的预约不补发。旧的组织入账预约、成员移出、团队停用或跨组织时保留失败记录，数据库异常则由外层统一回滚。
func activateScheduledCredits(s *xorm.Session, org string, now time.Time, teams map[string]bool) error {
	var rows []creditIssue
	if err := s.Where("org=? AND state='scheduled' AND starts<=?", org, now).Asc("starts", "id").Find(&rows); err != nil {
		return err
	}
	for _, issue := range rows {
		issue.State = "applied"
		if !now.Before(issue.Ends) {
			issue.State = "expired"
		} else if validateCreditDestination(issue.Team, issue.Member, issue.Funding) != nil {
			// 旧预约无可归属的团队，保留原始流水供核对，不擅自指定收款人。
			issue.State = "failed"
		} else {
			valid, err := s.Where("id=? AND organization_id=? AND status=?", issue.Team, org, StatusActive).Exist(new(Team))
			if err != nil {
				return err
			}
			if !valid {
				issue.State = "failed"
			} else if err = addCreditPeriod(s, &issue, now); err != nil {
				var domain *MonthlyError
				if !errors.As(err, &domain) {
					return err
				}
				issue.State = "failed"
			} else {
				teams[issue.Team] = true
			}
		}
		if _, err := s.ID(issue.ID).Cols("state", "period_id").Update(&issue); err != nil {
			return err
		}
		if err := directCreditNotice(s, &issue); err != nil {
			return err
		}
	}
	return nil
}

// validateCreditDestination 在直发和预约到账前核对归属。传入目标团队、成员和来源，仅允许向具体团队或其成员发放。
// 组织仅统计新增金额，不是收款人或中转账户。非法输入返回具体字段，不接触数据库，也不替代事务内的实时授权。
func validateCreditDestination(team, member, funding string) error {
	if strings.TrimSpace(team) == "" {
		return monthlyError("monthly_invalid", "team")
	}
	if funding != "new" && funding != "team" {
		return monthlyError("monthly_invalid", "funding")
	}
	if funding == "team" && strings.TrimSpace(member) == "" {
		return monthlyError("monthly_invalid", "member")
	}
	return nil
}

// creditCommand 在工作台写事务中按当前组织权限处理开户和发放，成功返回归属或流水号。
// 管理员可给团队或成员直接新增，团队再分配仅限本月本团队成员。校验失败由外层回滚。
func creditCommand(s *xorm.Session, a *monthlyAccess, in StudioCommand, now time.Time) (string, error) {
	if in.Action == "enable_monthly" {
		if !a.System || a.Monthly {
			return "", monthlyError("monthly_forbidden", "enable_monthly")
		}
		return in.Org, enableMonthlyCredits(s, a, now)
	}
	if !a.Monthly {
		return "", monthlyError("monthly_forbidden", "credits")
	}
	if in.Action != "grant" || in.Form != "" || in.Amount <= 0 || !budgetCycleAmount(in.Amount) || !quotaText(in.Reason, 1000, true) {
		return "", monthlyError("monthly_invalid", "amount")
	}
	if err := validateCreditDestination(in.Team, in.Member, in.Funding); err != nil {
		return "", err
	}
	start, end, err := creditWindow(in.Month, now, now)
	if err != nil {
		return "", err
	}
	issue := creditIssue{ID: newID(), Org: a.OrganizationID, Team: in.Team, Member: in.Member, Kind: "direct", Funding: in.Funding, Actor: a.UserID, Reason: in.Reason, Starts: start, Ends: end, TeamAmount: in.Amount}
	if ok, e := s.Where("id=? AND organization_id=? AND status=?", in.Team, in.Org, StatusActive).Exist(new(Team)); e != nil {
		return "", e
	} else if !ok {
		return "", monthlyError("monthly_not_found", "team")
	}
	if in.Member != "" {
		if !a.Admin && !a.allows("pool.allocate", in.Team) {
			return "", monthlyError("monthly_forbidden", "pool.allocate")
		}
		_, team, e := budgetCycleUserTeam(s, in.Member, in.Org)
		if e != nil {
			return "", e
		}
		if team.ID != in.Team {
			return "", monthlyError("monthly_cycle_member", "team")
		}
		issue.Personal = in.Amount
	}
	switch in.Funding {
	case "new":
		if !a.Admin {
			return "", monthlyError("monthly_forbidden", "credits")
		}
	case "team":
		if !a.allows("pool.allocate", in.Team) || start.After(now) {
			return "", monthlyError("monthly_forbidden", "pool.allocate")
		}
		p, e := readCyclePool(s, in.Org, in.Team, now)
		if e != nil {
			return "", e
		}
		// 自由直发不能从定向方案挪用资金，方案发放只通过本人申请和审批。
		if in.Amount > p.Unscoped+1e-9 {
			return "", monthlyError("credit_insufficient", "team")
		}
		issue.TeamAmount = 0
	default:
		return "", monthlyError("monthly_invalid", "funding")
	}
	if err = saveCreditIssue(s, &issue, now); err != nil {
		return "", err
	}
	if issue.State == "applied" {
		err = recordPool(s, in.Org, in.Team, now)
	}
	return issue.ID, err
}
