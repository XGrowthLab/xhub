package iam

import (
	"time"

	"xorm.io/xorm"
)

// periodIdentity 在工作台和执行器中按人、精确区间与发放方式定位台账，防止同日起点及旧手工表覆盖新自动表。
type periodIdentity struct {
	user       string
	start, end int64
	automatic  bool
	ref        string
}

// closeManualPeriods 在组织串行事务中关闭到期台账，按尚有效的每期额度与已用额重建受影响成员的网关预算。
// 返回受影响的团队供刷新方案上限，保留个人历史消费和旧审批记录。组织外或已解除托管的用户不会被改写。
func closeManualPeriods(s *xorm.Session, org string, now time.Time) (map[string]bool, error) {
	var ended []BudgetCyclePeriod
	if err := s.Where("organization_id=? AND end_at<=? AND status IN ('active','blocked')", org, now).Find(&ended); err != nil {
		return nil, err
	}
	teams := map[string]bool{}
	if len(ended) == 0 {
		return teams, nil
	}
	for _, p := range ended {
		teams[p.TeamID] = true
	}
	// 先计算幸存的总额再关闭，确保到期的 consumed 从当前投影移除，不能转嫁给较长期次。
	if _, err := s.Exec(`WITH remaining AS (
 SELECT e.user_id,MIN(p.start_at) AS begins,coalesce(sum(p.base_budget+p.adjustment),0) AS cap,coalesce(sum(p.consumed),0) AS spent
 FROM budget_cycle_enrollments e LEFT JOIN budget_cycle_periods p ON p.user_id=e.user_id AND p.organization_id=e.organization_id AND p.status='active' AND p.end_at>?
 WHERE e.organization_id=? AND e.status='managed' AND EXISTS (SELECT 1 FROM budget_cycle_periods x WHERE x.user_id=e.user_id
 AND x.organization_id=e.organization_id AND x.end_at<=? AND x.status='active') GROUP BY e.user_id)
 UPDATE users u SET max_budget=r.cap,spend=r.spent,budget_period_start=coalesce(r.begins,?) FROM remaining r WHERE u.id=r.user_id`, now, org, now, now); err != nil {
		return nil, err
	}
	_, err := s.Exec("UPDATE budget_cycle_periods SET status='closed' WHERE organization_id=? AND end_at<=? AND status IN ('active','blocked')", org, now)
	return teams, err
}

// syncManualPools 在边界到达时仅处理有变动的受托团队，已有窗口的固定上限不因插入短期翻倍或重置。
// 参数 teams 来自本次关账和新发名单。按方案汇总时剔除到期权益的用量与计入额，已消费金额转入历史，不影响累计模式。
// 首次开户复用上级容量校验，超出组织预算时保持暂停。返回数据库故障，由调用者回滚整个调度事务。
func syncManualPools(s *xorm.Session, org string, now time.Time, teams map[string]bool) error {
	if len(teams) == 0 {
		return nil
	}
	var owners []Team
	if err := s.SQL("SELECT * FROM teams WHERE organization_id=? AND cycle_mode IN ('plan','fixed') ORDER BY id FOR UPDATE", org).Find(&owners); err != nil {
		return err
	}
	for _, owner := range owners {
		if !teams[owner.ID] {
			continue
		}
		var live struct {
			Begins time.Time
			Total  int
		}
		if _, err := s.SQL("SELECT min(start_at) AS begins,count(*) AS total FROM budget_cycle_periods WHERE organization_id=? AND team_id=? AND status IN ('active','blocked') AND start_at<=? AND end_at>?", org, owner.ID, now, now).Get(&live); err != nil {
			return err
		}
		if live.Total == 0 {
			if err := movePoolWindow(s, owner.ID, now, 0); err != nil {
				return err
			}
			continue
		}
		pool, err := readCyclePool(s, org, owner.ID, now)
		if err != nil {
			return err
		}
		if owner.CycleMode == "fixed" {
			// 固定池只在上一轮完全结束后重置，窗口重叠期间沿用同一笔预算和全部消费。
			var prior bool
			if _, err = s.SQL("SELECT EXISTS(SELECT 1 FROM budget_cycle_periods WHERE organization_id=? AND team_id=? AND status='active' AND end_at>?)", org, owner.ID, now).Get(&prior); err != nil {
				return err
			}
			limit := owner.CycleFixed + pool.Extra
			if prior && owner.BudgetPeriodStart != nil {
				if owner.MaxBudget != nil && *owner.MaxBudget > limit {
					if _, err = s.Exec("UPDATE teams SET max_budget=? WHERE id=?", limit, owner.ID); err != nil {
						return err
					}
				}
				continue
			}
			if err = checkPoolRoom(s, org, map[string]float64{owner.ID: limit}); err != nil {
				if err != ErrQuotaAllocation {
					return err
				}
				limit = 0
			}
			if err = movePoolWindow(s, owner.ID, live.Begins, limit); err != nil {
				return err
			}
			continue
		}
		if err = movePlanPool(s, org, owner.ID, live.Begins, pool.Derived+pool.Extra); err != nil {
			return err
		}
	}
	return nil
}

// movePlanPool 将按方案汇总的团队切到全部有效窗口，保留未分摊的团队消费，排除已到期的个人分摊。
// 参数为事务、组织、团队、仍有效的最早起点与新上限。原始累计不得减少，明细异常时返回冲突。
func movePlanPool(s *xorm.Session, org, team string, begin time.Time, limit float64) error {
	res, err := s.Exec(`WITH amount AS (
 SELECT COALESCE(sum(e.cost),0)-COALESCE(sum(x.expired),0) AS cost
 FROM usage_events e LEFT JOIN LATERAL (SELECT sum(c.amount) AS expired FROM budget_cycle_charges c
 JOIN budget_cycle_periods p ON p.id=c.period_id WHERE c.event_id=e.id AND p.status='closed') x ON TRUE
 WHERE e.team_id=? AND e.ts>=?)
 UPDATE teams SET spend=amount.cost,cycle_carried=cycle_carried+spend-amount.cost,max_budget=?,budget_period_start=?
 FROM amount WHERE id=? AND organization_id=? AND cycle_carried+spend>=amount.cost`, team, begin, limit, begin, team, org)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return monthlyError("monthly_conflict", "pool")
	}
	return nil
}

// scheduleManualRows 在当前时刻枚举已发布且仍有效的时间区间。仅按表单名单建账，兼容旧单期策略和中途重启。
// 参数为组织策略、写事务和业务时钟。返回本轮新建与需要重试的个人周期，不重新创建已发或已过期的记录。
func scheduleManualRows(s *xorm.Session, p *BudgetCyclePolicy, now time.Time, teams map[string]bool) ([]BudgetCyclePeriod, error) {
	// 旧单期部署只有策略记录。首次到达时登记原始区间和修订号，不能凭更晚的排期重新发放。
	if p.NextRunAt.Equal(p.EffectiveAt) && p.ManualEnd.After(now) {
		if _, err := s.Exec("INSERT INTO budget_cycle_windows(organization_id,start_at,end_at,revision) VALUES(?,?,?,?) ON CONFLICT DO NOTHING", p.OrganizationID, p.EffectiveAt, *p.ManualEnd, p.Revision); err != nil {
			return nil, err
		}
	}
	var missing []BudgetCyclePeriod
	if err := s.SQL(`SELECT DISTINCT w.organization_id,e.user_id,e.name,e.email,e.team_id,e.team_name,w.start_at,w.end_at,w.revision AS policy_revision,
 (f.auto_publisher<>'') AS automatic, CASE WHEN f.quota_month<>'' THEN f.id ELSE '' END AS credit_ref FROM budget_cycle_windows w
 JOIN monthly_forms f ON f.organization_id=w.organization_id AND f.period_start=w.start_at AND f.period_end=w.end_at
 JOIN monthly_entries e ON e.form_id=f.id
 WHERE w.organization_id=? AND w.start_at<=? AND w.end_at>? AND f.studio AND f.linked AND f.status='published' AND NOT f.voided
 AND (f.quota_month='' OR EXISTS(SELECT 1 FROM team_members tm WHERE tm.team_id=e.team_id AND tm.user_id=e.user_id))
 AND NOT EXISTS(SELECT 1 FROM budget_cycle_periods b WHERE b.organization_id=w.organization_id AND b.user_id=e.user_id
 AND b.start_at=w.start_at AND b.end_at=w.end_at AND b.automatic=(f.auto_publisher<>'') AND b.credit_ref=CASE WHEN f.quota_month<>'' THEN f.id ELSE '' END)
 ORDER BY w.start_at,w.end_at,e.user_id,e.team_id`, p.OrganizationID, now, now).Find(&missing); err != nil {
		return nil, err
	}
	seen := map[periodIdentity]bool{}
	for _, row := range missing {
		k := periodIdentity{row.UserID, row.StartAt.UnixMicro(), row.EndAt.UnixMicro(), row.Automatic, row.CreditRef}
		if seen[k] {
			continue
		}
		seen[k] = true
		row.ID = newID()
		row.Timezone = "Asia/Shanghai"
		row.Status = "blocked"
		row.Reason = "budget_cycle_not_ready"
		row.Revision = 1
		if _, err := s.Insert(&row); err != nil {
			return nil, err
		}
		teams[row.TeamID] = true
	}
	var retry []BudgetCyclePeriod
	err := s.Where("organization_id=? AND start_at<=? AND end_at>? AND status='blocked' AND reason NOT IN ('cycle_waiting','cycle_failed')", p.OrganizationID, now, now).Asc("start_at", "end_at", "automatic", "credit_ref", "user_id").Find(&retry)
	return retry, err
}

// reconcileManualWindows 由后台任务及惰性准入共同调用。传入持锁事务、手工策略和业务时间，按真实边界关账、发放再重排唤醒。
// 同一人可同时保有多份额度。不同区间或审批来源必须独立计算和重试；SQL 错误回滚整个组织事务。
func reconcileManualWindows(s *xorm.Session, p *BudgetCyclePolicy, now time.Time) error {
	if budgetCycleRetryDeferred(p, now) {
		return nil
	}
	org := p.OrganizationID
	teams, err := closeManualPeriods(s, org, now)
	if err != nil {
		return err
	}
	if err = activateScheduledCredits(s, org, now, teams); err != nil {
		return err
	}
	rows, err := scheduleManualRows(s, p, now, teams)
	if err != nil {
		return err
	}
	if err = syncManualPools(s, org, now, teams); err != nil {
		return err
	}
	for i := 0; i < len(rows); {
		head := rows[i]
		j := i + 1
		for j < len(rows) && rows[j].StartAt.Equal(head.StartAt) && rows[j].EndAt.Equal(head.EndAt) && rows[j].Automatic == head.Automatic && rows[j].CreditRef == head.CreditRef {
			j++
		}
		if err = issuePeriodGroup(s, rows[i:j], now, !head.Automatic); err != nil {
			return err
		}
		count := 0
		for _, row := range rows[i:j] {
			if row.Status == "active" {
				count++
			}
		}
		if count > 0 {
			if err = writeAudit(s, Actor{Kind: "system"}, Audit{Action: "budget_cycle.execute", ObjectType: "organization", ObjectID: org, Detail: map[string]any{"period_start": head.StartAt, "period_end": head.EndAt, "member_count": count, "automatic": head.Automatic}}); err != nil {
				return err
			}
		}
		i = j
	}
	if _, err = s.Exec(`UPDATE budget_cycle_enrollments e SET status='stopped' WHERE e.organization_id=? AND e.starts_at<=? AND e.status='managed'
 AND NOT EXISTS(SELECT 1 FROM budget_cycle_periods p WHERE p.organization_id=e.organization_id AND p.user_id=e.user_id AND p.status IN ('active','blocked') AND p.end_at>?)`, org, now, now); err != nil {
		return err
	}
	// 纯到期时没有发放回执，也要记下剩余的团队上限及已下发额。
	// 快照保留原团队标识。部门已经删除或迁移时不再写它的历史，不能让它阻塞其他部门关账。
	if len(teams) > 0 {
		var liveTeams []string
		ids := make([]string, 0, len(teams))
		for team := range teams {
			ids = append(ids, team)
		}
		if err = s.Table("teams").Where("organization_id=?", org).In("id", ids).Cols("id").Asc("id").Find(&liveTeams); err != nil {
			return err
		}
		for _, team := range liveTeams {
			if err = recordPool(s, org, team, now); err != nil {
				return err
			}
		}
	}
	if err = nextManualBoundary(s, p, now); err != nil {
		return err
	}
	stamp := now.UTC()
	p.LastAttemptAt = &stamp
	_, err = s.ID(org).Cols("enabled", "revision", "next_run_at", "manual_end", "effective_at", "last_attempt_at").Update(p)
	return err
}

// combinedBalance 是重叠期的本人余额摘要，最早到期时间仅统计仍有余额的周期，不包括待发放、已到期和其他成员。
type combinedBalance struct {
	Count       int        `json:"count"`
	Available   float64    `json:"available"`
	FirstEnd    *time.Time `json:"first_end,omitempty"`
	FirstAmount float64    `json:"first_amount"`
}

// personalBalance 供工作台按访问者、去重后的个人台账和当前时刻汇总实际可用额。
// 各表同一周期仅计一次，已耗尽的区间不提示扣减，只有一个有效周期时沿用原卡片。纯计算不调整预算。
func personalBalance(periods []BudgetCyclePeriod, user string, now time.Time) *combinedBalance {
	var result combinedBalance
	for _, p := range periods {
		if user == "" || p.UserID != user || p.Status != "active" || p.StartAt.After(now) || !p.EndAt.After(now) {
			continue
		}
		result.Count++
		left := p.BaseBudget + p.Adjustment - p.Spend
		result.Available += left
		if left <= 0 {
			continue
		}
		if result.FirstEnd == nil || p.EndAt.Before(*result.FirstEnd) {
			until := p.EndAt
			result.FirstEnd = &until
			result.FirstAmount = 0
		}
		if result.FirstEnd.Equal(p.EndAt) {
			result.FirstAmount += left
		}
	}
	if result.Count < 2 {
		return nil
	}
	result.Available = max(0, result.Available)
	result.FirstAmount = min(result.Available, result.FirstAmount)
	return &result
}
