package identity

import (
	"fmt"
	"net/http"
	"strconv"
	"time"

	"github.com/sunqirui1987/xhub/internal/exportxlsx"
	"github.com/sunqirui1987/xhub/internal/iam"
)

// MonthlyExport 在当前权限范围内生成不可变报表快照并下载；kind 只允许 choices/usage。
// 新版本由领域事务保存，失败不能返回空文件；不调整额度或消费。
func MonthlyExport(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	var report *iam.MonthlyExport
	var err error
	// 筛选名单放在请求体，避免成员编号进入地址或代理日志。原 GET 保持原有的全授权范围。
	if r.Method == http.MethodPost {
		input, valid := monthlyBody[struct {
			UserIDs []string `json:"user_ids"`
		}](w, r, "user_ids")
		if !valid {
			return
		}
		report, err = g.Identity().CreateFilteredMonthlyExport(r.Context(), actorOf(p), r.PathValue("form_id"), r.URL.Query().Get("kind"), input.UserIDs)
	} else {
		report, err = g.Identity().CreateMonthlyExport(r.Context(), actorOf(p), r.PathValue("form_id"), r.URL.Query().Get("kind"))
	}
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	writeMonthlyWorkbook(w, r, report)
}

// MonthlyExportDownload 重新验证当前权限后下载指定历史快照；撤权后不能凭旧导出编号访问员工信息。
// 导出内容不随当前答卷变化；不同 locale 只改变列标题，不改变快照或费用。
func MonthlyExportDownload(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	report, err := g.Identity().GetMonthlyExport(r.Context(), actorOf(p), r.PathValue("export_id"))
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	writeMonthlyWorkbook(w, r, report)
}

// writeMonthlyWorkbook 将已授权快照写成私有下载响应；编号和版本通过响应头公开给同源控制台。
// 编码完全成功后才发送 HTTP 200；没有临时磁盘文件，浏览器和代理不得缓存敏感报表。
func writeMonthlyWorkbook(w http.ResponseWriter, r *http.Request, report *iam.MonthlyExport) {
	data, err := monthlyWorkbook(report, monthlyLocale(r))
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="monthly-%s-v%d.xlsx"`, report.Kind, report.Version))
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("X-Export-ID", report.ID)
	w.Header().Set("X-Export-Version", strconv.FormatInt(report.Version, 10))
	w.Header().Set("X-Export-Created-At", report.CreatedAt.UTC().Format(time.RFC3339Nano))
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(data)
}

// monthlyWorkbook 将快照身份、选择和用量编码成双语 XLSX；金额以数值保存，题目、姓名等原样写文本。
// 参数必须已授权；返回完整文件或编码错误，自然月显示扣款所属团队，历史快照仍列出调用时的部门。
func monthlyWorkbook(report *iam.MonthlyExport, locale string) ([]byte, error) {
	t := func(key string) string { return monthlyText(locale, key) }
	text := exportxlsx.Text
	number := exportxlsx.Number
	// 新工作区的报表与控制台统一显示北京时间，旧快照继续使用原有 UTC 表头与格式。
	zone := time.UTC
	if report.Form.Studio {
		zone = time.FixedZone("Asia/Shanghai", 8*3600)
	}
	note, month, usageTeam := "usage_note", "month", "usage_team"
	monthly := report.Form.QuotaMonth != ""
	if monthly {
		note, month, usageTeam = "credit_usage_note", "credit_grant_month", "credit_usage_team"
	}
	meta := [][]exportxlsx.Cell{{text(t("field")), text(t("value"))},
		{text(t("export_id")), text(report.ID)},
		{text(t("export_version")), number(float64(report.Version))},
		{text(t("generated_at")), text(report.CreatedAt.In(zone).Format(time.RFC3339))},
		{text(t("form_id")), text(report.FormID)},
		{text(t("period_start")), text(report.PeriodStart.In(zone).Format(time.RFC3339))},
		{text(t("period_end")), text(report.PeriodEnd.In(zone).Format(time.RFC3339))},
		{text(t("note")), text(t(note))},
	}
	meta = append(meta, []exportxlsx.Cell{text(t(month)), text(report.Form.Month)},
		[]exportxlsx.Cell{text(t("title")), text(report.Form.Title)},
		[]exportxlsx.Cell{text(t("timezone")), text(report.Form.Timezone)},
		[]exportxlsx.Cell{text(t("deadline")), text(report.Form.ClosesAt.In(zone).Format(time.RFC3339))})
	keys := []string{"user_id", "name", "email", "team", "choice", "amount", "status", "updated_at", "reason"}
	if report.Kind == "usage" {
		keys = append(keys, usageTeam, "requests", "prompt_tokens", "completion_tokens", "cost")
	}
	keys = append(keys, "benefit_reimburse", "benefit_applied", "benefit_base", "benefit_cap", "benefit_time")
	if report.Form.Studio {
		keys[len(keys)-1] = "studio_time"
		keys = append(keys, "original_choice", "reimbursement_note", "diff")
	}
	header := make([]exportxlsx.Cell, 0, len(keys))
	for _, key := range keys {
		header = append(header, text(t(key)))
	}
	rows := [][]exportxlsx.Cell{header}
	for _, entry := range report.Rows {
		entry = monthlySheetEntry(report, entry)
		amount := text("")
		if entry.AmountUSD != nil {
			amount = number(*entry.AmountUSD)
		}
		updated := ""
		if entry.UpdatedAt != nil {
			updated = entry.UpdatedAt.In(zone).Format(time.RFC3339)
		}
		row := []exportxlsx.Cell{text(entry.UserID), text(entry.Name), text(entry.Email), text(entry.TeamName), text(entry.OptionLabel), amount, text(t(entry.Source)), text(updated), text(entry.Reason)}
		if report.Kind == "usage" {
			row = append(row, text(entry.UsageTeamName), number(float64(entry.Requests)), number(float64(entry.PromptTokens)), number(float64(entry.CompletionTokens)), number(entry.CostUSD))
		}
		var effective iam.MonthlyOption
		if entry.Executed != nil {
			effective = *entry.Executed
		}
		applied := ""
		if entry.AppliedAt != nil {
			applied = entry.AppliedAt.In(zone).Format(time.RFC3339)
		}
		row = append(row, benefitAmountCell(entry.Reimbursement), text(effective.Label), benefitAmountCell(effective.AmountUSD), benefitAmountCell(effective.Reimbursement), text(applied))
		if report.Form.Studio {
			diff := ""
			if entry.Change != "" {
				diff = t(entry.Change)
			}
			row = append(row, text(entry.OriginalLabel), text(entry.ReimburseNote), text(diff))
		}
		rows = append(rows, row)
	}
	sheets := []exportxlsx.Sheet{{Name: t("metadata"), Rows: meta}, {Name: t(report.Kind), Rows: rows}}
	if report.CycleReport != nil {
		if !monthly {
			sheets[0].Rows = append(sheets[0].Rows, []exportxlsx.Cell{text(t("cycle_allowances")), text(t("cycle_export_note"))})
		}
		sheets = append(sheets, budgetCycleSheets(report.CycleReport, locale, monthly)...)
	}
	return exportxlsx.Workbook(sheets)
}

// monthlySheetEntry 使用快照生成时刻判断默认项是否已生效。只转换导出的展示副本，
// 开放中的未提交与无默认项的空答卷不显示已选择金额。原有历史表单仍按原格式导出。
func monthlySheetEntry(report *iam.MonthlyExport, entry iam.MonthlyExportRow) iam.MonthlyExportRow {
	if report.Form.Studio && entry.Source == "unfilled" && (report.CreatedAt.Before(report.Form.ClosesAt) || report.Form.DefaultOptionID == "") {
		entry.Source = "unanswered"
		entry.OptionLabel, entry.OriginalLabel, entry.ReimburseNote = "", "", ""
		entry.AmountUSD, entry.Reimbursement = nil, nil
	}
	return entry
}

// benefitAmountCell 给财务报表区分未填和明确零，返回数值或空白，不改快照。
func benefitAmountCell(value *float64) exportxlsx.Cell {
	if value == nil {
		return exportxlsx.Text("")
	}
	return exportxlsx.Number(*value)
}
