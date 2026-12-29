package iam

import (
	"strings"
	"time"
	"xorm.io/xorm"
)

// CreditTotals 按组织的生效月汇总新增额。组织内已有款项的转出不计入新增，汇总不参与网关准入。
type CreditTotals struct {
	Month     string  `xorm:"-" json:"month"`
	Added     float64 `json:"added"`
	Scheduled float64 `json:"scheduled"`
}

// CreditLine 是已授权的额度明细，申请理由和在审信息均不会返回。Spent 按真实扣费来源分摊，失效余额不计入消费。
type CreditLine struct {
	Form          string    `xorm:"'form_id'" json:"form,omitempty"`
	PlanScoped    bool      `xorm:"'plan_scoped'" json:"plan_scoped,omitempty"`
	PlanAvailable *float64  `xorm:"-" json:"plan_available,omitempty"` // 本人的改选或提额预判只需要当前方案可分配额。
	CanIncrease   bool      `xorm:"-" json:"can_increase,omitempty"`
	ZeroAllowed   bool      `xorm:"'zero_allowed'" json:"-"`
	ChangeAllowed bool      `xorm:"'change_allowed'" json:"-"`
	ID            string    `xorm:"'id'" json:"id"`
	Member        string    `json:"member,omitempty"`
	Name          string    `json:"name,omitempty"`
	Team          string    `json:"team,omitempty"`
	TeamName      string    `xorm:"'team_name'" json:"team_name"`
	Title         string    `json:"title,omitempty"`
	Kind          string    `json:"kind"`
	Funding       string    `json:"funding"`
	Amount        float64   `json:"amount"`
	Personal      float64   `json:"personal"`
	Spent         float64   `json:"spent"`
	Starts        time.Time `json:"starts"`
	Ends          time.Time `json:"ends"`
	State         string    `json:"state"`
}

// CreditView 供个人首页、团队额度池与组织汇总复用。没有组织权限时不下发全组织金额，员工只拿本人的记录和可申请值。
type CreditView struct {
	Month       string          `json:"month"`
	Ends        time.Time       `json:"ends"`
	Team        string          `json:"team,omitempty"`
	TeamName    string          `json:"team_name,omitempty"`
	Requestable *float64        `json:"requestable,omitempty"`
	Available   float64         `json:"available"`
	Spent       float64         `json:"spent"`
	Totals      []CreditTotals  `json:"totals,omitempty"`
	System      bool            `json:"system"`
	Admin       bool            `json:"admin"`
	Mine        []CreditLine    `json:"mine"`
	Records     []CreditLine    `json:"records,omitempty"`
	Recipients  []MonthlyMember `json:"recipients,omitempty"`
}

// organizationTotals 在当前会话中按组织和生效自然月统计已新增及预约金额，供发放统计读取。
// 团队再分配不重复计入，历史已生效组织入账保留原统计，无团队的旧预约不会兑现，不计入统计。查询错误原样返回。
func organizationTotals(s *xorm.Session, org string, at time.Time) (CreditTotals, error) {
	month, start, end := creditMonth(at)
	result := CreditTotals{Month: month}
	_, err := s.SQL(`SELECT coalesce(sum(team_amount) FILTER(WHERE funding='new' AND state='applied'),0) AS added,
        coalesce(sum(team_amount) FILTER(WHERE funding='new' AND team<>'' AND state='scheduled'),0) AS scheduled
		FROM monthly_credit_issues WHERE org=? AND starts>=? AND starts<?`, org, start, end).Get(&result)
	return result, err
}

// monthlyTeamPool 为本团队总览保留全部来源的已分配和已用汇总。输入当前快照、组织、团队及时间，
// 返回按结束日期排序的独立方案和通用余额。授权由调用方执行，任何存储错误均终止读取。
func monthlyTeamPool(s *xorm.Session, org, team string, now time.Time) (CyclePool, error) {
	_, start, end := creditMonth(now)
	p := CyclePool{Team: team, Mode: "monthly", Active: true, Start: start, End: end}
	plans, err := creditPools(s, org, team, now)
	if err != nil {
		return p, err
	}
	for _, line := range plans {
		p.Base += line.Incoming
		p.Assigned += line.Assigned
		p.Used += line.Used
		p.Available += line.Available
		if line.Form == "" {
			p.Unscoped = line.Available
		} else {
			p.Plans = append(p.Plans, line)
		}
	}
	p.TeamSpent = p.Used
	_, err = s.SQL(`SELECT count(DISTINCT nullif(member,'')) FROM monthly_credit_issues
		WHERE org=? AND team=? AND state='applied' AND starts<=? AND ends>?`, org, team, now, now).Get(&p.Count)
	return p, err
}

// creditDashboard 在已认证组织快照内按动作求交，分离发放记录、团队可分配额和个人用量。参数由工作区传入。
// 仅管理人员或持有明细授权的账号能访问团队成员的消费，员工不返回任何同事记录或申请。未来统计只取可归属的新增预约，历史流水保留。
func creditDashboard(s *xorm.Session, a *monthlyAccess, now time.Time) (*CreditView, error) {
	month, _, end := creditMonth(now)
	out := &CreditView{Month: month, Ends: end, Admin: a.Admin, System: a.System, Mine: []CreditLine{}}
	var team Team
	found, err := s.SQL(`SELECT t.* FROM teams t JOIN team_members m ON t.id=m.team_id WHERE m.user_id=? AND t.organization_id=? AND t.status=?`, a.UserID, a.OrganizationID, StatusActive).Get(&team)
	if err != nil {
		return nil, err
	}
	balances := map[string]float64{}
	if found {
		out.Team, out.TeamName = team.ID, team.Name
		pool, e := monthlyTeamPool(s, a.OrganizationID, team.ID, now)
		if e != nil {
			return nil, e
		}
		if a.allows("quota.request", team.ID) {
			allowed, e := commonRaiseAllowed(s, a.OrganizationID, team.ID, a.UserID, now)
			if e != nil {
				return nil, e
			}
			if allowed {
				out.Requestable = &pool.Unscoped
			}
		}
		for _, plan := range pool.Plans {
			balances[plan.Form] = plan.Available
		}
	}
	if a.Admin || a.allows("workflow.manage", "") || a.allows("cycle.confirm", "") {
		totals, e := organizationTotals(s, a.OrganizationID, now)
		if e != nil {
			return nil, e
		}
		out.Totals = append(out.Totals, totals)
		var future []struct{ Starts time.Time }
		if e = s.SQL(`SELECT min(starts) AS starts FROM monthly_credit_issues WHERE org=? AND starts>=? AND state='scheduled' AND funding='new' AND team<>''
            GROUP BY date_trunc('month',starts AT TIME ZONE 'Asia/Shanghai') ORDER BY min(starts)`, a.OrganizationID, end).Find(&future); e != nil {
			return nil, e
		}
		for _, at := range future {
			next, e := organizationTotals(s, a.OrganizationID, at.Starts)
			if e != nil {
				return nil, e
			}
			out.Totals = append(out.Totals, next)
		}
	}
	if full, ids := a.scope("pool.allocate"); full || len(ids) > 0 {
		if full {
			ids = nil
		}
		recipients, e := monthlyMembers(s, a.OrganizationID, ids, nil)
		if e != nil {
			return nil, e
		}
		for _, m := range recipients {
			if m.TeamID != "" {
				m.Email = ""
				out.Recipients = append(out.Recipients, m)
			}
		}
	}
	var rows []CreditLine
	// 已发明细与待办分开查询。只有明确的明细权限才可看别人的额度，团队余额查看权不隐含名单和开支权限。
	q := s.Table("monthly_credit_issues").Alias("i").Join("LEFT", "budget_cycle_periods p", "p.id=i.period_id").
		Join("LEFT", "teams t", "t.id=i.team").Join("LEFT", "monthly_forms f", "f.id=i.form_id").Join("LEFT", "users u", "u.id=i.member").
		Select(`i.id,i.member,coalesce(p.name,u.name,'') AS name,i.team,coalesce(p.team_name,t.name,'') AS team_name,coalesce(f.title,'') AS title,
        i.form_id,coalesce(f.plan_scoped,false) AS plan_scoped,coalesce(f.allow_zero_increase,false) AS zero_allowed,coalesce(f.allow_change,false) AS change_allowed,i.kind,i.funding,i.team_amount AS amount,i.personal,coalesce(p.consumed,0) AS spent,i.starts,i.ends,i.state`).
		Where("i.org=?", a.OrganizationID)
	if full, ids := a.scope("cycle.read"); !full {
		if len(ids) == 0 {
			q.And("i.member=?", a.UserID)
		} else {
			q.And("(i.team IN ("+strings.TrimRight(strings.Repeat("?,", len(ids)), ",")+") OR i.member=?)", monthlyScopeArgs(ids, a.UserID)...)
		}
	}
	if err = q.Desc("i.starts", "i.created_at", "i.id").Find(&rows); err != nil {
		return nil, err
	}
	for _, r := range rows {
		if r.State == "applied" && !now.Before(r.Ends) {
			r.State = "expired"
		}
		if r.Member == a.UserID {
			// 不让有明细查看权的经办人获得其他人的可申请余额。本人也只能看到仍属当前团队的方案。
			if value, ok := balances[r.Form]; ok && r.Team == out.Team && r.Kind == "plan" && r.PlanScoped && r.State == "applied" && !now.Before(r.Starts) {
				r.CanIncrease = a.allows("quota.request", team.ID) && (r.Personal > 0 || r.ZeroAllowed)
				if r.CanIncrease || r.ChangeAllowed {
					r.PlanAvailable = &value
				}
			}
			out.Mine = append(out.Mine, r)
			if r.State == "applied" && !now.Before(r.Starts) {
				out.Available += r.Personal - r.Spent
				out.Spent += r.Spent
			}
		}
		if a.allows("cycle.read", r.Team) {
			out.Records = append(out.Records, r)
		}
	}
	out.Available = max(0, out.Available)
	return out, nil
}
