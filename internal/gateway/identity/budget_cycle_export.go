package identity

import (
	"fmt"
	"net/http"
	"strconv"
	"time"

	"github.com/sunqirui1987/xhub/internal/exportxlsx"
	"github.com/sunqirui1987/xhub/internal/iam"
)

// BudgetCycleExport 按显式起止生成独立周期Excel；组织和成员范围由实时usage.export授权决定。
// 查询必须为RFC3339绝对时间，统计结束不包含；失败不写下载响应或生成残缺文件。
func BudgetCycleExport(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	orgID := r.URL.Query().Get("organization_id")
	if !monthlyOrganization(g, w, r, p, orgID) {
		return
	}
	start, err := time.Parse(time.RFC3339, r.URL.Query().Get("start"))
	if err != nil {
		monthlyFailure(w, r, &iam.MonthlyError{Code: "monthly_invalid", Field: "start"})
		return
	}
	end, err := time.Parse(time.RFC3339, r.URL.Query().Get("end"))
	if err != nil {
		monthlyFailure(w, r, &iam.MonthlyError{Code: "monthly_invalid", Field: "end"})
		return
	}
	report, err := g.Identity().CreateBudgetCycleExport(r.Context(), actorOf(p), orgID, start, end)
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	writeBudgetCycleWorkbook(w, r, report)
}

// BudgetCycleExportDownload 下载指定不可变周期快照；历史编号不能绕过当前已撤销的导出权限。
func BudgetCycleExportDownload(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	report, err := g.Identity().GetBudgetCycleExport(r.Context(), actorOf(p), r.PathValue("export_id"))
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	writeBudgetCycleWorkbook(w, r, report)
}

// writeBudgetCycleWorkbook 完整编码已授权快照后发送私有下载响应；版本和生成时间用于财务辨别补记后的新版。
func writeBudgetCycleWorkbook(w http.ResponseWriter, r *http.Request, report *iam.BudgetCycleExport) {
	locale := monthlyLocale(r)
	t := func(key string) string { return monthlyText(locale, key) }
	cell := exportxlsx.Text
	meta := [][]exportxlsx.Cell{{cell(t("field")), cell(t("value"))},
		{cell(t("export_id")), cell(report.ID)},
		{cell(t("export_version")), exportxlsx.Number(float64(report.Version))},
		{cell(t("generated_at")), cell(report.CreatedAt.UTC().Format(time.RFC3339))},
		{cell(t("report_start")), cell(report.RangeStart.UTC().Format(time.RFC3339))},
		{cell(t("report_end")), cell(report.RangeEnd.UTC().Format(time.RFC3339))},
		{cell(t("note")), cell(t("cycle_export_note"))}}
	sheets := append([]exportxlsx.Sheet{{Name: t("metadata"), Rows: meta}}, budgetCycleSheets(&report.BudgetCycleReport, locale, false)...)
	data, err := exportxlsx.Workbook(sheets)
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="budget-cycles-v%d.xlsx"`, report.Version))
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Export-ID", report.ID)
	w.Header().Set("X-Export-Version", strconv.FormatInt(report.Version, 10))
	w.Header().Set("X-Export-Created-At", report.CreatedAt.UTC().Format(time.RFC3339Nano))
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

// budgetCycleSheets 将周期上限、统计区间用量和调整明细分别编码，跨周期和多部门都不重复相加上限。
// report已通过授权和编码校验；自定义姓名与调整原因原样作为文本，避免Excel公式注入。
// monthly 为真时与月度主表共用北京时间和扣款团队，兼容原独立周期导出的 UTC 列。
func budgetCycleSheets(report *iam.BudgetCycleReport, locale string, monthly bool) []exportxlsx.Sheet {
	zone, team := time.UTC, "usage_team"
	if monthly {
		zone, team = time.FixedZone("Asia/Shanghai", 8*3600), "credit_usage_team"
	}
	t := func(key string) string { return monthlyText(locale, key) }
	text, number := exportxlsx.Text, exportxlsx.Number
	header := func(keys ...string) []exportxlsx.Cell {
		cells := make([]exportxlsx.Cell, len(keys))
		for i, key := range keys {
			cells[i] = text(t(key))
		}
		return cells
	}
	periods := [][]exportxlsx.Cell{header("cycle_id", "user_id", "name", "email", "cycle_team", "period_start", "period_end", "timezone", "base_budget", "adjustment", "total_budget", "cycle_status", "cycle_reason")}
	byID := map[string]iam.BudgetCyclePeriod{}
	for _, p := range report.Periods {
		byID[p.ID] = p
		reason := ""
		if p.Reason != "" {
			reason = t(p.Reason)
		}
		periods = append(periods, []exportxlsx.Cell{text(p.ID), text(p.UserID), text(p.Name), text(p.Email), text(p.TeamName), text(p.StartAt.In(zone).Format(time.RFC3339)), text(p.EndAt.In(zone).Format(time.RFC3339)), text(p.Timezone), number(p.BaseBudget), number(p.Adjustment), number(p.TotalBudget), text(t("cycle_" + p.Status)), text(reason)})
	}
	usage := [][]exportxlsx.Cell{header("cycle_id", "user_id", "name", team, "report_start", "report_end", "requests", "prompt_tokens", "completion_tokens", "cost")}
	seen := map[string]bool{}
	for _, u := range report.Usage {
		p := byID[u.PeriodID]
		seen[p.ID] = true
		start, end := report.RangeStart, report.RangeEnd
		if p.StartAt.After(start) {
			start = p.StartAt
		}
		if p.EndAt.Before(end) {
			end = p.EndAt
		}
		usage = append(usage, []exportxlsx.Cell{text(p.ID), text(u.UserID), text(p.Name), text(u.TeamName), text(start.In(zone).Format(time.RFC3339)), text(end.In(zone).Format(time.RFC3339)), number(float64(u.Requests)), number(float64(u.PromptTokens)), number(float64(u.CompletionTokens)), number(u.CostUSD)})
	}
	// 无消费成员也保留，避免财务把缺行误认为离职或未参与；统计区间仍按请求范围与周期交集。
	for _, p := range report.Periods {
		if seen[p.ID] {
			continue
		}
		start, end := report.RangeStart, report.RangeEnd
		if p.StartAt.After(start) {
			start = p.StartAt
		}
		if p.EndAt.Before(end) {
			end = p.EndAt
		}
		usage = append(usage, []exportxlsx.Cell{text(p.ID), text(p.UserID), text(p.Name), text(p.TeamName), text(start.In(zone).Format(time.RFC3339)), text(end.In(zone).Format(time.RFC3339)), number(0), number(0), number(0), number(0)})
	}
	adjustments := [][]exportxlsx.Cell{header("cycle_id", "user_id", "name", "adjustment", "adjustment_reason", "actor_id", "actor_name", "adjusted_at")}
	for _, a := range report.Adjustments {
		p := byID[a.PeriodID]
		adjustments = append(adjustments, []exportxlsx.Cell{text(a.PeriodID), text(p.UserID), text(p.Name), number(a.Amount), text(a.Reason), text(a.ActorID), text(a.ActorName), text(a.CreatedAt.In(zone).Format(time.RFC3339))})
	}
	return []exportxlsx.Sheet{{Name: t("cycle_allowances"), Rows: periods}, {Name: t("cycle_usage"), Rows: usage}, {Name: t("cycle_adjustments"), Rows: adjustments}}
}
