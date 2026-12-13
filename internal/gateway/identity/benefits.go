package identity

import (
	"github.com/sunqirui1987/xhub/internal/authz"
	"github.com/sunqirui1987/xhub/internal/iam"
	"github.com/sunqirui1987/xhub/internal/util"
	"net/http"
)

// MonthlyBenefits 为登录用户提供本人申请或授权管理名单，写入前由领域层重新核对行版本和作用域。
func MonthlyBenefits(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	id := r.PathValue("form_id")
	if r.Method == http.MethodPost {
		b, ok := monthlyBody[iam.BenefitInput](w, r, "action", "versions", "reason")
		if !ok {
			return
		}
		if err := g.Identity().ChangeBenefits(r.Context(), actorOf(p), id, b); err != nil {
			monthlyFailure(w, r, err)
			return
		}
		util.WriteJSON(w, 200, map[string]bool{"saved": true})
		return
	}
	v, err := g.Identity().MonthlyBenefits(r.Context(), actorOf(p), id)
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, 200, v)
}

// BridgeBudgetCycle 对过渡期预览和确认统一做组织管理员校验，失败不提交部分用户。
func BridgeBudgetCycle(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	b, ok := monthlyBody[iam.BridgeInput](w, r, "organization_id", "revision", "user_ids")
	if !ok || !monthlyOrganization(g, w, r, p, b.OrganizationID) {
		return
	}
	if err := g.Authorize(r, p, authz.ActionOrgAdmin, authz.Object{Type: authz.ObjectOrg, ID: b.OrganizationID}); err != nil {
		monthlyFailure(w, r, err)
		return
	}
	v, err := g.Identity().BridgeBudgetCycle(r.Context(), actorOf(p), b)
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, 200, v)
}

// TeamLimitRequest 为团队管理员和组织管理员提供独立申请及决定入口；个人审批权限不在此生效。
func TeamLimitRequest(g Gate, w http.ResponseWriter, r *http.Request) {
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	b, ok := monthlyBody[iam.TeamLimitInput](w, r, "organization_id", "action", "reason")
	if !ok || !monthlyOrganization(g, w, r, p, b.OrganizationID) {
		return
	}
	if b.Action != "request" {
		if err := g.Authorize(r, p, authz.ActionOrgAdmin, authz.Object{Type: authz.ObjectOrg, ID: b.OrganizationID}); err != nil {
			monthlyFailure(w, r, err)
			return
		}
	}
	v, err := g.Identity().ChangeTeamLimit(r.Context(), actorOf(p), b)
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, 200, v)
}
