package identity

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/sunqirui1987/xhub/internal/auth"
	"github.com/sunqirui1987/xhub/internal/iam"
	"github.com/sunqirui1987/xhub/internal/util"
)

// quotaApprovalQuery 读取只含一个非空组织标识的查询，拒绝重复参数，避免代理与服务端选值不一致。
// 返回组织及有效标志；先检查会话后调用，失败只写本次响应，不访问业务数据。
func quotaApprovalQuery(w http.ResponseWriter, r *http.Request) (string, bool) {
	values := r.URL.Query()["organization_id"]
	if len(values) != 1 || strings.TrimSpace(values[0]) == "" || len(values[0]) > 128 {
		monthlyFailure(w, r, &iam.MonthlyError{Code: "monthly_invalid", Field: "organization_id"})
		return "", false
	}
	return values[0], true
}

// quotaApprovalRead 共享会话和组织查询边界，供只读审批接口使用；成功返回真实会话及组织，权限在领域再次检查。
func quotaApprovalRead(g Gate, w http.ResponseWriter, r *http.Request) (*auth.Principal, string, bool) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return nil, "", false
	}
	org, ok := quotaApprovalQuery(w, r)
	if !ok {
		return nil, "", false
	}
	if !monthlyOrganization(g, w, r, p, org) {
		return nil, "", false
	}
	return p, org, true
}

// QuotaApprovalContext 返回本人的周期、能力和授权范围内候选项；只接受登录会话，禁止从客户端指定另一身份。
func QuotaApprovalContext(g Gate, w http.ResponseWriter, r *http.Request) {
	p, org, ok := quotaApprovalRead(g, w, r)
	if !ok {
		return
	}
	result, err := g.Identity().GetQuotaApprovalContext(r.Context(), actorOf(p), org, g.Identity().BudgetCycleNow())
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, http.StatusOK, result)
}

// quotaApprovalPolicyBody 是完整组织规则输入；嵌入领域类型保留同一 JSON 契约，HTTP 显式检查零值字段的存在性。
type quotaApprovalPolicyBody struct {
	OrganizationID string `json:"organization_id"`
	iam.QuotaApprovalPolicyInput
}

// QuotaApprovalPolicy 保存有版本的审批规则；开关、通知开关、门槛均需显式提供，保存不追溯修改已有申请。
func QuotaApprovalPolicy(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	body, ok := monthlyBody[quotaApprovalPolicyBody](w, r, "organization_id", "enabled", "notifications_enabled", "revision", "steps", "steps.*.id", "steps.*.name", "steps.*.metric", "steps.*.when", "steps.*.threshold", "steps.*.approver_type", "steps.*.approver_id")
	if !ok {
		return
	}
	if !monthlyOrganization(g, w, r, p, body.OrganizationID) {
		return
	}
	result, err := g.Identity().SaveQuotaApprovalPolicy(r.Context(), actorOf(p), body.OrganizationID, body.QuotaApprovalPolicyInput, g.Identity().BudgetCycleNow())
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, http.StatusOK, result)
}

// quotaApprovalDelegationBody 传递有明确时限及团队范围的代理配置；不会赋予代理人原来没有的审批权限。
type quotaApprovalDelegationBody struct {
	OrganizationID string `json:"organization_id"`
	iam.QuotaDelegationInput
}

// QuotaApprovalDelegations 列出或保存当前组织授权范围的代理关系；更新以 revision 防覆盖，停用保留历史证据。
func QuotaApprovalDelegations(g Gate, w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		p, org, ok := quotaApprovalRead(g, w, r)
		if !ok {
			return
		}
		rows, err := g.Identity().ListQuotaDelegations(r.Context(), actorOf(p), org, g.Identity().BudgetCycleNow())
		if err != nil {
			monthlyFailure(w, r, err)
			return
		}
		util.WriteJSON(w, http.StatusOK, map[string]any{"delegations": rows})
		return
	}
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	body, ok := monthlyBody[quotaApprovalDelegationBody](w, r, "organization_id", "principal_id", "delegate_id", "team_ids", "starts_at", "ends_at", "enabled", "revision")
	if !ok {
		return
	}
	if !monthlyOrganization(g, w, r, p, body.OrganizationID) {
		return
	}
	result, err := g.Identity().SaveQuotaDelegation(r.Context(), actorOf(p), body.OrganizationID, r.PathValue("delegation_id"), body.QuotaDelegationInput, g.Identity().BudgetCycleNow())
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, http.StatusOK, result)
}

// quotaApprovalRequestBody 是本人提额输入；服务端从会话确认申请人，不能通过正文修改组织外人员的额度。
type quotaApprovalRequestBody struct {
	OrganizationID string `json:"organization_id"`
	iam.QuotaApprovalRequestInput
}

// QuotaApprovalRequests 返回本人/待办/管理列表或创建申请；未知视图明确拒绝，业务受理后返回实际持久化状态。
func QuotaApprovalRequests(g Gate, w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		p, org, ok := quotaApprovalRead(g, w, r)
		if !ok {
			return
		}
		views := r.URL.Query()["view"]
		if len(views) != 1 || (views[0] != "mine" && views[0] != "inbox" && views[0] != "managed") {
			monthlyFailure(w, r, &iam.MonthlyError{Code: "monthly_invalid", Field: "view"})
			return
		}
		cursors := r.URL.Query()["before"]
		if len(cursors) > 1 || (len(cursors) == 1 && (strings.TrimSpace(cursors[0]) == "" || len(cursors[0]) > 128)) {
			monthlyFailure(w, r, &iam.MonthlyError{Code: "monthly_invalid", Field: "before"})
			return
		}
		before := ""
		if len(cursors) == 1 {
			before = cursors[0]
		}
		page, err := g.Identity().ListQuotaApprovalRequestsPage(r.Context(), actorOf(p), org, views[0], before, g.Identity().BudgetCycleNow())
		if err != nil {
			monthlyFailure(w, r, err)
			return
		}
		util.WriteJSON(w, http.StatusOK, page)
		return
	}
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	body, ok := monthlyBody[quotaApprovalRequestBody](w, r, "organization_id", "period_id", "period_revision", "target_budget", "reason", "idempotency_key")
	if !ok {
		return
	}
	if !monthlyOrganization(g, w, r, p, body.OrganizationID) {
		return
	}
	result, err := g.Identity().CreateQuotaApprovalRequest(r.Context(), actorOf(p), body.OrganizationID, body.QuotaApprovalRequestInput, g.Identity().BudgetCycleNow())
	quotaApprovalResult(g, w, r, result, err)
}

// QuotaApprovalDetail 按组织及资源读取完整进度；站内信深链接也走此验权，不因为曾收到消息而保留数据访问权。
func QuotaApprovalDetail(g Gate, w http.ResponseWriter, r *http.Request) {
	p, org, ok := quotaApprovalRead(g, w, r)
	if !ok {
		return
	}
	result, err := g.Identity().GetQuotaApprovalRequest(r.Context(), actorOf(p), org, r.PathValue("request_id"), g.Identity().BudgetCycleNow())
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, http.StatusOK, result)
}

// quotaApprovalDecisionBody 是有版本和幂等键的节点决策；批准不等于成功加额，最终以返回 status 为准。
type quotaApprovalDecisionBody struct {
	OrganizationID string `json:"organization_id"`
	iam.QuotaApprovalDecisionInput
}

// QuotaApprovalDecision 办理当前待办，领域层核对真实审批人或有效代理及当前预算；不让客户端直接指定生效状态。
func QuotaApprovalDecision(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	body, ok := monthlyBody[quotaApprovalDecisionBody](w, r, "organization_id", "revision", "idempotency_key", "decision", "reason")
	if !ok {
		return
	}
	if !monthlyOrganization(g, w, r, p, body.OrganizationID) {
		return
	}
	result, err := g.Identity().DecideQuotaApprovalRequest(r.Context(), actorOf(p), body.OrganizationID, r.PathValue("request_id"), body.QuotaApprovalDecisionInput, g.Identity().BudgetCycleNow())
	quotaApprovalResult(g, w, r, result, err)
}

// quotaApprovalCommandBody 复用撤回和失败重试的必填版本、原因与幂等键；不包含可绕过领域校验的金额。
type quotaApprovalCommandBody struct {
	OrganizationID string `json:"organization_id"`
	iam.QuotaApprovalCommandInput
}

// quotaApprovalCommand 解析并执行撤回或失败重试；kind 由固定处理器传入，不接受客户端注入的命令名。
// 事务成功后以现有结果响应，通知仅尽力投递，不把投递失败伪装成额度执行失败。
func quotaApprovalCommand(g Gate, w http.ResponseWriter, r *http.Request, kind string) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	body, ok := monthlyBody[quotaApprovalCommandBody](w, r, "organization_id", "revision", "idempotency_key", "reason")
	if !ok {
		return
	}
	if !monthlyOrganization(g, w, r, p, body.OrganizationID) {
		return
	}
	var result *iam.QuotaApprovalRequest
	var err error
	if kind == "withdraw" {
		result, err = g.Identity().WithdrawQuotaApprovalRequest(r.Context(), actorOf(p), body.OrganizationID, r.PathValue("request_id"), body.QuotaApprovalCommandInput, g.Identity().BudgetCycleNow())
	} else {
		result, err = g.Identity().RetryQuotaApprovalRequest(r.Context(), actorOf(p), body.OrganizationID, r.PathValue("request_id"), body.QuotaApprovalCommandInput, g.Identity().BudgetCycleNow())
	}
	quotaApprovalResult(g, w, r, result, err)
}

// QuotaApprovalWithdraw 撤回本人的未完成申请；必须有原因，已生效记录不允许撤回以隐藏额度调整。
func QuotaApprovalWithdraw(g Gate, w http.ResponseWriter, r *http.Request) {
	quotaApprovalCommand(g, w, r, "withdraw")
}

// QuotaApprovalRetry 由最终节点的有效处理人重试已批准但执行失败的申请；旧周期、失效授权或幂等冲突明确拒绝。
func QuotaApprovalRetry(g Gate, w http.ResponseWriter, r *http.Request) {
	quotaApprovalCommand(g, w, r, "retry")
}

// quotaApprovalReassignBody 要求明确的新审批人和原因；只允许改派当前未决节点，不重写已完成历史。
type quotaApprovalReassignBody struct {
	OrganizationID string `json:"organization_id"`
	iam.QuotaApprovalReassignInput
}

// QuotaApprovalReassign 将当前节点改派给同范围有审批权限的人员；管理者须有独立改派权限，不能借此直接批准申请。
func QuotaApprovalReassign(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	body, ok := monthlyBody[quotaApprovalReassignBody](w, r, "organization_id", "revision", "idempotency_key", "reason", "approver_id")
	if !ok {
		return
	}
	if !monthlyOrganization(g, w, r, p, body.OrganizationID) {
		return
	}
	result, err := g.Identity().ReassignQuotaApprovalRequest(r.Context(), actorOf(p), body.OrganizationID, r.PathValue("request_id"), body.QuotaApprovalReassignInput, g.Identity().BudgetCycleNow())
	quotaApprovalResult(g, w, r, result, err)
}

// quotaApprovalResult 响应已提交的业务结果，并在最多 300ms 内投递该申请的安全站内提醒。
// 投递失败保留 outbox 供后台重试；不得返回失败导致用户误以为已经成功的审批未保存。
func quotaApprovalResult(g Gate, w http.ResponseWriter, r *http.Request, result *iam.QuotaApprovalRequest, err error) {
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	dispatch, cancel := context.WithTimeout(r.Context(), 300*time.Millisecond)
	defer cancel()
	if err := g.Identity().DispatchQuotaApprovalNotifications(dispatch, result.OrganizationID, result.ID); err != nil {
		util.Error("quota approval notification delivery deferred")
	}
	util.WriteJSON(w, http.StatusOK, result)
}
