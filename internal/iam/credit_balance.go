package iam

import (
	"strings"
	"time"
	"xorm.io/xorm"
)

// CreditTotals 按组织的生效月汇总新增额。组织内已有款项的转出不计入新增，预警只读，不参与网关准入。
type CreditTotals struct {
	Month      string  `xorm:"-" json:"month"`
	Added      float64 `json:"added"`
	Unassigned float64 `json:"unassigned"`
	Scheduled  float64 `json:"scheduled"`
}

// CreditLine 是已授权的额度明细，申请理由和在审信息均不会返回。Spent 按真实扣费来源分摊，失效余额不计入消费。
type CreditLine struct {
	ID       string    `xorm:"'id'" json:"id"`
	Member   string    `json:"member,omitempty"`
	Name     string    `json:"name,omitempty"`
	Team     string    `json:"team,omitempty"`
	TeamName string    `xorm:"'team_name'" json:"team_name"`
	Title    string    `json:"title,omitempty"`
	Kind     string    `json:"kind"`
	Funding  string    `json:"funding"`
	Amount   float64   `json:"amount"`
	Personal float64   `json:"personal"`
	Spent    float64   `json:"spent"`
	Starts   time.Time `json:"starts"`
	Ends     time.Time `json:"ends"`
	State    string    `json:"state"`
}

// CreditView 供个人首页、团队额度池与组织预警复用。没有组织权限时不下发全组织金额，员工只拿本人的记录和可申请值。
type CreditView struct {
	Month       string          `json:"month"`
	Ends        time.Time       `json:"ends"`
	Team        string          `json:"team,omitempty"`
	TeamName    string          `json:"team_name,omitempty"`
	Requestable *float64        `json:"requestable,omitempty"`
	Available   float64         `json:"available"`
	Spent       float64         `json:"spent"`
	Warning     float64         `json:"warning,omitempty"`
	Totals      []CreditTotals  `json:"totals,omitempty"`
	System      bool            `json:"system"`
	Admin       bool            `json:"admin"`
	Mine        []CreditLine    `json:"mine"`
	Records     []CreditLine    `json:"records,omitempty"`
	Recipients  []MonthlyMember `json:"recipients,omitempty"`
}

// organizationTotals 以输入业务时间所在自然月统计本组织实发、预约及待划转金额。仅聚合一次新增，内部划转不再预警。
func organizationTotals(s *xorm.Session, org string, at time.Time) (CreditTotals, error) {
	month, start, end := creditMonth(at)
	result := CreditTotals{Month: month}
	_, err := s.SQL(`SELECT coalesce(sum(team_amount) FILTER(WHERE funding='new' AND state='applied'),0) AS added,
        coalesce(sum(team_amount) FILTER(WHERE funding='new' AND state='scheduled'),0) AS scheduled,
        coalesce(sum(CASE WHEN team='' THEN team_amount WHEN funding='organization' THEN -team_amount ELSE 0 END)
        FILTER (WHERE state='applied'),0) AS unassigned FROM monthly_credit_issues WHERE org=? AND starts>=? AND starts<?`, org, start, end).Get(&result)
	return result, err
}

// monthlyTeamPool 在只读快照或写锁内按来源团队核算可分配额。已分配金额包括已使用部分，不能再扣一次消费。
// 申请尚未批准时只减可分配额，不能返回预留人数或明细；同一申请转为个人额度时靠状态切换避免重复扣减。
func monthlyTeamPool(s *xorm.Session, org, team string, now time.Time) (CyclePool, error) {
	_, start, end := creditMonth(now)
	p := CyclePool{Team: team, Mode: "monthly", Active: true, Start: start, End: end}
	var sum struct {
		Incoming, Assigned, Used, Held float64
		People                         int
	}
	_, err := s.SQL(`SELECT coalesce(SUM(i.team_amount),0) AS incoming,coalesce(SUM(i.personal),0) AS assigned,
        coalesce(SUM(p.consumed),0) AS used,count(DISTINCT nullif(i.member,'')) AS people,
        (SELECT coalesce(sum((payload->>'delta')::numeric),0) FROM cycle_tickets
            WHERE org=? AND team=? AND kind='increase' AND state='pending' AND start_at<=? AND end_at>?) AS held
        FROM monthly_credit_issues i LEFT JOIN budget_cycle_periods p ON i.period_id=p.id
        WHERE i.org=? AND i.team=? AND i.state='applied' AND i.starts<=? AND i.ends>?`, org, team, now, now, org, team, now, now).Get(&sum)
	if err != nil {
		return p, err
	}
	p.Base, p.Assigned, p.Used, p.Count = sum.Incoming, sum.Assigned, sum.Used, sum.People
	p.Available = max(0, sum.Incoming-sum.Assigned-sum.Held)
	p.TeamSpent = p.Used
	return p, nil
}

// creditDashboard 在已认证组织快照内按动作求交，分离发放记录、团队可分配额和个人用量。参数由工作区传入。
// 仅管理人员或持有明细授权的账号能访问团队成员的消费，员工不返回任何同事记录或申请。历史可追溯来源团队。
func creditDashboard(s *xorm.Session, a *monthlyAccess, now time.Time) (*CreditView, error) {
	month, _, end := creditMonth(now)
	out := &CreditView{Month: month, Ends: end, Admin: a.Admin, System: a.System, Mine: []CreditLine{}}
	var team Team
	found, err := s.SQL(`SELECT t.* FROM teams t JOIN team_members m ON t.id=m.team_id WHERE m.user_id=? AND t.organization_id=? AND t.status=?`, a.UserID, a.OrganizationID, StatusActive).Get(&team)
	if err != nil {
		return nil, err
	}
	if found {
		out.Team, out.TeamName = team.ID, team.Name
		if a.allows("quota.request", team.ID) {
			pool, e := monthlyTeamPool(s, a.OrganizationID, team.ID, now)
			if e != nil {
				return nil, e
			}
			out.Requestable = &pool.Available
		}
	}
	if a.Admin || a.allows("workflow.manage", "") || a.allows("cycle.confirm", "") {
		out.Warning = a.Warning
		totals, e := organizationTotals(s, a.OrganizationID, now)
		if e != nil {
			return nil, e
		}
		out.Totals = append(out.Totals, totals)
		var future []struct{ Starts time.Time }
		if e = s.SQL(`SELECT min(starts) AS starts FROM monthly_credit_issues WHERE org=? AND starts>=? AND state='scheduled'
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
        i.kind,i.funding,i.team_amount AS amount,i.personal,coalesce(p.consumed,0) AS spent,i.starts,i.ends,i.state`).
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

// CreditNotice 为组织审批时的只读预警，超出阈值不改变审批资格或阻塞自动发放。
type CreditNotice struct {
	Added     float64 `json:"added"`
	Delta     float64 `json:"delta"`
	Threshold float64 `json:"threshold"`
}

// monthlyNotice 根据同一生效月的已新增、本次新增与选填阈值生成提示。内部划转、未开启或尚未触及时不返回内容。
func monthlyNotice(threshold, added, delta float64) *CreditNotice {
	if threshold <= 0 || delta <= 0 || added+delta+1e-9 < threshold {
		return nil
	}
	return &CreditNotice{Added: added, Delta: delta, Threshold: threshold}
}
