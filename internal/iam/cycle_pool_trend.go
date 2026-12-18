package iam

import (
	"encoding/json"
	"math"
	"sort"
	"time"
	"xorm.io/xorm"
)

// poolEvent 是老版本已发批次、已通过调整的汇总增量。仅在内存中恢复趋势，不修改历史账本。
type poolEvent struct {
	at                time.Time
	ceiling, assigned float64
}

// rebuildPoolSeries 按确认事件顺序还原老池，最后一笔必须与当前上限及已下发值同时相符，否则放弃整段推算。
func rebuildPoolSeries(p CyclePool, events []poolEvent) []PoolSample {
	if p.Limit == nil || len(events) == 0 {
		return nil
	}
	sort.SliceStable(events, func(i, j int) bool { return events[i].at.Before(events[j].at) })
	var out []PoolSample
	var cap, assigned float64
	for i, e := range events {
		if e.at.Before(p.Start) || !e.at.Before(p.End) {
			return nil
		}
		cap += e.ceiling
		assigned += e.assigned
		if i+1 < len(events) && events[i+1].at.Equal(e.at) {
			continue
		}
		if cap < 0 || assigned < 0 {
			return nil
		}
		value := cap
		out = append(out, PoolSample{Observed: e.at, Starts: p.Start, Ceiling: &value, Assigned: assigned, Mode: "reconstructed"})
	}
	if math.Abs(cap-*p.Limit) > 1e-8 || math.Abs(assigned-p.Assigned) > 1e-8 {
		return nil
	}
	return out
}

// legacyPoolSeries 为尚未开始存快照的原方案池重建本期事件。只读取原团队、同一周期的成功回执和终审投票，排除失败及未确认明细。
func legacyPoolSeries(s *xorm.Session, org string, p CyclePool) ([]PoolSample, error) {
	var grants []struct {
		Form   string
		Member string
		Choice string
		Moment time.Time
		Amount float64
	}
	if err := s.SQL(`SELECT d.form_id AS form,d.user_id AS member,a.option_id AS choice,d.updated_at AS moment,d.amount FROM cycle_dispatches d
 JOIN monthly_awards a ON a.form_id=d.form_id AND a.user_id=d.user_id
 JOIN budget_cycle_periods b ON b.id=a.period_id WHERE d.state='applied' AND b.organization_id=? AND b.team_id=? AND b.start_at=? AND b.end_at=?`, org, p.Team, p.Start, p.End).Find(&grants); err != nil {
		return nil, err
	}
	var tickets []CycleTicket
	if err := s.Where("org=? AND team=? AND start_at=? AND end_at=? AND state='applied' AND kind IN ('increase','change','department')", org, p.Team, p.Start, p.End).Find(&tickets); err != nil {
		return nil, err
	}
	var events []poolEvent
	original := map[string]string{}
	cache := map[string]MonthlyForm{}
	for _, t := range tickets {
		b := t.Payload
		if len(b.Votes) == 0 {
			return nil, nil
		}
		event := poolEvent{at: b.Votes[len(b.Votes)-1].At, assigned: b.Accepted}
		switch t.Kind {
		case "department":
			event.ceiling = b.Accepted
			event.assigned = 0
		case "change":
			original[t.FormID+":"+t.Requester] = b.Original
			prev, err := poolContribution(s, t.FormID, b.Original, cache)
			if err != nil {
				return nil, err
			}
			next, err := poolContribution(s, t.FormID, b.Target, cache)
			if err != nil {
				return nil, err
			}
			event.ceiling = next - prev
		}
		events = append(events, event)
	}
	for _, g := range grants {
		if before := original[g.Form+":"+g.Member]; before != "" {
			g.Choice = before
		}
		contribution, err := poolContribution(s, g.Form, g.Choice, cache)
		if err != nil {
			return nil, err
		}
		events = append(events, poolEvent{g.Moment, contribution, g.Amount})
	}
	return rebuildPoolSeries(p, events), nil
}

// poolWithSpending 以实际快照和有消费日的末笔请求为采样点，使用一次有索引的时间段聚合计算每段金额。
// 分期重新累计，避免逐点扫描全部历史。按方案管理的团队扣除该时刻已过期的分摊，固定池保留共享预算内的全部消费。
func poolWithSpending(s *xorm.Session, org, team string, points []PoolSample, since, now time.Time) ([]PoolSample, error) {
	if len(points) == 0 {
		return nil, nil
	}
	var days []struct{ Moment time.Time }
	if err := s.SQL(`SELECT MAX(ts) AS moment FROM usage_events WHERE organization_id=? AND team_id=? AND ts>=? AND ts<=? AND cost<>0 GROUP BY date_trunc('day',ts AT TIME ZONE 'Asia/Shanghai') ORDER BY moment`, org, team, since, now).Find(&days); err != nil {
		return nil, err
	}
	var expanded []PoolSample
	for i, v := range points {
		if !v.Observed.Before(since) {
			expanded = append(expanded, v)
		}
		for _, d := range days {
			if i+1 >= len(points) || !d.Moment.After(v.Observed) || !d.Moment.Before(points[i+1].Observed) || !v.Starts.Equal(points[i+1].Starts) {
				continue
			}
			v.Observed = d.Moment
			expanded = append(expanded, v)
		}
	}
	if len(expanded) == 0 {
		return nil, nil
	}
	// 高频变更时每小时保留最后一次观察，限制图表体积和结算表访问次数。
	if len(expanded) > 300 {
		collapsed := []PoolSample{}
		for i, v := range expanded {
			if i+1 < len(expanded) && expanded[i+1].Observed.Truncate(time.Hour).Equal(v.Observed.Truncate(time.Hour)) {
				continue
			}
			collapsed = append(collapsed, v)
		}
		expanded = collapsed
	}
	var result []struct{ Cost float64 }
	planPoints := []int{}
	stamps, starts := make([]time.Time, len(expanded)), make([]time.Time, len(expanded))
	for i, v := range expanded {
		if v.Mode != "fixed" {
			planPoints = append(planPoints, i+1)
		}
		stamps[i] = v.Observed
		starts[i] = v.Starts
	}
	times, err := json.Marshal(stamps)
	if err != nil {
		return nil, err
	}
	bounds, err := json.Marshal(starts)
	if err != nil {
		return nil, err
	}
	modes, err := json.Marshal(planPoints)
	if err != nil {
		return nil, err
	}
	err = s.SQL(`WITH samples AS (SELECT i,at::timestamptz AS observed,bound::timestamptz AS begins FROM ROWS FROM(jsonb_array_elements_text(?::jsonb),jsonb_array_elements_text(?::jsonb)) WITH ORDINALITY AS s(at,bound,i)),
 intervals AS (SELECT *,lag(observed) OVER(PARTITION BY begins ORDER BY i) AS prev FROM samples)
 SELECT SUM(cost) OVER (PARTITION BY begins ORDER BY i) -
 CASE WHEN i IN (SELECT value::bigint FROM jsonb_array_elements_text(?::jsonb)) THEN
 COALESCE((SELECT SUM(c.amount) FROM budget_cycle_periods p JOIN budget_cycle_charges c ON c.period_id=p.id JOIN usage_events e ON e.id=c.event_id
 WHERE p.organization_id=? AND p.team_id=? AND p.end_at<=observed AND p.end_at>begins AND e.ts>=begins AND e.team_id=p.team_id),0) ELSE 0 END AS cost FROM (
 SELECT i,begins,observed,coalesce((SELECT SUM(e.cost) FROM usage_events e WHERE e.organization_id=? AND e.team_id=? AND e.ts>=begins AND e.ts<=observed AND e.ts>coalesce(prev,begins-interval '1 microsecond')),0) AS cost FROM intervals) a ORDER BY i`, string(times), string(bounds), string(modes), org, team, org, team).Find(&result)
	if err != nil {
		return nil, err
	}
	if len(result) != len(expanded) {
		return nil, ErrInvalid
	}
	for i := range result {
		expanded[i].Used = result[i].Cost
	}
	return expanded, nil
}
