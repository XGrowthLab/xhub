package iam

import (
	"context"
	"errors"
	"math"
	"time"
	"xorm.io/xorm"
)

// isMonthlyTeam 供团队编辑、预算准入和发放判断上限所有者；旧空值不启用月度托管。
func isMonthlyTeam(mode string) bool { return mode == "plan" || mode == "fixed" }

// installTeamCeiling 在审批事务内安装新的当期上限并检查所有上下级及预留，冲突时由调用者撤销整笔变更。
func installTeamCeiling(s *xorm.Session, team string, target float64) error {
	if !budgetCycleAmount(target) {
		return monthlyError("budget_cycle_allocation", "team")
	}
	if _, err := s.Exec("UPDATE teams SET max_budget=? WHERE id=? AND cycle_mode IN ('plan','fixed')", target, team); err != nil {
		return err
	}
	return validatePoolTree(s, team)
}

// validatePoolTree 用真实团队准入树校验本次调整，业务冲突返回可本地化错误，数据库故障原样返回。
func validatePoolTree(s *xorm.Session, team string) error {
	err := validateQuota(s, "team", team)
	if errors.Is(err, ErrQuotaAllocation) {
		return monthlyError("budget_cycle_allocation", "pool")
	}
	return err
}

// movePoolWindow 在持有团队行锁时滚动窗口。按原始账单时刻重算本期，保留精确累计，明细无法覆盖累计时拒绝切换。
func movePoolWindow(s *xorm.Session, id string, start time.Time, limit float64) error {
	if !budgetCycleAmount(limit) {
		return monthlyError("budget_cycle_allocation", "pool")
	}
	result, err := s.Exec(`WITH amounts AS (SELECT COALESCE(SUM(cost),0) AS current_cost FROM usage_events WHERE team_id=? AND ts>=?)
 UPDATE teams SET max_budget=?,budget_period_start=?,cycle_carried=cycle_carried+spend-amounts.current_cost,spend=amounts.current_cost
 FROM amounts WHERE id=? AND cycle_carried+spend>=amounts.current_cost`, id, start, limit, start, id)
	if err != nil {
		return err
	}
	if n, err := result.RowsAffected(); err != nil {
		return err
	} else if n != 1 {
		return monthlyError("monthly_conflict", "pool")
	}
	return nil
}

// validCeilingInput 供额度池写事务校验管理员提交的来源和互斥金额，保持累计上限为空、为零与沿用原值的差别。
// 不访问数据库，返回 false 时外层直接拒绝请求，避免固定金额靠已批增量抵消负数。
func validCeilingInput(in StudioCommand) bool {
	if in.Kind == "cumulative" {
		return in.Amount == 0 && (in.CumulativeLimit == nil || (!in.ClearLimit && budgetCycleAmount(*in.CumulativeLimit)))
	}
	if in.CumulativeLimit != nil || in.ClearLimit {
		return false
	}
	return in.Kind == "fixed" && budgetCycleAmount(in.Amount) || in.Kind == "plan" && in.Amount == 0
}

// saveTeamPool 在工作区写事务内切换一个团队的上限来源，使用从读取快照生成的指纹防止覆盖其他管理员或新发放。
// 恢复累计模式默认沿用原上限，管理员可指定新上限，保留全部累计消费。固定值及方案汇总只接管当前期，未来按组织日历刷新，绝不提高组织上限。
func saveTeamPool(s *xorm.Session, a *monthlyAccess, in StudioCommand, now time.Time) error {
	if !a.Admin || !a.allows("pool.read", in.Team) {
		return monthlyError("monthly_forbidden", "pool")
	}
	if !validCeilingInput(in) || !quotaText(in.Reason, 1000, true) || in.Team == "" {
		return monthlyError("monthly_invalid", "pool")
	}
	var team Team
	ok, err := s.SQL("SELECT * FROM teams WHERE id=? AND organization_id=? AND status=? FOR UPDATE", in.Team, in.Org, StatusActive).Get(&team)
	if err != nil {
		return err
	}
	if !ok {
		return monthlyError("monthly_not_found", "team")
	}
	p, err := readCyclePool(s, in.Org, in.Team, now)
	if err != nil {
		return err
	}
	if in.Version != p.Version || in.Previous != p.Fingerprint {
		return monthlyError("monthly_conflict", "pool")
	}
	if err = recordPoolValue(s, in.Org, p, now.Add(-time.Microsecond)); err != nil {
		return err
	}
	if in.Kind == "cumulative" {
		ceiling := p.Original
		if in.ClearLimit {
			ceiling = nil
		} else if in.CumulativeLimit != nil {
			ceiling = in.CumulativeLimit
		}
		// 在同一锁内恢复历史消费并安装唯一上限，任一预算树校验失败会整笔回滚。
		_, err = s.Exec(`UPDATE teams SET cycle_mode='cumulative',max_budget=?,cycle_original=NULL,cycle_fixed=0,
            spend=spend+cycle_carried,cycle_carried=0,budget_period_start=NULL,cycle_version=cycle_version+1 WHERE id=?`, ceiling, team.ID)
	} else {
		// 首次建方案前允许先保存基础设置。没有生效周期时仅保存来源，绝不提前安装可用余额。
		limit := p.Derived + p.Extra
		if in.Kind == "fixed" {
			limit = in.Amount + p.Extra
		}
		if !budgetCycleAmount(limit) {
			return monthlyError("budget_cycle_allocation", "pool")
		}
		if !p.Active && in.Kind == "fixed" {
			if e := checkPoolRoom(s, in.Org, map[string]float64{team.ID: limit}); e != nil {
				if errors.Is(e, ErrQuotaAllocation) {
					return monthlyError("budget_cycle_allocation", "pool")
				}
				return e
			}
		}
		if p.Active && limit+1e-9 < math.Max(p.Assigned, p.Used) {
			return monthlyError("budget_cycle_allocation", "pool")
		}
		// 首次启用前只保存方案，不提前刷新累计消费或提高准入上限。
		_, err = s.Exec(`UPDATE teams SET cycle_original=CASE WHEN cycle_mode IN ('fixed','plan') THEN cycle_original ELSE max_budget END,
 cycle_mode=?,cycle_fixed=?,cycle_version=cycle_version+1 WHERE id=?`, in.Kind, in.Amount, team.ID)
		if err == nil && p.Active {
			if in.Kind == "plan" {
				err = movePlanPool(s, in.Org, team.ID, p.Start, limit)
			} else {
				err = movePoolWindow(s, team.ID, p.Start, limit)
			}
		}
	}
	if err != nil {
		return err
	}
	if err = validatePoolTree(s, team.ID); err != nil {
		return err
	}
	return recordPool(s, in.Org, in.Team, now)
}

// fitsFixedPools 仅计算组织层可保留的金额。固定团队新周期不继承上期个人余额，其他团队的现存额度和预留仍然保留。
// 参数来自同一事务已计入冻结金额的预算树。缺失组织或下级关系不完整时返回错误，不默认放行。
func fitsFixedPools(org *quotaNode, projected map[string]float64) error {
	if org == nil {
		return ErrNotFound
	}
	if org.Limit == nil {
		return nil
	}
	room := *org.Limit - org.Spend
	for _, child := range org.Children {
		if amount, ok := projected[child.ID]; child.Kind == "team" && ok {
			room -= amount
		} else if child.Limit != nil {
			room -= math.Max(0, *child.Limit-child.Spend)
		} else {
			unused, err := quotaUnused(child)
			if err != nil {
				return err
			}
			room -= unused
		}
	}
	if room < -1e-9 {
		return ErrQuotaAllocation
	}
	return nil
}

// checkPoolRoom 供首次配置及到期刷新复核本次团队总预算，复用组织的实时预留，数据库故障不得被当作预算不足吞掉。
func checkPoolRoom(s *xorm.Session, org string, projected map[string]float64) error {
	nodes, err := quotaTree(s)
	if err != nil {
		return err
	}
	if err = applyBudgetHolds(s, nodes); err != nil {
		return err
	}
	return fitsFixedPools(nodes["org:"+org], projected)
}

// rollPoolWindows 由到期执行器在个人发放之前调用，仅刷新显式托管的团队。无有效日历或没有确认方案时关闭新增调用。
func rollPoolWindows(s *xorm.Session, org string, start time.Time, enabled bool) error {
	var teams []Team
	if err := s.SQL("SELECT * FROM teams WHERE organization_id=? AND cycle_mode IN ('plan','fixed') ORDER BY id FOR UPDATE", org).Find(&teams); err != nil {
		return err
	}
	// 全部待滚动的团队一次性校验，避免按数据库顺序争抢组织最后一笔余额。冲突时保留配置、暂停可用上限，直到管理员重新核对。
	projected := map[string]float64{}
	for _, team := range teams {
		if team.BudgetPeriodStart != nil && !team.BudgetPeriodStart.Before(start) {
			continue
		}
		projected[team.ID] = 0
		if team.CycleMode == "fixed" {
			projected[team.ID] = team.CycleFixed
		}
	}
	if enabled && len(projected) > 0 {
		if e := checkPoolRoom(s, org, projected); e != nil {
			if !errors.Is(e, ErrQuotaAllocation) {
				return e
			}
			enabled = false
		}
	}
	for _, team := range teams {
		if team.BudgetPeriodStart != nil && !team.BudgetPeriodStart.Before(start) {
			continue
		}
		limit := 0.0
		if enabled && team.CycleMode == "fixed" {
			limit = team.CycleFixed
		}
		if err := movePoolWindow(s, team.ID, start, limit); err != nil {
			return err
		}
	}
	return nil
}

// poolContribution 按已确认的表单版本求本次新增的团队额度。未计入、缺失和零均不会提升团队上限。
func poolContribution(s *xorm.Session, form, option string, cache map[string]MonthlyForm) (float64, error) {
	f, ok := cache[form]
	if !ok {
		found, err := s.ID(form).Get(&f)
		if err != nil {
			return 0, err
		}
		if !found || !f.Studio || !f.Linked || f.Voided {
			return 0, nil
		}
		cache[form] = f
	}
	if value := benefitOption(&f, option).PoolUSD; value != nil {
		return *value, nil
	}
	return 0, nil
}

// raisePlanPools 在发放保存点内按确认选项增加同周期投影，后续额度树校验失败时与个人额度一起回滚。
func raisePlanPools(s *xorm.Session, periods []BudgetCyclePeriod, awards map[string][]monthlyAward) error {
	cache := map[string]MonthlyForm{}
	delta := map[string]float64{}
	for _, p := range periods {
		for _, a := range awards[p.ID] {
			if a.FormID == "" || (a.AppliedAt != nil && a.Decision != "automatic") {
				continue
			}
			extra, err := poolContribution(s, a.FormID, a.OptionID, cache)
			if err != nil {
				return err
			}
			delta[p.TeamID] += extra
		}
	}
	for team, amount := range delta {
		if _, err := s.Exec("UPDATE teams SET max_budget=max_budget+? WHERE id=? AND cycle_mode='plan' AND organization_id=?", amount, team, periods[0].OrganizationID); err != nil {
			return err
		}
	}
	return nil
}

// PoolSample 记录同一时间点的部门上限、在生效个人额度和本期实际用量。没有快照的历史不回填零。
type PoolSample struct {
	Observed time.Time `json:"at"`
	Starts   time.Time `json:"start"`
	Ceiling  *float64  `json:"limit"`
	Assigned float64   `json:"assigned"`
	Used     float64   `json:"used"`
	Mode     string    `json:"mode"`
}

// recordPool 在额度变动事务末尾读取实际成功的投影，失败回滚时不会留下虚假的快照。
func recordPool(s *xorm.Session, org, team string, now time.Time) error {
	p, err := readCyclePool(s, org, team, now)
	if err != nil {
		return err
	}
	return recordPoolValue(s, org, p, now)
}

// recordPoolValue 持久保存已授权部门的汇总值，同一事务内多次改变仅保留最后值，未生效时不制造历史点。
func recordPoolValue(s *xorm.Session, org string, p CyclePool, now time.Time) error {
	if !p.Active || p.Start.After(now) {
		return nil
	}
	_, err := s.Exec(`INSERT INTO cycle_pool_history(org,team,observed,starts,ceiling,assigned,mode) VALUES(?,?,?,?,?,?,?)
 ON CONFLICT(org,team,observed) DO UPDATE SET ceiling=excluded.ceiling,assigned=excluded.assigned,mode=excluded.mode`, org, p.Team, now, p.Start, p.Limit, p.Assigned, p.Mode)
	return err
}

// poolHistory 只为单个有读权限的团队按需加载时间序列。按北京时间逐日合并真实快照和账单变化，不把今天的上限倒推到过去。
func (db *DB) poolHistory(ctx context.Context, by Actor, in StudioCommand) (StudioResult, error) {
	var out StudioResult
	if in.Version != 7 && in.Version != 30 && in.Version != 90 {
		return out, monthlyError("monthly_invalid", "days")
	}
	s := db.session(ctx)
	defer s.Close()
	if err := s.Begin(); err != nil {
		return out, err
	}
	defer s.Rollback()
	if _, err := s.Exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"); err != nil {
		return out, err
	}
	a, err := monthlyAccessFor(s, by, in.Org)
	if err != nil {
		return out, err
	}
	if !a.allows("pool.read", in.Team) {
		return out, monthlyError("monthly_forbidden", "pool")
	}
	now := db.BudgetCycleNow()
	p, err := readCyclePool(s, in.Org, in.Team, now)
	if err != nil {
		return out, err
	}
	since := now.AddDate(0, 0, -int(in.Version))
	// 查询前一条快照供范围首日消费定位，避免将今天的限额倒推到过去。
	var points []PoolSample
	err = s.SQL(`SELECT observed,starts,ceiling,assigned,mode FROM cycle_pool_history WHERE org=? AND team=? AND observed<=? AND observed>=coalesce((SELECT max(observed) FROM cycle_pool_history WHERE org=? AND team=? AND observed<=?),?) ORDER BY observed`, in.Org, in.Team, now, in.Org, in.Team, since, since).Find(&points)
	if err != nil {
		return out, err
	}
	if p.Active {
		if p.Mode == "" && p.Count > 0 && (len(points) == 0 || points[len(points)-1].Starts.Before(p.Start)) {
			prior, e := legacyPoolSeries(s, in.Org, p)
			if e != nil {
				return out, e
			}
			points = append(points, prior...)
		}
		points = append(points, PoolSample{now, p.Start, p.Limit, p.Assigned, p.Used, p.Mode})
	}
	out.Trend, err = poolWithSpending(s, in.Org, in.Team, points, since, now)
	if err != nil {
		return out, err
	}
	return out, s.Commit()
}
