package identity

import (
	"github.com/sunqirui1987/xhub/internal/iam"
	"github.com/sunqirui1987/xhub/internal/util"
	"net/http"
)

// CycleStudio 通过会话校验和组织校验后读取实时工作区或应用一次带回执的动作；不同动作权限由事务内领域层判定。
func CycleStudio(g Gate, w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	p, ok := monthlySession(g, w, r)
	if !ok {
		return
	}
	var out any
	var err error
	if r.Method == http.MethodPost {
		b, ok := monthlyBody[iam.StudioCommand](w, r, "action", "organization_id", "receipt")
		if !ok || !monthlyOrganization(g, w, r, p, b.Org) {
			return
		}
		out, err = g.Identity().ChangeCycleStudio(r.Context(), actorOf(p), b)
	} else {
		org := r.URL.Query().Get("organization_id")
		if !monthlyOrganization(g, w, r, p, org) {
			return
		}
		out, err = g.Identity().CycleStudio(r.Context(), actorOf(p), org)
	}
	if err != nil {
		monthlyFailure(w, r, err)
		return
	}
	util.WriteJSON(w, 200, out)
}
