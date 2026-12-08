package iam

import (
	"math"

	"github.com/sunqirui1987/xhub/internal/exportxlsx"
)

// validateMonthlyEntryExport 检查一位参与者将写入 Excel 的原始文本和方案金额；发布及导出前共用相同编码限制。
// e 是内存快照，错误只带稳定成员编号与字段，不泄露超长姓名正文；不截断原始资料，也不写数据库。
func validateMonthlyEntryExport(e MonthlyEntry) error {
	prefix := "members." + e.UserID + "."
	for _, value := range []struct{ field, text string }{
		{"user_id", e.UserID}, {"name", e.Name}, {"email", e.Email},
		{"team_name", e.TeamName}, {"option_label", e.OptionLabel}, {"reason", e.Reason},
	} {
		if err := exportxlsx.ValidateText(value.text); err != nil {
			return monthlyError("monthly_invalid", prefix+value.field)
		}
	}
	if e.AmountUSD != nil && (math.IsNaN(*e.AmountUSD) || math.IsInf(*e.AmountUSD, 0)) {
		return monthlyError("monthly_invalid", prefix+"amount_usd")
	}
	return nil
}

// validateMonthlyExport 在快照入库之前验证实际报表字段，防止坏数据每次重试都留下不可下载的新版本。
// report 已通过导出授权；文本遵守与 Workbook 相同的长度限制，数值必须有限，失败返回可定位的成员/历史部门字段。
func validateMonthlyExport(report *MonthlyExport) error {
	if report.CycleReport != nil {
		if err := validateBudgetCycleReport(report.CycleReport); err != nil {
			return err
		}
	}
	for _, value := range []struct{ field, text string }{
		{"export_id", report.ID}, {"form_id", report.FormID}, {"form.month", report.Form.Month},
		{"form.title", report.Form.Title}, {"form.timezone", report.Form.Timezone},
	} {
		if err := exportxlsx.ValidateText(value.text); err != nil {
			return monthlyError("monthly_invalid", value.field)
		}
	}
	for _, row := range report.Rows {
		if err := validateMonthlyEntryExport(row.MonthlyEntry); err != nil {
			return err
		}
		if report.Kind == "usage" {
			prefix := "members." + row.UserID + ".usage_teams." + row.UsageTeamID + "."
			if err := exportxlsx.ValidateText(row.UsageTeamName); err != nil {
				return monthlyError("monthly_invalid", prefix+"team_name")
			}
			if math.IsNaN(row.CostUSD) || math.IsInf(row.CostUSD, 0) {
				return monthlyError("monthly_invalid", prefix+"cost_usd")
			}
		}
	}
	// 版本、请求数和 Token 数来自 int64，RFC3339 时间来自 time.Time，不可能产生非有限数值或超长文本。
	return nil
}
