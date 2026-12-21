package iam

import (
	"context"
	_ "embed"
	"math"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"xorm.io/xorm"
)

// budgetCycleSchemaSQL 为现有实例追加组织规则、成员托管、周期台账及调整流水，不改写旧预算。
//
//go:embed budget_cycle_schema.sql
var budgetCycleSchemaSQL string

// normalizeBudgetCycleInput 校验完整配置并复制切片；保存和预览共用，非法金额、重复目标和无归属覆盖拒绝。
func normalizeBudgetCycleInput(in BudgetCycleInput) (BudgetCycleInput, error) {
	if err := validateBudgetCycleSchedule(in.Schedule); err != nil {
		return in, err
	}
	if in.ManualStart != nil || in.ManualEnd != nil || in.AddWindow || in.ReplaceStart != nil || in.ReplaceEnd != nil {
		if err := normalizeManualCycle(&in); err != nil {
			return in, err
		}
	}
	if !budgetCycleAmount(in.DefaultBudget) || in.Revision < 0 {
		return in, monthlyError("monthly_invalid", "default_budget")
	}
	if (len(in.UserIDs) == 0 && !in.FromForms) || len(in.UserIDs) > MaxBulkUserBudgets {
		return in, monthlyError("monthly_participant_limit", "user_ids")
	}
	in.UserIDs = slices.Clone(in.UserIDs)
	in.Overrides = slices.Clone(in.Overrides)
	if in.Overrides == nil {
		in.Overrides = []BudgetCycleOverride{}
	}
	seen := map[string]bool{}
	for _, id := range in.UserIDs {
		if id == "" || id != strings.TrimSpace(id) || seen[id] {
			return in, monthlyError("monthly_invalid", "user_ids")
		}
		seen[id] = true
	}
	used := map[string]bool{}
	for _, v := range in.Overrides {
		if !seen[v.UserID] || used[v.UserID] || !budgetCycleAmount(v.Budget) {
			return in, monthlyError("monthly_invalid", "overrides")
		}
		used[v.UserID] = true
	}
	sort.Strings(in.UserIDs)
	sort.Slice(in.Overrides, func(i, j int) bool { return in.Overrides[i].UserID < in.Overrides[j].UserID })
	return in, nil
}

// budgetCycleAmount 判断金额是否可存储的非负有限USD；纯校验不四舍五入真实账单。
func budgetCycleAmount(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0) && v >= 0 && v <= 1e12
}

// budgetCycleBase 返回指定用户覆盖金额或组织默认金额；输入已校验，不将零解释为无限额。
func budgetCycleBase(in BudgetCycleInput, id string) float64 {
	for _, v := range in.Overrides {
		if v.UserID == id {
			return v.Budget
		}
	}
	return in.DefaultBudget
}

// budgetCycleInput 复制策略为执行输入；内部执行共用，不含生效时间或数据库状态。
func budgetCycleInput(p *BudgetCyclePolicy) BudgetCycleInput {
	return BudgetCycleInput{Schedule: p.Schedule, DefaultBudget: p.DefaultBudget, UserIDs: p.UserIDs, Overrides: p.Overrides, Revision: p.Revision, Enabled: p.Enabled}
}

// budgetCycleAccess 复用活跃组织成员/管理员校验并读取既有团队管理员范围；不把表单财务角色扩展为预算权限。
func budgetCycleAccess(s *xorm.Session, by Actor, org string) (*monthlyAccess, []string, error) {
	a, err := monthlyAccessFor(s, by, org)
	if err != nil {
		return nil, nil, err
	}
	var teams []string
	err = s.Table("team_members").Alias("m").Join("INNER", "teams t", "t.id=m.team_id").Where("m.user_id=? AND m.role=? AND t.organization_id=? AND t.status=?", by.ID, TeamAdmin, org, StatusActive).Cols("m.team_id").Find(&teams)
	return a, teams, err
}

// budgetCycleUserTeam 查询唯一有效团队；无团队、跨组织、停用或多团队均返回明确归属错误，不猜测根账户。
func budgetCycleUserTeam(s *xorm.Session, id, org string) (*User, *Team, error) {
	var u User
	ok, err := s.ID(id).Get(&u)
	if err != nil {
		return nil, nil, err
	}
	if !ok || !u.Active() {
		return nil, nil, monthlyError("budget_cycle_member_inactive", "user_ids")
	}
	var teams []Team
	if err = s.SQL(`SELECT t.* FROM teams t JOIN team_members m ON m.team_id=t.id WHERE m.user_id=?`, id).Find(&teams); err != nil {
		return nil, nil, err
	}
	if len(teams) != 1 || teams[0].OrganizationID != org || teams[0].Status != StatusActive {
		return &u, nil, monthlyError("budget_cycle_ownership", "user_ids")
	}
	return &u, &teams[0], nil
}

// budgetCycleManagedWrite 拒绝旧个人额度或个人刷新入口修改托管投影；组织周期停用后仍保留防绕过约束。
func budgetCycleManagedWrite(s *xorm.Session, userID string) error {
	found, err := s.ID(userID).Exist(new(budgetCycleEnrollment))
	if err != nil {
		return err
	}
	if found {
		return monthlyError("budget_cycle_managed", "max_budget")
	}
	return nil
}

// budgetCycleReadPeriods 按当前既有预算管理范围或本人查询台账；历史成员必须同时满足快照团队与当前归属，防止转岗泄露。
// now只影响展示状态，不改变持久化时间边界；账单以冻结组织、用户和原始TS统计，不依赖当前用户spend。
func budgetCycleReadPeriods(s *xorm.Session, by Actor, org string, now time.Time, latest bool) ([]BudgetCyclePeriod, error) {
	a, teams, err := budgetCycleAccess(s, by, org)
	if err != nil {
		return nil, err
	}
	rows := []BudgetCyclePeriod{}
	query := s.Where("organization_id=?", org)
	// 设置概览取所有生效期及每人最新一期，不把持续增长的历史账本全量加载后再丢弃。
	if latest {
		query.And("(start_at<=? AND end_at>? OR id IN (SELECT DISTINCT ON (user_id) id FROM budget_cycle_periods WHERE organization_id=? ORDER BY user_id,start_at DESC,end_at DESC))", now, now, org)
	}
	if !a.Admin {
		if len(teams) == 0 {
			query.And("user_id=?", by.ID)
		} else {
			query.And("(user_id=? OR (team_id IN (SELECT m.team_id FROM team_members m WHERE m.user_id=? AND m.role=?) AND user_id IN (SELECT tm.user_id FROM team_members tm WHERE tm.team_id IN (SELECT am.team_id FROM team_members am WHERE am.user_id=? AND am.role=?))))", by.ID, by.ID, TeamAdmin, by.ID, TeamAdmin)
		}
	}
	if err = query.Desc("start_at").Asc("user_id").Limit(10001).Find(&rows); err != nil {
		return nil, err
	}
	if len(rows) > 10000 {
		return nil, monthlyError("monthly_participant_limit", "periods")
	}
	if err = budgetCycleUsage(s, rows); err != nil {
		return nil, err
	}
	// 关联方案的人工调整要经过模板流程。批量提取当期编号，避免每行额外查询。
	var linked []string
	if err = s.SQL("SELECT a.period_id FROM monthly_awards a JOIN monthly_forms f ON a.form_id=f.id WHERE f.studio AND f.organization_id=? AND a.applied_at IS NOT NULL AND f.period_start<=? AND f.period_end>?", org, now, now).Find(&linked); err != nil {
		return nil, err
	}
	locked := map[string]bool{}
	for _, id := range linked {
		locked[id] = true
	}
	for i := range rows {
		p := &rows[i]
		p.TotalBudget = p.BaseBudget + p.Adjustment
		if !now.Before(p.EndAt) && (p.Status == "active" || p.Status == "blocked") {
			p.Status = "closed"
		}
		p.CanAdjust = !a.Monthly && !locked[p.ID] && p.Status == "active" && !now.Before(p.StartAt) && now.Before(p.EndAt) && (a.Admin || slices.Contains(teams, p.TeamID))
	}
	if a.Monthly {
		return rows, nil
	}
	if err = budgetCycleReleaseFlags(s, by, org, rows, a.Admin, now); err != nil {
		return nil, err
	}
	return rows, nil
}

// budgetCycleUsage 一次聚合可见周期的实际账单、Token和对账差额；原TS范围保持迟到补扣归属，未发生请求仍保留零。
func budgetCycleUsage(s *xorm.Session, rows []BudgetCyclePeriod) error {
	if len(rows) == 0 {
		return nil
	}
	ids := make([]string, len(rows))
	for i, p := range rows {
		ids[i] = p.ID
	}
	var totals []struct {
		ID               string `xorm:"id"`
		Spend            float64
		Requests         int64
		PromptTokens     int64 `xorm:"prompt_tokens"`
		CompletionTokens int64 `xorm:"completion_tokens"`
	}
	// 费用分摊视图包含人工补记。不能只按时间区间关联，否则交叉时重复统计。
	q := `SELECT p.id,coalesce(sum(u.cost),0) AS spend,coalesce(sum(u.requests),0) AS requests,coalesce(sum(u.prompt_tokens),0) AS prompt_tokens,coalesce(sum(u.completion_tokens),0) AS completion_tokens FROM budget_cycle_periods p LEFT JOIN budget_cycle_usage u ON u.period_id=p.id WHERE p.id IN (` + strings.TrimRight(strings.Repeat("?,", len(ids)), ",") + `) GROUP BY p.id`
	args := make([]any, len(ids))
	for i, id := range ids {
		args[i] = id
	}
	if err := s.SQL(q, args...).Find(&totals); err != nil {
		return err
	}
	values := map[string]int{}
	for i := range rows {
		values[rows[i].ID] = i
	}
	for _, v := range totals {
		i := values[v.ID]
		rows[i].Spend = v.Spend
		rows[i].Requests = v.Requests
		rows[i].PromptTokens = v.PromptTokens
		rows[i].CompletionTokens = v.CompletionTokens
	}
	return nil
}

// ListBudgetCyclePeriods 供本人及现有预算管理员读取完整历史；不触发新额度发放，不向财务填报角色暗授管理权限。
func (db *DB) ListBudgetCyclePeriods(ctx context.Context, by Actor, org string, now time.Time) ([]BudgetCyclePeriod, error) {
	s := db.session(ctx)
	defer s.Close()
	return budgetCycleReadPeriods(s, by, org, now, false)
}

// GetBudgetCycle 返回设置及可见最新周期；配置名单仅向组织/平台管理员提供，普通员工不泄露他人金额。
func (db *DB) GetBudgetCycle(ctx context.Context, by Actor, org string, now time.Time) (*BudgetCycleView, error) {
	s := db.session(ctx)
	defer s.Close()
	a, teamsForLimit, err := budgetCycleAccess(s, by, org)
	if err != nil {
		return nil, err
	}
	out := &BudgetCycleView{RequestTeams: teamsForLimit, CanManage: a.Admin, Members: []MonthlyMember{}, Periods: []BudgetCyclePeriod{}, Warnings: []string{"budget_cycle_parent_modes"}}
	if err = teamLimitView(s, a, teamsForLimit, out, now); err != nil {
		return nil, err
	}
	if a.Admin {
		var p BudgetCyclePolicy
		ok, err := s.ID(org).Get(&p)
		if err != nil {
			return nil, err
		}
		if ok {
			out.Policy = &p
		}
		if err = s.SQL(`SELECT u.id,u.name,u.email,m.team_id FROM users u JOIN team_members m ON m.user_id=u.id JOIN teams t ON t.id=m.team_id WHERE t.organization_id=? AND t.status=? AND u.status=? ORDER BY u.name,u.id LIMIT 10001`, org, StatusActive, StatusActive).Find(&out.Members); err != nil {
			return nil, err
		}
		if len(out.Members) > 10000 {
			return nil, monthlyError("monthly_participant_limit", "members")
		}
	}
	rows, err := budgetCycleReadPeriods(s, by, org, now, true)
	if err != nil {
		return nil, err
	}
	seen := map[string]bool{}
	for _, p := range rows {
		if !seen[p.UserID] {
			out.Periods = append(out.Periods, p)
			seen[p.UserID] = true
		}
	}
	return out, nil
}

// validateBudgetCycleAdjustment 校验调整命令的金额、理由与幂等键；不允许零调整或无限金额制造无效流水。
func validateBudgetCycleAdjustment(in BudgetCycleAdjustmentInput) error {
	if math.IsNaN(in.Amount) || math.IsInf(in.Amount, 0) || in.Amount == 0 || math.Abs(in.Amount) > 1e12 {
		return monthlyError("monthly_invalid", "amount")
	}
	if in.Revision < 1 || strings.TrimSpace(in.Reason) == "" || utf8.RuneCountInString(in.Reason) > 1000 {
		return monthlyError("monthly_invalid", "reason")
	}
	if strings.TrimSpace(in.IdempotencyKey) != in.IdempotencyKey || len(in.IdempotencyKey) < 1 || len(in.IdempotencyKey) > 128 {
		return monthlyError("monthly_invalid", "idempotency_key")
	}
	return nil
}

// budgetCycleBudgetsEqual 比较增量编辑中的预算是否实际变化；nil只等于nil，零金额仍是明确禁止消费。
// 单人资料和团队角色编辑可携带未改预算，不应因此阻止停用、改名等既有管理流程。
func budgetCycleBudgetsEqual(a, b *float64) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}
