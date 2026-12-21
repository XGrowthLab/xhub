package iam

import (
	"context"
	"encoding/json"
	"errors"
	"sort"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"xorm.io/xorm"
)

// monthlyExportRecord 保存只读报表快照；Snapshot 是 JSON 文本，读取时校验其组织、表单及动作归属。
type monthlyExportRecord struct {
	ID             string `xorm:"pk 'id'"`
	FormID         string `xorm:"'form_id'"`
	OrganizationID string `xorm:"'organization_id'"`
	Kind           string
	Version        int64
	ActorID        string `xorm:"'actor_id'"`
	Snapshot       string
	CreatedAt      time.Time `xorm:"'created_at'"`
}

// TableName 返回导出快照表名；由 xorm 调用，无副作用。
func (monthlyExportRecord) TableName() string { return "monthly_exports" }

// monthlyExportAction 把已知报表种类映射到独立权限；未知值拒绝，不能默认降级为选择表。
func monthlyExportAction(kind string) (string, error) {
	switch kind {
	case "choices":
		return "entry.export", nil
	case "usage":
		return "usage.export", nil
	default:
		return "", monthlyError("monthly_invalid", "kind")
	}
}

// CreateMonthlyExport 按实时权限产生完整且不可变的报表快照；选择表和用量表使用各自动作，不沿用查看权限。
// 返回版本化 JSON 数据供 HTTP 编码为 XLSX；包含未填与零用量员工，记录审计但不修改任何预算。
func (db *DB) CreateMonthlyExport(ctx context.Context, by Actor, formID, kind string) (*MonthlyExport, error) {
	return db.createMonthlySnapshot(ctx, by, formID, kind, nil)
}

// CreateFilteredMonthlyExport 按前台当前筛选到的人员生成独立快照，调用者仍需独立导出权限。
// 拒绝空列表和重复编号，不能让一次范围错误降级成导出全员。
func (db *DB) CreateFilteredMonthlyExport(ctx context.Context, by Actor, formID, kind string, ids []string) (*MonthlyExport, error) {
	valid, err := monthlyIDs(ids, 1000, "user_ids")
	if err != nil || len(valid) == 0 {
		return nil, monthlyError("monthly_invalid", "user_ids")
	}
	return db.createMonthlySnapshot(ctx, by, formID, kind, valid)
}

// createMonthlySnapshot 在同一事务内重读导出范围并构造选择或用量快照。
// ids 为 nil 仅用于原有全量路径，指定员工有任意一人越权或已不在名单则整次拒绝。
func (db *DB) createMonthlySnapshot(ctx context.Context, by Actor, formID, kind string, ids []string) (*MonthlyExport, error) {
	action, err := monthlyExportAction(kind)
	if err != nil {
		return nil, err
	}
	var out MonthlyExport
	err = db.monthlyExportTx(ctx, formID, func(s *xorm.Session) error {
		f, a, err := monthlyReadForm(s, by, formID)
		if err != nil {
			return err
		}
		if f.Voided || f.Status != "published" {
			return monthlyError("monthly_not_open", "status")
		}
		entries, err := monthlyEntriesFor(s, f, a, action, false, db.BudgetCycleNow())
		if err != nil {
			return err
		}
		if ids != nil {
			people := map[string]bool{}
			for _, id := range ids {
				people[id] = true
			}
			filtered := make([]MonthlyEntry, 0, len(ids))
			for _, e := range entries {
				if people[e.UserID] {
					filtered = append(filtered, e)
				}
			}
			if len(filtered) != len(ids) {
				return monthlyError("monthly_forbidden", action)
			}
			entries = filtered
		}
		rows := make([]MonthlyExportRow, 0, len(entries))
		for _, e := range entries {
			e.CanSubmit = false
			e.CanSupplement = false
			rows = append(rows, MonthlyExportRow{MonthlyEntry: e})
		}
		var report *BudgetCycleReport
		if kind == "usage" {
			// 同一快照内只取名册授权范围。自然月主表与附表复用同一次拆账查询，避免不同方案按日期重算全部消费。
			people := make([]string, len(entries))
			for i, e := range entries {
				people[i] = e.UserID
			}
			report, err = budgetCycleReportRows(s, a, f.OrganizationID, f.PeriodStart, f.PeriodEnd, people, formCreditRef(*f))
			if err != nil {
				return err
			}
			if f.QuotaMonth != "" {
				err = fillCreditUsage(rows, report.Usage)
			} else {
				rows, err = monthlyUsageRows(s, f, a, entries)
			}
			if err != nil {
				return err
			}
		}
		// 只补充已获独立导出授权的行；审批中及仅确认未到期的方案不能被财务当成已执行。
		var awards []monthlyAward
		if f.Linked {
			if err = s.Where("form_id=? AND applied_at IS NOT NULL", f.ID).Find(&awards); err != nil {
				return err
			}
		}
		executed := map[string]monthlyAward{}
		for _, a := range awards {
			executed[a.UserID] = a
		}
		for j := range rows {
			r := &rows[j]
			r.Reimbursement = benefitOption(f, r.EffectiveOptionID).Reimbursement
			if a, ok := executed[r.UserID]; ok {
				opt := benefitOption(f, a.OptionID)
				r.Executed = &opt
				r.AppliedAt = a.AppliedAt
			}
		}
		if f.Studio {
			// 比较同一导出人、同类报表的上一版；只比较本次有权导出的行，不泄露已撤销范围。
			var last monthlyExportRecord
			ok, er := s.Where("form_id=? AND actor_id=? AND kind=?", f.ID, by.ID, kind).Desc("version").Get(&last)
			if er != nil {
				return er
			}
			prev := map[[2]string]MonthlyExportRow{}
			if ok {
				var saved MonthlyExport
				if er = json.Unmarshal([]byte(last.Snapshot), &saved); er != nil {
					return er
				}
				for _, r := range saved.Rows {
					prev[[2]string{r.UserID, r.UsageTeamID}] = r
				}
			}
			for i := range rows {
				r := &rows[i]
				r.OriginalLabel = benefitOption(f, r.OriginalOption).Label
				r.ReimburseNote = benefitOption(f, r.EffectiveOptionID).ReimbursementText
				if r.Executed != nil {
					r.ReimburseNote = r.Executed.ReimbursementText
				}
				r.Change = "version_new"
				if old, found := prev[[2]string{r.UserID, r.UsageTeamID}]; found {
					r.Change = "version_same"
					if monthlyExportChanged(old, *r) {
						r.Change = "version_changed"
					}
				}
			}
		}
		var version int64
		if _, err = s.SQL(`SELECT coalesce(max(version),0)+1 FROM monthly_exports WHERE form_id=?`, formID).Get(&version); err != nil {
			return err
		}
		snapshotForm := *f
		snapshotForm.AudienceLimited = !a.covers(action, f)
		monthlyExportFormScope(&snapshotForm, rows)
		out = MonthlyExport{ID: newID(), FormID: f.ID, OrganizationID: f.OrganizationID, Kind: kind, Version: version, CreatedAt: time.Now(), PeriodStart: f.PeriodStart, PeriodEnd: f.PeriodEnd, Form: snapshotForm, Rows: rows}
		out.CycleReport = report
		if err = validateMonthlyExport(&out); err != nil {
			return err
		}
		data, err := json.Marshal(out)
		if err != nil {
			return err
		}
		row := monthlyExportRecord{ID: out.ID, FormID: f.ID, OrganizationID: f.OrganizationID, Kind: kind, Version: version, ActorID: by.ID, Snapshot: string(data), CreatedAt: out.CreatedAt}
		if _, err = s.Insert(&row); err != nil {
			return err
		}
		return writeAudit(s, by, Audit{Action: "monthly.export.create", ObjectType: "monthly_export", ObjectID: out.ID, Detail: map[string]any{"organization_id": f.OrganizationID, "form_id": f.ID, "kind": kind, "version": version, "row_count": len(rows)}})
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}

// fillCreditUsage 将同一份月度方案附表的真实扣款按成员累加到待导出的主表。输入行来自冻结名册，零消费行保留原团队。
// 若账单团队与名册不一致或找不到该成员，返回错误以回滚快照；仅修改当前事务的返回副本。
func fillCreditUsage(rows []MonthlyExportRow, usage []BudgetCycleUsage) error {
	index := make(map[string]*MonthlyExportRow, len(rows))
	for i := range rows {
		r := &rows[i]
		if _, duplicate := index[r.UserID]; duplicate {
			return monthlyError("monthly_invalid", "usage_rows")
		}
		r.UsageTeamID, r.UsageTeamName = r.TeamID, r.TeamName
		index[r.UserID] = r
	}
	for _, line := range usage {
		r := index[line.UserID]
		if r == nil || r.TeamID != line.TeamID {
			return monthlyError("budget_cycle_report_scope_conflict", "usage.export")
		}
		r.Requests += line.Requests
		r.PromptTokens += line.PromptTokens
		r.CompletionTokens += line.CompletionTokens
		r.CostUSD += line.CostUSD
	}
	return nil
}

// monthlyExportChanged 比较同一人员、同一归属团队两版快照的选择、执行时间与用量。
// 供导出标记变动；即使答卷未修改，迟到的费用或只增加一次零费用调用也要标记，无写入副作用。
func monthlyExportChanged(old, current MonthlyExportRow) bool {
	if old.Revision != current.Revision || old.Verified != current.Verified || old.Requests != current.Requests ||
		old.CostUSD != current.CostUSD || old.PromptTokens != current.PromptTokens || old.CompletionTokens != current.CompletionTokens {
		return true
	}
	if old.AppliedAt == nil || current.AppliedAt == nil {
		return old.AppliedAt != current.AppliedAt
	}
	return !old.AppliedAt.Equal(*current.AppliedAt)
}

// monthlyExportFormScope 将导出表单的名单和计数限制到实际返回行；创建和下载快照均调用，避免元数据泄露其他部门成员。
// 参数 f 是导出副本而非数据库配置，rows 已通过独立导出动作授权；去重人员并排序，保留零用量行且不修改原表单范围。
func monthlyExportFormScope(f *MonthlyForm, rows []MonthlyExportRow) {
	f.MyEntry = nil
	f.Permissions = []string{}
	users, teams := map[string]struct{}{}, map[string]struct{}{}
	for _, row := range rows {
		users[row.UserID] = struct{}{}
		if row.TeamID != "" {
			teams[row.TeamID] = struct{}{}
		}
	}
	f.UserIDs = make([]string, 0, len(users))
	for id := range users {
		f.UserIDs = append(f.UserIDs, id)
	}
	f.TeamIDs = make([]string, 0, len(teams))
	for id := range teams {
		f.TeamIDs = append(f.TeamIDs, id)
	}
	sort.Strings(f.UserIDs)
	sort.Strings(f.TeamIDs)
	f.ParticipantCount = len(users)
}

// monthlyUsageRows 汇总参与者在所选周期内的实际账单；同时限制发布时参与者范围和调用时组织/团队范围。
// 已调岗用户按账单的 team_id 分行，不把旧部门消费重归当前部门；无调用参与者仍返回零行。
func monthlyUsageRows(s *xorm.Session, f *MonthlyForm, a *monthlyAccess, entries []MonthlyEntry) ([]MonthlyExportRow, error) {
	out := []MonthlyExportRow{}
	if len(entries) == 0 {
		return out, nil
	}
	ids := make([]string, 0, len(entries))
	for _, e := range entries {
		ids = append(ids, e.UserID)
	}
	var totals []struct {
		UserID           string `xorm:"'user_id'"`
		TeamID           string `xorm:"'team_id'"`
		TeamName         string `xorm:"'team_name'"`
		Requests         int64
		PromptTokens     int64   `xorm:"'prompt_tokens'"`
		CompletionTokens int64   `xorm:"'completion_tokens'"`
		CostUSD          float64 `xorm:"'cost_usd'"`
	}
	query := s.Table("usage_events").Select("user_id,team_id,max(team_alias) AS team_name,count(*) AS requests,coalesce(sum(prompt_tokens),0) AS prompt_tokens,coalesce(sum(completion_tokens),0) AS completion_tokens,coalesce(sum(cost),0) AS cost_usd").Where("organization_id=? AND ts>=? AND ts<?", f.OrganizationID, f.PeriodStart, f.PeriodEnd).In("user_id", ids)
	all, teams := a.scope("usage.export")
	if !all {
		if len(teams) == 0 {
			return nil, monthlyError("monthly_forbidden", "usage.export")
		}
		query.In("team_id", teams)
	}
	if err := query.GroupBy("user_id,team_id").Asc("user_id", "team_id").Limit(10001).Find(&totals); err != nil {
		return nil, err
	}
	if len(totals) > 10000 {
		return nil, monthlyError("monthly_participant_limit", "usage_rows")
	}
	// 先按用户索引账单分组，避免一万名成员与一万条汇总的平方级扫描。
	byUser := make(map[string][]int, len(entries))
	for i, total := range totals {
		byUser[total.UserID] = append(byUser[total.UserID], i)
	}
	for _, e := range entries {
		e.CanSubmit = false
		e.CanSupplement = false
		found := false
		for _, index := range byUser[e.UserID] {
			total := totals[index]
			found = true
			name := total.TeamName
			if name == "" && total.TeamID == e.TeamID {
				name = e.TeamName
			}
			out = append(out, MonthlyExportRow{MonthlyEntry: e, UsageTeamID: total.TeamID, UsageTeamName: name, Requests: total.Requests, PromptTokens: total.PromptTokens, CompletionTokens: total.CompletionTokens, CostUSD: total.CostUSD})
		}
		if !found {
			out = append(out, MonthlyExportRow{MonthlyEntry: e, UsageTeamID: e.TeamID, UsageTeamName: e.TeamName})
		}
	}
	if len(out) > 10000 {
		return nil, monthlyError("monthly_participant_limit", "usage_rows")
	}
	return out, nil
}

// GetMonthlyExport 读取原始不可变快照并重新校验整份数据的当前授权；范围缩水时拒绝整份下载，不改写历史文件。
// 返回与原版本相同的业务数据，权限按钮恒为 false；不存在、跨组织、角色撤销或坏快照返回错误。
func (db *DB) GetMonthlyExport(ctx context.Context, by Actor, id string) (*MonthlyExport, error) {
	s := db.session(ctx)
	defer s.Close()
	var record monthlyExportRecord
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
	action, err := monthlyExportAction(record.Kind)
	if err != nil {
		return nil, err
	}
	all, ids := a.scope(action)
	if !all && len(ids) == 0 {
		return nil, monthlyError("monthly_forbidden", action)
	}
	var out MonthlyExport
	if err = json.Unmarshal([]byte(record.Snapshot), &out); err != nil {
		return nil, monthlyError("monthly_invalid", "snapshot")
	}
	if out.ID != id || out.FormID != record.FormID || out.OrganizationID != record.OrganizationID || out.Kind != record.Kind {
		return nil, monthlyError("monthly_invalid", "snapshot")
	}
	for i := range out.Rows {
		r := &out.Rows[i]
		if !a.allows(action, r.TeamID) || (record.Kind == "usage" && !a.allows(action, r.UsageTeamID)) {
			return nil, monthlyError("monthly_forbidden", action)
		}
		r.CanSubmit = false
		r.CanSupplement = false
	}
	monthlyExportFormScope(&out.Form, out.Rows)
	if out.CycleReport != nil {
		if out.CycleReport.OrganizationID != out.OrganizationID || !out.CycleReport.RangeStart.Equal(out.PeriodStart) || !out.CycleReport.RangeEnd.Equal(out.PeriodEnd) {
			return nil, monthlyError("monthly_invalid", "cycle_report")
		}
		if err = budgetCycleReportAccess(a, out.CycleReport); err != nil {
			return nil, err
		}
	}
	if err = validateMonthlyExport(&out); err != nil {
		return nil, err
	}
	return &out, nil
}

// monthlyExportTx 为报表建立可重复读事务并仅锁当前表单，避免全月汇总阻挡全局账务写入或触发预算刷新。
// fn 读取一致授权与账单快照并写导出/审计；并发快照版本竞争有限重试三次，其他错误立即返回并回滚。
func (db *DB) monthlyExportTx(ctx context.Context, formID string, fn func(*xorm.Session) error) error {
	var last error
	for attempt := 0; attempt < 3; attempt++ {
		s := db.session(ctx)
		last = func() error {
			defer s.Close()
			if err := s.Begin(); err != nil {
				return err
			}
			defer s.Rollback()
			if _, err := s.Exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"); err != nil {
				return err
			}
			if _, err := s.Exec("SET LOCAL statement_timeout = '15s'"); err != nil {
				return err
			}
			if _, err := s.Exec("SET LOCAL lock_timeout = '5s'"); err != nil {
				return err
			}
			var locked string
			ok, err := s.SQL("SELECT id FROM monthly_forms WHERE id=? FOR UPDATE", formID).Get(&locked)
			if err != nil {
				return err
			}
			if !ok {
				return monthlyError("monthly_not_found", "form_id")
			}
			if err = fn(s); err != nil {
				return err
			}
			return s.Commit()
		}()
		if last == nil {
			return nil
		}
		var pg *pgconn.PgError
		retry := errors.As(last, &pg) && (pg.Code == "40001" || pg.Code == "40P01" || (pg.Code == "23505" && pg.ConstraintName == "monthly_exports_form_id_version_key"))
		if !retry {
			return mapErr(last)
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
	}
	return monthlyError("monthly_conflict", "export_version")
}
