package iam

import (
	"time"
	"xorm.io/xorm"
)

// PoolSource 按发布团队、表单和实际选项归集，不返回姓名或个人明细。未生效只计人数，不增加上限。
type PoolSource struct {
	Active   bool      `json:"active"`
	Shared   bool      `json:"shared,omitempty"`
	Form     string    `json:"form"`
	Title    string    `json:"title"`
	Start    time.Time `json:"start"`
	End      time.Time `json:"end"`
	Option   string    `json:"option"`
	Amount   *float64  `json:"amount,omitempty"`
	Count    int       `json:"count"`
	Pending  int       `json:"pending"`
	Assigned float64   `json:"assigned"`
	Spent    float64   `json:"spent"`
}

// 生效标记按每个方案的实际时间和发放状态计算，避免把重叠周期误当作同一个日期范围。
// poolSources 从已发布快照和真实周期读取授权团队的来源。只计团队及周期实际承担的拆分费用；部门提额和未归属支出不平摊到表单。
func poolSources(s *xorm.Session, org, team string, now time.Time) ([]PoolSource, error) {
	var facts []struct {
		InEffect int `xorm:"ineffect"`
		Shared   int
		Fid      string `xorm:"'fid'"`
		Title    string
		Begins   time.Time
		Ends     time.Time
		Options  []MonthlyOption `xorm:"json"`
		Choice   string
		Total    int
		Pending  int
		Assigned float64
		Spent    float64
	}
	err := s.SQL(`SELECT f.id AS fid,f.title,f.period_start AS begins,f.period_end AS ends,f.options,
		CASE WHEN p.id IS NOT NULL THEN a.option_id ELSE '' END AS choice,
		count(p.id) FILTER (WHERE p.status='active' AND p.start_at<=? AND p.end_at>?) AS ineffect,
        count(p.id) AS total,count(*)-count(p.id) AS pending,
		count(p.id) FILTER (WHERE a.parts>1) AS shared,
  coalesce(sum(CASE WHEN a.parts>1 THEN 0 ELSE p.base_budget+p.adjustment END),0) AS assigned,
  coalesce(sum(u.cost) FILTER (WHERE a.parts=1),0) AS spent
	FROM monthly_forms f JOIN monthly_entries e ON f.id=e.form_id AND e.team_id=?
	LEFT JOIN (SELECT x.*,count(*) OVER (PARTITION BY x.period_id) AS parts FROM monthly_awards x
    JOIN monthly_forms mf ON mf.id=x.form_id WHERE x.applied_at IS NOT NULL AND mf.organization_id=?) a
    ON a.form_id=f.id AND a.user_id=e.user_id
	LEFT JOIN budget_cycle_periods p ON p.id=a.period_id AND p.organization_id=f.organization_id AND p.user_id=e.user_id
		AND p.team_id=e.team_id AND p.status IN ('active','closed') AND p.start_at=f.period_start AND p.end_at=f.period_end
	LEFT JOIN LATERAL (SELECT sum(cost) AS cost FROM budget_cycle_usage WHERE period_id=p.id AND team_id=p.team_id AND ts<=?) u ON TRUE
	WHERE f.organization_id=? AND f.status='published' AND NOT f.voided AND f.studio AND f.linked
	GROUP BY f.id,choice ORDER BY f.period_start DESC,f.id,choice`, now, now, team, org, now, org).Find(&facts)
	if err != nil {
		return nil, err
	}
	out := make([]PoolSource, 0, len(facts))
	for _, r := range facts {
		o := benefitOption(&MonthlyForm{Options: r.Options}, r.Choice)
		// 多表共用同一笔个人消费，无法推断按表分摊。各表只归集自己发放的方案金额，独立提额保留在个人汇总。
		if r.Shared > 0 && o.AmountUSD != nil {
			r.Assigned += float64(r.Shared) * *o.AmountUSD
		}
		out = append(out, PoolSource{Active: r.InEffect > 0, Shared: r.Shared > 0, Form: r.Fid, Title: r.Title, Start: r.Begins, End: r.Ends, Option: o.Label, Amount: o.PoolUSD, Count: r.Total, Pending: r.Pending, Assigned: r.Assigned, Spent: r.Spent})
	}
	return out, nil
}
