package identity

import (
	"net/http"

	"github.com/sunqirui1987/xhub/internal/util"
)

// mountQuotaApprovals 注册组织提额流程路由；模块启动时接入会话认证，所有资源仍由领域层实时验权。
// reg 为路由注册器，g 为宿主；仅注册处理器，不自动启用审批或改变任何已有额度。
func mountQuotaApprovals(reg util.Registrar, g Gate) {
	reg.Handle("GET /quota-approvals/context", func(w http.ResponseWriter, r *http.Request) { QuotaApprovalContext(g, w, r) })
	reg.Handle("PUT /quota-approvals/policy", func(w http.ResponseWriter, r *http.Request) { QuotaApprovalPolicy(g, w, r) })
	reg.Handle("GET /quota-approvals/delegations", func(w http.ResponseWriter, r *http.Request) { QuotaApprovalDelegations(g, w, r) })
	reg.Handle("POST /quota-approvals/delegations", func(w http.ResponseWriter, r *http.Request) { QuotaApprovalDelegations(g, w, r) })
	reg.Handle("PUT /quota-approvals/delegations/{delegation_id}", func(w http.ResponseWriter, r *http.Request) { QuotaApprovalDelegations(g, w, r) })
	reg.Handle("GET /quota-approvals/requests", func(w http.ResponseWriter, r *http.Request) { QuotaApprovalRequests(g, w, r) })
	reg.Handle("POST /quota-approvals/requests", func(w http.ResponseWriter, r *http.Request) { QuotaApprovalRequests(g, w, r) })
	reg.Handle("GET /quota-approvals/requests/{request_id}", func(w http.ResponseWriter, r *http.Request) { QuotaApprovalDetail(g, w, r) })
	reg.Handle("POST /quota-approvals/requests/{request_id}/decision", func(w http.ResponseWriter, r *http.Request) { QuotaApprovalDecision(g, w, r) })
	reg.Handle("POST /quota-approvals/requests/{request_id}/withdraw", func(w http.ResponseWriter, r *http.Request) { QuotaApprovalWithdraw(g, w, r) })
	reg.Handle("POST /quota-approvals/requests/{request_id}/retry", func(w http.ResponseWriter, r *http.Request) { QuotaApprovalRetry(g, w, r) })
	reg.Handle("POST /quota-approvals/requests/{request_id}/reassign", func(w http.ResponseWriter, r *http.Request) { QuotaApprovalReassign(g, w, r) })
}
