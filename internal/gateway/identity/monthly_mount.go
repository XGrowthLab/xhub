package identity

import (
	"net/http"

	"github.com/sunqirui1987/xhub/internal/util"
)

// mountMonthly 注册月度填报及组织业务角色路由；由身份模块启动时调用。
// reg 是宿主注册器，g 提供会话和数据库；不读取或修改业务数据，所有请求由处理器实时授权。
func mountMonthly(reg util.Registrar, g Gate) {
	reg.Handle("GET /cycle-studio", func(w http.ResponseWriter, r *http.Request) { CycleStudio(g, w, r) })
	reg.Handle("POST /cycle-studio", func(w http.ResponseWriter, r *http.Request) { CycleStudio(g, w, r) })
	reg.Handle("GET /monthly-forms/{form_id}/benefits", func(w http.ResponseWriter, r *http.Request) { MonthlyBenefits(g, w, r) })
	reg.Handle("POST /monthly-forms/{form_id}/benefits", func(w http.ResponseWriter, r *http.Request) { MonthlyBenefits(g, w, r) })
	reg.Handle("POST /budget-cycles/bridge", func(w http.ResponseWriter, r *http.Request) { BridgeBudgetCycle(g, w, r) })
	reg.Handle("POST /budget-cycles/team-limits", func(w http.ResponseWriter, r *http.Request) { TeamLimitRequest(g, w, r) })
	reg.Handle("GET /budget-cycles", func(w http.ResponseWriter, r *http.Request) { BudgetCycles(g, w, r) })
	reg.Handle("PUT /budget-cycles", func(w http.ResponseWriter, r *http.Request) { BudgetCycles(g, w, r) })
	reg.Handle("POST /budget-cycles/preview", func(w http.ResponseWriter, r *http.Request) { BudgetCyclePreview(g, w, r) })
	reg.Handle("GET /budget-cycles/periods", func(w http.ResponseWriter, r *http.Request) { BudgetCyclePeriods(g, w, r) })
	reg.Handle("GET /budget-cycles/export", func(w http.ResponseWriter, r *http.Request) { BudgetCycleExport(g, w, r) })
	reg.Handle("GET /budget-cycle-exports/{export_id}", func(w http.ResponseWriter, r *http.Request) { BudgetCycleExportDownload(g, w, r) })
	reg.Handle("POST /budget-cycles/periods/{period_id}/adjustments", func(w http.ResponseWriter, r *http.Request) { BudgetCycleAdjust(g, w, r) })
	reg.Handle("POST /budget-cycles/members/{user_id}/release", func(w http.ResponseWriter, r *http.Request) { BudgetCycleRelease(g, w, r) })
	reg.Handle("GET /monthly-forms/context", func(w http.ResponseWriter, r *http.Request) { MonthlyContext(g, w, r) })
	reg.Handle("GET /monthly-forms", func(w http.ResponseWriter, r *http.Request) { MonthlyForms(g, w, r) })
	reg.Handle("POST /monthly-forms", func(w http.ResponseWriter, r *http.Request) { MonthlyForms(g, w, r) })
	reg.Handle("GET /monthly-forms/{form_id}", func(w http.ResponseWriter, r *http.Request) { MonthlyFormDetail(g, w, r) })
	reg.Handle("PUT /monthly-forms/{form_id}", func(w http.ResponseWriter, r *http.Request) { MonthlyFormDetail(g, w, r) })
	reg.Handle("POST /monthly-forms/{form_id}/lifecycle", func(w http.ResponseWriter, r *http.Request) { MonthlyLifecycle(g, w, r) })
	reg.Handle("POST /monthly-forms/{form_id}/publish", func(w http.ResponseWriter, r *http.Request) { MonthlyPublish(g, w, r) })
	reg.Handle("GET /monthly-forms/{form_id}/entries", func(w http.ResponseWriter, r *http.Request) { MonthlyEntries(g, w, r) })
	reg.Handle("PUT /monthly-forms/{form_id}/response", func(w http.ResponseWriter, r *http.Request) { MonthlyResponse(g, w, r) })
	reg.Handle("PUT /monthly-forms/{form_id}/entries/{user_id}", func(w http.ResponseWriter, r *http.Request) { MonthlySupplement(g, w, r) })
	reg.Handle("POST /monthly-forms/{form_id}/export", func(w http.ResponseWriter, r *http.Request) { MonthlyExport(g, w, r) })
	reg.Handle("GET /monthly-forms/{form_id}/export", func(w http.ResponseWriter, r *http.Request) { MonthlyExport(g, w, r) })
	reg.Handle("GET /monthly-exports/{export_id}", func(w http.ResponseWriter, r *http.Request) { MonthlyExportDownload(g, w, r) })
	reg.Handle("GET /monthly-roles", func(w http.ResponseWriter, r *http.Request) { MonthlyRoles(g, w, r) })
	reg.Handle("POST /monthly-roles", func(w http.ResponseWriter, r *http.Request) { MonthlyRoles(g, w, r) })
	reg.Handle("PUT /monthly-roles/{role_id}", func(w http.ResponseWriter, r *http.Request) { MonthlyRoleDetail(g, w, r) })
	reg.Handle("DELETE /monthly-roles/{role_id}", func(w http.ResponseWriter, r *http.Request) { MonthlyRoleDetail(g, w, r) })
	reg.Handle("PUT /monthly-roles/{role_id}/members", func(w http.ResponseWriter, r *http.Request) { MonthlyRoleMembers(g, w, r) })
}
