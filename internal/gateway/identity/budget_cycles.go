package identity

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/sunqirui1987/xhub/internal/authz"
	"github.com/sunqirui1987/xhub/internal/iam"
	"github.com/sunqirui1987/xhub/internal/util"
)

// budgetCycleBody 是周期预览与保存的组织边界和完整配置；未知字段由 monthlyBody 拒绝。
// 金额只配置个人周期，上级组织、团队与密钥的预算规则均不由此输入改变。
type budgetCycleBody struct {
	OrganizationID string `json:"organization_id"`

	AddWindow       bool                      `json:"add_window,omitempty"`
	ReplaceStart    *time.Time                `json:"replace_start,omitempty"`
	ReplaceEnd      *time.Time                `json:"replace_end,omitempty"`
	ManualStart     *time.Time                `json:"manual_start,omitempty"`
	ManualEnd       *time.Time                `json:"manual_end,omitempty"`
	FromForms       bool                      `json:"from_forms,omitempty"`
	FinishPublished bool                      `json:"finish_published,omitempty"`
	Schedule        *budgetCycleScheduleBody  `json:"schedule"`
	DefaultBudget   *float64                  `json:"default_budget"`
	UserIDs         []string                  `json:"user_ids"`
	Overrides       []budgetCycleOverrideBody `json:"overrides"`
	Revision        int64                     `json:"revision"`
	Enabled         *bool                     `json:"enabled"`
}

// budgetCycleScheduleBody 区分显式午夜/月底与漏传字段，防止残缺JSON改变刷新时间；仅HTTP解析使用。
type budgetCycleScheduleBody struct {
	Day      *int   `json:"day"`
	Hour     *int   `json:"hour"`
	Minute   *int   `json:"minute"`
	Timezone string `json:"timezone"`
}

// budgetCycleOverrideBody 要求例外金额显式传入；缺失或null不能变成禁止消费的零额度。
type budgetCycleOverrideBody struct {
	UserID string   `json:"user_id"`
	Budget *float64 `json:"budget"`
}

// input 将原起止时间一并传入业务层，供定位同日起始的不同周期。区分缺失开关/金额和显式false/零，避免残缺JSON意外停用周期或清成零额度；纯校验无持久化副作用。
func (b budgetCycleBody) input() (iam.BudgetCycleInput, error) {
	for _, field := range []struct {
		name    string
		missing bool
	}{{"schedule", b.Schedule == nil}, {"default_budget", b.DefaultBudget == nil}, {"enabled", b.Enabled == nil}, {"user_ids", b.UserIDs == nil}} {
		if field.missing {
			return iam.BudgetCycleInput{}, &iam.MonthlyError{Code: "monthly_invalid", Field: field.name}
		}
	}
	for _, field := range []struct {
		name  string
		value *int
	}{{"schedule.day", b.Schedule.Day}, {"schedule.hour", b.Schedule.Hour}, {"schedule.minute", b.Schedule.Minute}} {
		if field.value == nil {
			return iam.BudgetCycleInput{}, &iam.MonthlyError{Code: "monthly_invalid", Field: field.name}
		}
	}
	overrides := make([]iam.BudgetCycleOverride, len(b.Overrides))
	for i, override := range b.Overrides {
		if override.Budget == nil {
			return iam.BudgetCycleInput{}, &iam.MonthlyError{Code: "monthly_invalid", Field: "overrides.budget"}
		}
		overrides[i] = iam.BudgetCycleOverride{UserID: override.UserID, Budget: *override.Budget}
	}
	schedule := iam.BudgetCycleSchedule{Day: *b.Schedule.Day, Hour: *b.Schedule.Hour, Minute: *b.Schedule.Minute, Timezone: b.Schedule.Timezone}
	return iam.BudgetCycleInput{AddWindow: b.AddWindow, ReplaceStart: b.ReplaceStart, ReplaceEnd: b.ReplaceEnd, ManualStart: b.ManualStart, ManualEnd: b.ManualEnd, Schedule: schedule, DefaultBudget: *b.DefaultBudget, UserIDs: b.UserIDs, Overrides: overrides, Revision: b.Revision, Enabled: *b.Enabled, FromForms: b.FromForms, FinishPublished: b.FinishPublished}, nil
}

// BudgetCycles 查询当前组织的周期概览或保存未来生效规则；只接受登录会话，不接受API Key。
// HTTP先验证组织及管理权限，IAM在事务中重新验权；保存不立即补发额度，错误不得部分写入。
func BudgetCycles(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	if r.Method == http.MethodGet {
		orgID := r.URL.Query().Get("organization_id")
		if !monthlyOrganization(g, w, r, p, orgID) {
			return
		}
		view, err := g.Identity().GetBudgetCycle(r.Context(), actorOf(p), orgID, g.Identity().BudgetCycleNow())
		if err != nil {
			monthlyFailure(w, r, err)
			return
		}
		util.WriteJSON(w, http.StatusOK, view)
		return
	}
	body, ok := monthlyBody[budgetCycleBody](w, r)
	if !ok {
		return
	}
	in, err := body.input()
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	if !monthlyOrganization(g, w, r, p, body.OrganizationID) {
		return
	}
	if err := g.Authorize(r, p, authz.ActionOrgAdmin, authz.Object{Type: authz.ObjectOrg, ID: body.OrganizationID}); err != nil {
		monthlyFailure(w, r, err)
		return
	}
	view, err := g.Identity().SaveBudgetCycle(r.Context(), actorOf(p), body.OrganizationID, in, g.Identity().BudgetCycleNow())
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, http.StatusOK, view)
}

// BudgetCyclePreview 校验完整草稿并预览迁移时间、成员金额和父级容量冲突；不清消费、不写配置。
// 参数来自会话及JSON，只有组织或平台管理员可见整组织迁移信息；业务问题以issues明确返回。
func BudgetCyclePreview(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	body, ok := monthlyBody[budgetCycleBody](w, r)
	if !ok {
		return
	}
	in, err := body.input()
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	if !monthlyOrganization(g, w, r, p, body.OrganizationID) {
		return
	}
	if err := g.Authorize(r, p, authz.ActionOrgAdmin, authz.Object{Type: authz.ObjectOrg, ID: body.OrganizationID}); err != nil {
		monthlyFailure(w, r, err)
		return
	}
	preview, err := g.Identity().PreviewBudgetCycle(r.Context(), actorOf(p), body.OrganizationID, in, g.Identity().BudgetCycleNow())
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, http.StatusOK, preview)
}

// BudgetCyclePeriods 返回调用者可见的周期及当前账单汇总；历史费用按原请求起止和组织归属关联。
// 员工只读本人，部门和组织管理者由IAM实时裁剪范围，不因拥有表单编辑角色而获得预算权限。
func BudgetCyclePeriods(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	orgID := r.URL.Query().Get("organization_id")
	if !monthlyOrganization(g, w, r, p, orgID) {
		return
	}
	periods, err := g.Identity().ListBudgetCyclePeriods(r.Context(), actorOf(p), orgID, g.Identity().BudgetCycleNow())
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, http.StatusOK, map[string]any{"periods": periods})
}

// BudgetCycleAdjust 追加有原因和幂等键的当期额度差额；保存旧版本、过期周期或父级不足均拒绝。
// 既有个人预算权限在IAM事务中按目标成员重新检查，接口不接受任意user_id绕过周期归属。
func BudgetCycleAdjust(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	body, ok := monthlyBody[struct {
		OrganizationID string `json:"organization_id"`
		iam.BudgetCycleAdjustmentInput
	}](w, r)
	if !ok || !monthlyOrganization(g, w, r, p, body.OrganizationID) {
		return
	}
	period, err := g.Identity().AdjustBudgetCycle(r.Context(), actorOf(p), body.OrganizationID, r.PathValue("period_id"), body.BudgetCycleAdjustmentInput, g.Identity().BudgetCycleNow())
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, http.StatusOK, map[string]any{"period": period})
}

// BudgetCycleRelease 在周期停止后显式转回累计预算；新总上限及原因必须由有权管理员指定。
// IAM校验周期已结束、上级容量及管理权限，保留历史消费和周期起点；响应仅返回预算摘要，不暴露账号认证字段。
func BudgetCycleRelease(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	body, ok := monthlyBody[struct {
		OrganizationID string   `json:"organization_id"`
		MaxBudget      *float64 `json:"max_budget"`
		Reason         string   `json:"reason"`
	}](w, r)
	if !ok {
		return
	}
	if body.MaxBudget == nil {
		monthlyFailure(w, r, &iam.MonthlyError{Code: "monthly_invalid", Field: "max_budget"})
		return
	}
	if !monthlyOrganization(g, w, r, p, body.OrganizationID) {
		return
	}
	user, err := g.Identity().ReleaseBudgetCycle(r.Context(), actorOf(p), body.OrganizationID, r.PathValue("user_id"), iam.BudgetCycleReleaseInput{MaxBudget: *body.MaxBudget, Reason: body.Reason}, g.Identity().BudgetCycleNow())
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, http.StatusOK, map[string]any{"user_id": user.ID, "max_budget": user.MaxBudget, "spend": user.Spend})
}

// WriteBudgetCycleError 将数据面周期准入失败写为可定位的中英文错误；IAM内部诊断不直接暴露给客户端。
// 网关在调用上游前使用，余额/未生效为429，归属冲突为403，数据库不可用为503；不阻止已受理账单结算。
func WriteBudgetCycleError(w http.ResponseWriter, r *http.Request, err error) {
	code, field, status := "budget_cycle_unavailable", "", http.StatusServiceUnavailable
	var domain *iam.MonthlyError
	if errors.As(err, &domain) {
		code, field, status = domain.Code, domain.Field, http.StatusTooManyRequests
		if strings.Contains(code, "ownership") || strings.Contains(code, "forbidden") {
			status = http.StatusForbidden
		}
	}
	w.Header().Set("Cache-Control", "private, no-store")
	util.WriteJSON(w, status, map[string]any{"error": map[string]any{"type": code, "code": code, "param": field, "message": monthlyText(monthlyLocale(r), code)}})
}

// WriteBudgetCycleManagementError 让旧个人/批量/团队调额入口也能明确提示托管限制，不把业务拒绝误报成500。
// 仅消费周期领域错误，返回true表示已写响应；其他IAM错误仍交回宿主原来的错误映射。
func WriteBudgetCycleManagementError(w http.ResponseWriter, r *http.Request, err error) bool {
	var domain *iam.MonthlyError
	if !errors.As(err, &domain) || !strings.HasPrefix(domain.Code, "budget_cycle_") {
		return false
	}
	monthlyFailure(w, r, err)
	return true
}
