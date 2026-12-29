package iam

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/sunqirui1987/xhub/internal/exportxlsx"
	"xorm.io/xorm"
)

// BudgetCycleUsage 是报表区间内按周期和消费时部门分组的实际账单；不把调岗前账单迁移到新部门。
type BudgetCycleUsage struct {
	PeriodID         string  `xorm:"'period_id'" json:"period_id"`
	UserID           string  `xorm:"'user_id'" json:"user_id"`
	TeamID           string  `xorm:"'team_id'" json:"team_id"`
	TeamName         string  `xorm:"'team_name'" json:"team_name"`
	Requests         int64   `json:"requests"`
	PromptTokens     int64   `xorm:"'prompt_tokens'" json:"prompt_tokens"`
	CompletionTokens int64   `xorm:"'completion_tokens'" json:"completion_tokens"`
	CostUSD          float64 `xorm:"'cost_usd'" json:"cost_usd"`
}

// BudgetCycleExportAdjustment 是可公开的调整快照，不导出幂等键；操作人姓名同时保存，避免仅有不可读ID。
type BudgetCycleExportAdjustment struct {
	ID        string    `json:"id"`
	PeriodID  string    `xorm:"'period_id'" json:"period_id"`
	Amount    float64   `json:"amount"`
	Reason    string    `json:"reason"`
	ActorID   string    `xorm:"'actor_id'" json:"actor_id"`
	ActorName string    `xorm:"'actor_name'" json:"actor_name"`
	CreatedAt time.Time `xorm:"'created_at'" json:"created_at"`
}

// BudgetCycleReport 将额度上限与实际用量分表保存；跨周期的上限绝不相加，Usage仅统计RangeStart/End内已入账消费。
// Periods保留完整周期额度和起止，Adjustments列出这些周期的调整事实；适用于独立报表及月度用量附表。
type BudgetCycleReport struct {
	OrganizationID string                        `json:"organization_id"`
	RangeStart     time.Time                     `json:"range_start"`
	RangeEnd       time.Time                     `json:"range_end"`
	Periods        []BudgetCyclePeriod           `json:"periods"`
	Usage          []BudgetCycleUsage            `json:"usage"`
	Adjustments    []BudgetCycleExportAdjustment `json:"adjustments"`
}

// BudgetCycleExport 给周期报表增加不可变版本；生成新版才能包含迟到入账，历史下载始终重新验权。
type BudgetCycleExport struct {
	BudgetCycleReport
	ID        string    `json:"id"`
	Version   int64     `json:"version"`
	CreatedAt time.Time `json:"created_at"`
}

// budgetCycleExportRecord 保存JSON快照而不保存重复XLSX；删除用户或团队不级联删除历史财务证据。
type budgetCycleExportRecord struct {
	ID             string `xorm:"pk 'id'"`
	OrganizationID string `xorm:"'organization_id'"`
	Version        int64
	ActorID        string `xorm:"'actor_id'"`
	Snapshot       string
	CreatedAt      time.Time `xorm:"'created_at'"`
}

// TableName 返回周期导出表名，供xorm使用，无副作用。
func (budgetCycleExportRecord) TableName() string { return "budget_cycle_exports" }

// validateBudgetCycleExportRange 限定明确的左闭右开统计区间，最多366天；不依赖服务器本地时区或隐含当前月份。
func validateBudgetCycleExportRange(start, end time.Time) error {
	if start.IsZero() || end.IsZero() || !end.After(start) || end.Sub(start) > 366*24*time.Hour {
		return monthlyError("monthly_invalid", "range")
	}
	return nil
}

// budgetCycleReportRows 在调用者已建立的快照事务内查询周期、账单和调整；ids为nil表示全授权范围，空切片表示无人员。
// creditRef 非空时只导出该方案的实际发放及其获批个人提额。筛选在数量限制之前生效，避免同月其他来源占用名额。
// 每个查询同时约束组织、周期成员和各自的扣款团队，超过上限报错而不悄悄截断；不刷新额度、不写账单。
func budgetCycleReportRows(s *xorm.Session, a *monthlyAccess, orgID string, start, end time.Time, ids []string, creditRef string) (*BudgetCycleReport, error) {
	if err := validateBudgetCycleExportRange(start, end); err != nil {
		return nil, err
	}
	all, teams := a.scope("usage.export")
	if !all && len(teams) == 0 {
		return nil, monthlyError("monthly_forbidden", "usage.export")
	}
	out := &BudgetCycleReport{OrganizationID: orgID, RangeStart: start, RangeEnd: end, Periods: []BudgetCyclePeriod{}, Usage: []BudgetCycleUsage{}, Adjustments: []BudgetCycleExportAdjustment{}}
	if ids != nil && len(ids) == 0 {
		return out, nil
	}
	if !all && creditRef == "" {
		// 月度来源固定在扣款团队，调岗后不能把新密钥当作旧部门的越权消费。只有历史周期仍按调用团队验权。
		// 调岗后本部门可能有真实消费，但周期起点属于无权查看的旧部门；不能把这类账单静默漏掉后导出成零。
		// 此完整财务报表要求同时覆盖额度快照和消费部门；明确拒绝并由覆盖两部门的管理员导出，不扩大财务角色。
		check := s.Table("usage_events").Alias("e").Join("INNER", "budget_cycle_periods p", "p.user_id=e.user_id AND p.organization_id=e.organization_id AND e.ts>=p.start_at AND e.ts<p.end_at AND p.credit_ref=''").Select("e.id").Where("e.organization_id=? AND e.ts>=? AND e.ts<?", orgID, start, end).In("e.team_id", teams).NotIn("p.team_id", teams)
		if ids != nil {
			check.In("e.user_id", ids)
		}
		var inaccessible []struct {
			ID int64 `xorm:"id"`
		}
		if err := check.Limit(1).Find(&inaccessible); err != nil {
			return nil, err
		}
		if len(inaccessible) > 0 {
			return nil, monthlyError("budget_cycle_report_scope_conflict", "usage.export")
		}
	}
	query := s.Where("organization_id=? AND start_at<? AND end_at>?", orgID, end, start)
	if creditRef != "" {
		// 提额有独立扣款台账，按关联方案纳入费用；通用提额和同人其他方案始终排除。
		query.And("(credit_ref=? OR id IN (SELECT period_id FROM monthly_credit_issues WHERE org=? AND form_id=? AND kind='increase' AND state='applied' AND period_id<>''))", creditRef, orgID, creditRef)
	}
	if !all {
		query.In("team_id", teams)
	}
	if ids != nil {
		query.In("user_id", ids)
	}
	if err := query.Asc("start_at", "user_id").Limit(10001).Find(&out.Periods); err != nil {
		return nil, err
	}
	if len(out.Periods) > 10000 {
		return nil, monthlyError("monthly_participant_limit", "cycle_periods")
	}
	if len(out.Periods) == 0 {
		return out, nil
	}
	periodIDs := make([]string, len(out.Periods))
	for i := range out.Periods {
		p := &out.Periods[i]
		periodIDs[i] = p.ID
		p.TotalBudget = p.BaseBudget + p.Adjustment
		p.CanAdjust = false
	}
	// 使用实际拆分金额，次数与 Token 只计一次，迟到入账也只进入其原始周期；时间范围另作交集，不能重算整期消费。
	usage := s.Table("budget_cycle_usage").Alias("e").Join("INNER", "budget_cycle_periods p", "p.id=e.period_id").Select("p.id AS period_id,e.user_id,e.team_id,max(e.team_alias) AS team_name,sum(e.requests) AS requests,coalesce(sum(e.prompt_tokens),0) AS prompt_tokens,coalesce(sum(e.completion_tokens),0) AS completion_tokens,coalesce(sum(e.cost),0) AS cost_usd").Where("e.organization_id=? AND e.ts>=? AND e.ts<?", orgID, start, end).In("p.id", periodIDs)
	if !all {
		usage.In("e.team_id", teams)
	}
	if err := usage.GroupBy("p.id,e.user_id,e.team_id").Asc("p.id", "e.team_id").Limit(10001).Find(&out.Usage); err != nil {
		return nil, err
	}
	if len(out.Usage) > 10000 {
		return nil, monthlyError("monthly_participant_limit", "cycle_usage")
	}
	if err := s.Table("budget_cycle_adjustments").Alias("a").Join("LEFT", "users u", "u.id=a.actor_id").Select("a.id,a.period_id,a.amount,a.reason,a.actor_id,coalesce(u.name,'') AS actor_name,a.created_at").Where("a.organization_id=?", orgID).In("a.period_id", periodIDs).Asc("a.created_at", "a.id").Limit(10001).Find(&out.Adjustments); err != nil {
		return nil, err
	}
	if len(out.Adjustments) > 10000 {
		return nil, monthlyError("monthly_participant_limit", "cycle_adjustments")
	}
	return out, validateBudgetCycleReport(out)
}

// validateBudgetCycleReport 在入库前验证所有XLSX字段和关联，阻止不可下载的版本残留；旧下载同样检查损坏快照。
func validateBudgetCycleReport(report *BudgetCycleReport) error {
	if report == nil {
		return monthlyError("monthly_invalid", "cycle_report")
	}
	if err := validateBudgetCycleExportRange(report.RangeStart, report.RangeEnd); err != nil {
		return err
	}
	periods := make(map[string]BudgetCyclePeriod, len(report.Periods))
	validNumber := func(v float64) bool { return !math.IsNaN(v) && !math.IsInf(v, 0) }
	for _, p := range report.Periods {
		if p.OrganizationID != report.OrganizationID || p.ID == "" || !p.EndAt.After(p.StartAt) || !p.StartAt.Before(report.RangeEnd) || !p.EndAt.After(report.RangeStart) {
			return monthlyError("monthly_invalid", "cycle_period")
		}
		if _, exists := periods[p.ID]; exists {
			return monthlyError("monthly_invalid", "cycle_period")
		}
		periods[p.ID] = p
		for _, v := range []string{p.ID, p.UserID, p.Name, p.Email, p.TeamID, p.TeamName, p.Timezone, p.Status, p.Reason} {
			if exportxlsx.ValidateText(v) != nil {
				return monthlyError("monthly_invalid", "cycle_period")
			}
		}
		if !validNumber(p.BaseBudget) || !validNumber(p.Adjustment) || !validNumber(p.TotalBudget) {
			return monthlyError("monthly_invalid", "cycle_budget")
		}
	}
	for _, u := range report.Usage {
		p, ok := periods[u.PeriodID]
		if !ok || u.UserID != p.UserID || !validNumber(u.CostUSD) {
			return monthlyError("monthly_invalid", "cycle_usage")
		}
		if exportxlsx.ValidateText(u.TeamName) != nil || exportxlsx.ValidateText(u.TeamID) != nil {
			return monthlyError("monthly_invalid", "cycle_usage")
		}
	}
	for _, a := range report.Adjustments {
		if _, ok := periods[a.PeriodID]; !ok || !validNumber(a.Amount) {
			return monthlyError("monthly_invalid", "cycle_adjustment")
		}
		for _, v := range []string{a.ID, a.ActorID, a.ActorName, a.Reason} {
			if exportxlsx.ValidateText(v) != nil {
				return monthlyError("monthly_invalid", "cycle_adjustment")
			}
		}
	}
	return nil
}

// budgetCycleReportAccess 重新验证整份快照的当前导出权限；撤权或团队范围缩小即拒绝整份，不静默改写旧文件。
func budgetCycleReportAccess(a *monthlyAccess, report *BudgetCycleReport) error {
	all, teams := a.scope("usage.export")
	if report.OrganizationID != a.OrganizationID || (!all && len(teams) == 0) {
		return monthlyError("monthly_forbidden", "usage.export")
	}
	for _, p := range report.Periods {
		if !a.allows("usage.export", p.TeamID) {
			return monthlyError("monthly_forbidden", "usage.export")
		}
	}
	for _, u := range report.Usage {
		if !a.allows("usage.export", u.TeamID) {
			return monthlyError("monthly_forbidden", "usage.export")
		}
	}
	return validateBudgetCycleReport(report)
}

// CreateBudgetCycleExport 创建无需表单也可使用的周期用量快照；组织自定义usage.export角色只能导出其动作范围。
// 事务与账单写锁分离，包含无消费周期；金额与调整完整保留，失败回滚快照和审计，不能生成半份报表。
func (db *DB) CreateBudgetCycleExport(ctx context.Context, by Actor, orgID string, start, end time.Time) (*BudgetCycleExport, error) {
	if err := validateBudgetCycleExportRange(start, end); err != nil {
		return nil, err
	}
	var out BudgetCycleExport
	err := db.budgetCycleExportTx(ctx, orgID, func(s *xorm.Session) error {
		a, err := monthlyAccessFor(s, by, orgID)
		if err != nil {
			return err
		}
		report, err := budgetCycleReportRows(s, a, orgID, start, end, nil, "")
		if err != nil {
			return err
		}
		var version int64
		if _, err = s.SQL("SELECT coalesce(max(version),0)+1 FROM budget_cycle_exports WHERE organization_id=?", orgID).Get(&version); err != nil {
			return err
		}
		out = BudgetCycleExport{BudgetCycleReport: *report, ID: newID(), Version: version, CreatedAt: db.BudgetCycleNow()}
		data, err := json.Marshal(out)
		if err != nil {
			return err
		}
		record := budgetCycleExportRecord{ID: out.ID, OrganizationID: orgID, Version: version, ActorID: by.ID, Snapshot: string(data), CreatedAt: out.CreatedAt}
		if _, err = s.Insert(&record); err != nil {
			return err
		}
		return writeAudit(s, by, Audit{Action: "budget_cycle.export", ObjectType: "budget_cycle_export", ObjectID: out.ID, Detail: map[string]any{"organization_id": orgID, "version": version, "period_count": len(out.Periods), "range_start": start, "range_end": end}})
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// GetBudgetCycleExport 读取不可变JSON并重新检查组织和各部门导出权限；同一编号不会因补记账单改变内容。
func (db *DB) GetBudgetCycleExport(ctx context.Context, by Actor, id string) (*BudgetCycleExport, error) {
	s := db.session(ctx)
	defer s.Close()
	var record budgetCycleExportRecord
	found, err := s.ID(id).Get(&record)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, monthlyError("monthly_not_found", "export_id")
	}
	a, err := monthlyAccessFor(s, by, record.OrganizationID)
	if err != nil {
		return nil, err
	}
	var out BudgetCycleExport
	if json.Unmarshal([]byte(record.Snapshot), &out) != nil || out.ID != id || out.OrganizationID != record.OrganizationID || out.Version != record.Version {
		return nil, monthlyError("monthly_invalid", "snapshot")
	}
	if err = budgetCycleReportAccess(a, &out.BudgetCycleReport); err != nil {
		return nil, err
	}
	return &out, nil
}

// budgetCycleExportTx 以独立组织导出锁建立一致读快照，不持有账务全局锁；版本冲突有限重试三次。
// fn在事务内读取授权并写快照/审计，所有错误回滚；数据库超时返回原错误供HTTP隐藏内部诊断。
func (db *DB) budgetCycleExportTx(ctx context.Context, orgID string, fn func(*xorm.Session) error) error {
	for attempt := 0; attempt < 3; attempt++ {
		err := func() error {
			s := db.session(ctx)
			defer s.Close()
			if err := s.Begin(); err != nil {
				return err
			}
			defer s.Rollback()
			for _, statement := range []string{"SET TRANSACTION ISOLATION LEVEL REPEATABLE READ", "SET LOCAL statement_timeout = '15s'", "SET LOCAL lock_timeout = '5s'"} {
				if _, err := s.Exec(statement); err != nil {
					return err
				}
			}
			if _, err := s.Exec("SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':budget-cycle-export:' || ?,864209732))", orgID); err != nil {
				return err
			}
			if err := fn(s); err != nil {
				return err
			}
			return s.Commit()
		}()
		if err == nil {
			return nil
		}
		var pg *pgconn.PgError
		if !errors.As(err, &pg) || (pg.Code != "40001" && pg.Code != "40P01" && !(pg.Code == "23505" && pg.ConstraintName == "budget_cycle_exports_organization_id_version_key")) {
			return err
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
	}
	return monthlyError("monthly_conflict", "export_version")
}
