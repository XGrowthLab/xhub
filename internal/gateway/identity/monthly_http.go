package identity

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/sunqirui1987/xhub/internal/auth"
	"github.com/sunqirui1987/xhub/internal/authz"
	"github.com/sunqirui1987/xhub/internal/iam"
	"github.com/sunqirui1987/xhub/internal/util"
)

// monthlySession 取得当前登录身份；供月度表单路由共用，拒绝虚拟 Key 和缺失存储。
// 返回认证主体及是否可继续；资源动作和数据范围由统一授权入口及 IAM 事务内再次校验。
func monthlySession(g Gate, w http.ResponseWriter, r *http.Request) (*auth.Principal, bool) {
	// 答卷与角色包含员工信息，错误响应也不能被浏览器或共享代理持久缓存。
	w.Header().Set("Cache-Control", "private, no-store")
	p := g.RequireUser(w, r)
	if p == nil {
		return nil, false
	}
	if p.Kind != authz.KindSession || p.UserID == "" {
		monthlyFailure(w, r, &iam.MonthlyError{Code: "monthly_forbidden", Field: "session"})
		return nil, false
	}
	if g.Identity() == nil {
		monthlyFailure(w, r, errors.New("monthly store unavailable"))
		return nil, false
	}
	return p, true
}

// monthlyBody 严格读取有限大小的 JSON 对象；required 可指定必须显式提供的字段路径。
// 请求包含未知字段、多段 JSON、空正文或必填 null 时响应明确错误，保留显式 false/零值。
// handler 调用；返回输入及成功标志，不访问数据库，失败后调用方不得执行写入。
func monthlyBody[T any](w http.ResponseWriter, r *http.Request, required ...string) (T, bool) {
	var value T
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10))
	var raw json.RawMessage
	if err := decoder.Decode(&raw); err != nil || decoder.Decode(&struct{}{}) != io.EOF {
		monthlyFailure(w, r, &iam.MonthlyError{Code: "monthly_invalid", Field: "body"})
		return value, false
	}
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		monthlyFailure(w, r, &iam.MonthlyError{Code: "monthly_invalid", Field: "body"})
		return value, false
	}
	decoder = json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&value); err != nil {
		// 保留可定位的字段名，但不把原始正文或任意内部错误透传给客户端。
		field := "body"
		var typeError *json.UnmarshalTypeError
		if errors.As(err, &typeError) && typeError.Field != "" {
			field = typeError.Field
			field = strings.TrimPrefix(strings.TrimPrefix(field, "MonthlyFormInput."), "MonthlyRoleInput.")
		} else if name, ok := strings.CutPrefix(err.Error(), "json: unknown field "); ok {
			if decoded, parseErr := strconv.Unquote(name); parseErr == nil && len(decoded) <= 128 {
				field = decoded
			}
		}
		monthlyFailure(w, r, &iam.MonthlyError{Code: "monthly_invalid", Field: field})
		return value, false
	}
	if err := monthlyRequiredFields(raw, required); err != nil {
		monthlyFailure(w, r, err)
		return value, false
	}
	return value, true
}

// monthlyFailure 把领域错误转换为稳定 code/param 和双语说明。审批路径校验失败可附带已脱敏的节点原因，
// 其他失败不增加字段，内部错误不向客户端泄露 SQL 或员工信息。
// 所有月度接口调用，使用请求 locale 或 Accept-Language 选择文案，写入一次 HTTP 错误响应。
func monthlyFailure(w http.ResponseWriter, r *http.Request, err error) {
	code, field, status := "monthly_internal", "", http.StatusInternalServerError
	var domain *iam.MonthlyError
	if errors.As(err, &domain) {
		code, field = domain.Code, domain.Field
		switch {
		case code == "quota_approval_self_review":
			status = http.StatusForbidden
		case code == "quota_approval_no_approver", code == "quota_approval_expired", code == "quota_approval_stale", code == "quota_approval_pending", code == "quota_approval_not_pending", code == "quota_approval_not_retryable", code == "quota_approval_disabled":
			status = http.StatusConflict
		case strings.Contains(code, "forbidden"):
			status = http.StatusForbidden
		case strings.Contains(code, "not_found"):
			status = http.StatusNotFound
		case strings.Contains(code, "conflict"), strings.Contains(code, "closed"), strings.Contains(code, "published"), strings.Contains(code, "not_open"):
			status = http.StatusConflict
		default:
			status = http.StatusBadRequest
		}
	} else if errors.Is(err, iam.ErrNotFound) || authz.IsNotFound(err) {
		code, status = "monthly_not_found", http.StatusNotFound
	} else if authz.IsForbidden(err) {
		code, status = "monthly_forbidden", http.StatusForbidden
	} else if errors.Is(err, iam.ErrConflict) {
		code, status = "monthly_conflict", http.StatusConflict
	} else if errors.Is(err, iam.ErrInvalid) {
		code, status = "monthly_invalid", http.StatusBadRequest
	} else if errors.Is(err, iam.ErrQuotaAllocation) {
		code, status = "budget_cycle_allocation", http.StatusConflict
	}
	locale := monthlyLocale(r)
	detail := map[string]any{"type": code, "code": code, "param": field, "message": monthlyText(locale, code)}
	if domain != nil && domain.ReviewPath != nil && len(domain.ReviewPath.Steps) > 0 && field == "reviewers" && (code == "quota_approval_no_approver" || code == "quota_approval_self_review") {
		detail["review_path"] = domain.ReviewPath
		detail["message"] = monthlyReviewSummary(locale, domain.ReviewPath.Steps[0])
	}
	util.WriteJSON(w, status, map[string]any{"error": detail})
}

// monthlyReviewSummary 为只读取 message 的客户端概括首个失效节点。输入语言与已脱敏的节点诊断，
// 返回带原始序号、名称和首个原因的本地化文本，不把模板名或人名当成格式串。完整列表由 review_path 返回。
func monthlyReviewSummary(locale string, step iam.ReviewStepProblem) string {
	if len(step.Invalid) == 0 {
		if step.Matched == 0 && step.ExcludedSelf {
			return fmt.Sprintf(monthlyText(locale, "review_only_self"), step.Step, step.Name)
		}
		key := "review_multi"
		if step.Mode == "single" {
			key = "review_single"
		}
		return fmt.Sprintf(monthlyText(locale, key), step.Step, step.Name, step.Matched)
	}
	person := step.Invalid[0]
	name := person.Name
	if name == "" {
		name = fmt.Sprintf(monthlyText(locale, "review_position"), person.Position)
	}
	return fmt.Sprintf(monthlyText(locale, "review_problem"), step.Step, step.Name, name, monthlyText(locale, "review_reason_"+person.Reason))
}

// monthlyOrganization 通过统一授权入口检查组织的有效访问，再由领域方法限制具体动作与范围。
// 用于已携带 organization_id 的请求；失败写错误响应，不能把空组织解释为全平台范围。
func monthlyOrganization(g Gate, w http.ResponseWriter, r *http.Request, p *auth.Principal, organizationID string) bool {
	if organizationID == "" {
		monthlyFailure(w, r, &iam.MonthlyError{Code: "monthly_invalid", Field: "organization_id"})
		return false
	}
	if err := g.Authorize(r, p, authz.ActionMonthlyAccess, authz.Object{Type: authz.ObjectOrg, ID: organizationID}); err != nil {
		monthlyFailure(w, r, err)
		return false
	}
	return true
}

// MonthlyContext 返回当前用户可访问组织和按动作分开的权限；只读，不返回登录凭据或模型权限。
// 传入网关、响应及 GET 请求；默认返回建表上下文，view=navigation 只给导航授权，未知或重复视图按参数错误拒绝。
// 每项授权保留其团队范围，不能把不同动作任意组合。
func MonthlyContext(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	views := r.URL.Query()["view"]
	if len(views) > 1 || (len(views) == 1 && views[0] != "navigation") {
		monthlyFailure(w, r, &iam.MonthlyError{Code: "monthly_invalid", Field: "view"})
		return
	}
	navigation := len(views) == 1
	read := g.Identity().MonthlyContext
	if navigation {
		read = g.Identity().MonthlyNavigation
	}
	result, err := read(r.Context(), actorOf(p))
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	organizations := make([]map[string]any, 0, len(result.Organizations))
	for _, org := range result.Organizations {
		seen := map[string]bool{}
		permissions := []string{}
		for _, grant := range org.Permissions {
			if !seen[grant.Action] {
				permissions = append(permissions, grant.Action)
				seen[grant.Action] = true
			}
		}
		sort.Strings(permissions)
		row := map[string]any{"id": org.ID, "name": org.Name, "permissions": permissions, "grants": org.Permissions, "can_manage_roles": org.CanManageRoles}
		if org.MonthlyCredits {
			row["monthly_credits"] = true
		}
		if !navigation {
			members := org.Members
			if members == nil {
				members = []iam.MonthlyMember{}
			}
			row["teams"], row["members"] = org.Teams, members
		}
		organizations = append(organizations, row)
	}
	util.WriteJSON(w, http.StatusOK, map[string]any{"organizations": organizations})
}

// MonthlyForms 处理按组织列出表单或创建草稿；输入来自 query/JSON，成功返回 forms/form。
// 创建仅保存收集配置，不修改预算；所有资源作用域在 IAM 再次核验。
func MonthlyForms(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	if r.Method == http.MethodGet {
		orgID := r.URL.Query().Get("organization_id")
		if !monthlyOrganization(g, w, r, p, orgID) {
			return
		}
		mine := r.URL.Query().Get("mine")
		if mine != "" && mine != "true" && mine != "false" {
			monthlyFailure(w, r, &iam.MonthlyError{Code: "monthly_invalid", Field: "mine"})
			return
		}
		forms, err := g.Identity().ListMonthlyForms(r.Context(), actorOf(p), orgID, mine == "true")
		if err != nil {
			monthlyFailure(w, r, err)
			return
		}
		util.WriteJSON(w, http.StatusOK, map[string]any{"forms": forms})
		return
	}
	body, ok := monthlyBody[struct {
		OrganizationID string `json:"organization_id"`
		iam.MonthlyFormInput
	}](w, r)
	if !ok || !monthlyOrganization(g, w, r, p, body.OrganizationID) {
		return
	}
	form, err := g.Identity().CreateMonthlyForm(r.Context(), actorOf(p), body.OrganizationID, body.MonthlyFormInput)
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, http.StatusOK, map[string]any{"form": form})
}

// MonthlyFormDetail 读取已授权表单或修改草稿；身份、发布后冻结和乐观版本都由领域方法验证。
// 成功返回 form 以及仅本人的答卷；不会把组织所有员工答卷混入详情。
func MonthlyFormDetail(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	if r.Method == http.MethodGet {
		form, err := g.Identity().GetMonthlyForm(r.Context(), actorOf(p), r.PathValue("form_id"))
		if err != nil {
			monthlyFailure(w, r, err)
			return
		}
		util.WriteJSON(w, http.StatusOK, map[string]any{"form": form, "my_entry": form.MyEntry, "permissions": form.Permissions})
		return
	}
	body, ok := monthlyBody[iam.MonthlyFormInput](w, r)
	if !ok {
		return
	}
	form, err := g.Identity().UpdateDraftMonthlyForm(r.Context(), actorOf(p), r.PathValue("form_id"), body)
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, http.StatusOK, map[string]any{"form": form})
}

// MonthlyPublish 发布给定版本草稿并冻结参与者快照；接收版本及可选的受众快照标识，名单或草稿已变化时返回冲突且不发布。
// 仅处理当前表单，不发放额度，不改变任何账号或团队。
func MonthlyPublish(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	body, ok := monthlyBody[struct {
		Revision    int64  `json:"revision"`
		AudienceKey string `json:"audience_key"`
	}](w, r)
	if !ok {
		return
	}
	form, err := g.Identity().PublishMonthlyForm(r.Context(), actorOf(p), r.PathValue("form_id"), body.Revision, body.AudienceKey)
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, http.StatusOK, map[string]any{"form": form})
}

// MonthlyEntries 列出当前授权团队范围内的完整答卷；普通员工不能通过此管理接口读他人信息。
// 返回 entries，数据库失败直接报告，不以空列表伪装成功。
func MonthlyEntries(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	entries, err := g.Identity().ListMonthlyEntries(r.Context(), actorOf(p), r.PathValue("form_id"))
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, http.StatusOK, map[string]any{"entries": entries})
}

// MonthlyResponse 保存当前员工自己的选择；仅接受 option_id 和 revision，不能指定其他用户或伪造提交时间。
// 领域在事务内校验实时截止与版本，成功返回最新答卷。
func MonthlyResponse(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	body, ok := monthlyBody[struct {
		OptionID string `json:"option_id"`
		Revision int64  `json:"revision"`
	}](w, r)
	if !ok {
		return
	}
	entry, err := g.Identity().SubmitMonthlyEntry(r.Context(), actorOf(p), r.PathValue("form_id"), body.OptionID, body.Revision)
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, http.StatusOK, map[string]any{"entry": entry})
}

// MonthlySupplement 对指定快照成员授权补录；reason 必填且与前后选择一同审计，不能借路径扩大团队范围。
// 参数来自已认证请求；失败保留旧答卷，成功返回最新 entry。
func MonthlySupplement(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	body, ok := monthlyBody[struct {
		OptionID string `json:"option_id"`
		Revision int64  `json:"revision"`
		Reason   string `json:"reason"`
	}](w, r)
	if !ok {
		return
	}
	entry, err := g.Identity().SupplementMonthlyEntry(r.Context(), actorOf(p), r.PathValue("form_id"), r.PathValue("user_id"), body.OptionID, body.Reason, body.Revision)
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, http.StatusOK, map[string]any{"entry": entry})
}

// MonthlyRoles 列出或创建组织业务角色；只允许当前组织/平台管理员，动作目录不包含平台敏感能力。
// 保存仅影响新填报业务授权，返回 roles/role，不改变已有组织角色或预算权限。
func MonthlyRoles(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	if r.Method == http.MethodGet {
		roles, err := g.Identity().ListMonthlyRoles(r.Context(), actorOf(p), r.URL.Query().Get("organization_id"))
		if err != nil {
			monthlyFailure(w, r, err)
			return
		}
		util.WriteJSON(w, http.StatusOK, map[string]any{"roles": roles})
		return
	}
	body, ok := monthlyBody[struct {
		OrganizationID string `json:"organization_id"`
		iam.MonthlyRoleInput
	}](w, r)
	if !ok {
		return
	}
	role, err := g.Identity().SaveMonthlyRole(r.Context(), actorOf(p), body.OrganizationID, "", body.MonthlyRoleInput)
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, http.StatusOK, map[string]any{"role": role})
}

// MonthlyRoleDetail 修改或删除组织业务角色；删除携带组织和已读版本，避免并发误删。
// 旧范围或无权成员的请求失败，不授予当前调用者新的权限。
func MonthlyRoleDetail(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	if r.Method == http.MethodDelete {
		revision, err := strconv.ParseInt(r.URL.Query().Get("revision"), 10, 64)
		if err != nil {
			monthlyFailure(w, r, &iam.MonthlyError{Code: "monthly_invalid", Field: "revision"})
			return
		}
		err = g.Identity().DeleteMonthlyRole(r.Context(), actorOf(p), r.URL.Query().Get("organization_id"), r.PathValue("role_id"), revision)
		if err != nil {
			monthlyFailure(w, r, err)
			return
		}
		util.WriteJSON(w, http.StatusOK, map[string]any{"status": "success"})
		return
	}
	body, ok := monthlyBody[struct {
		OrganizationID string `json:"organization_id"`
		iam.MonthlyRoleInput
	}](w, r)
	if !ok {
		return
	}
	role, err := g.Identity().SaveMonthlyRole(r.Context(), actorOf(p), body.OrganizationID, r.PathValue("role_id"), body.MonthlyRoleInput)
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, http.StatusOK, map[string]any{"role": role})
}

// MonthlyRoleMembers 原子替换一个角色的授权成员；空列表撤销全部，跨组织成员及旧版本拒绝。
// 返回更新后的 role；操作写审计，不发送外部消息，不创建凭据。
func MonthlyRoleMembers(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	body, ok := monthlyBody[struct {
		OrganizationID string                `json:"organization_id"`
		UserIDs        []string              `json:"user_ids"`
		Revision       int64                 `json:"revision"`
		MemberExpiry   map[string]*time.Time `json:"member_expiry"`
	}](w, r)
	if !ok {
		return
	}
	// 仅显式空数组表达撤销全部成员；漏传或 null 不是用户作出的清空决定。
	if body.UserIDs == nil {
		monthlyFailure(w, r, &iam.MonthlyError{Code: "monthly_invalid", Field: "user_ids"})
		return
	}
	role, err := g.Identity().AssignRoleExpiries(r.Context(), actorOf(p), body.OrganizationID, r.PathValue("role_id"), body.UserIDs, body.Revision, body.MemberExpiry)
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, http.StatusOK, map[string]any{"role": role})
}

// MonthlyLifecycle 按会话和读取版本处理草稿删除或发布状态变更。删除成功返回编号，其他操作返回更新后的表单，错误返回稳定业务码。
func MonthlyLifecycle(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	in, ok := monthlyBody[iam.MonthlyLifecycleInput](w, r, "revision", "action")
	if !ok {
		return
	}
	// 删除不要求另填操作说明，审计由后端记录身份、表单和版本；其余动作继续由领域层强制校验原因。
	if in.Action == "delete_draft" {
		id := r.PathValue("form_id")
		if in.DefaultOptionID != "" || in.Reason != "" {
			monthlyFailure(w, r, &iam.MonthlyError{Code: "monthly_invalid", Field: "body"})
			return
		}
		if err := g.Identity().DeleteMonthlyDraft(r.Context(), actorOf(p), id, in.Revision); err != nil {
			monthlyFailure(w, r, err)
			return
		}
		util.WriteJSON(w, 200, map[string]any{"deleted_id": id})
		return
	}
	f, err := g.Identity().ChangeMonthlyLifecycle(r.Context(), actorOf(p), r.PathValue("form_id"), in)
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, 200, map[string]any{"form": f})
}
