package iam

import "xorm.io/xorm"

// requestRoutes 是当前账号可见的流程匹配结果。只返回本人的表单和获授权的团队编号，不暴露模板和审批人。
type requestRoutes struct {
	Personal   bool     `json:"personal"`
	Department []string `json:"department,omitempty"`
	Change     []string `json:"change,omitempty"`
	Increase   []string `json:"increase,omitempty"`
}

// requestRouteView 为工作台读事务批量装载有实际模板的关联，返回当前用户的最小入口集合。
// 查询失败中止快照。这里只判断配置，提交仍由 newCycleTicket 校验实时资格、金额和节点。
func requestRouteView(s *xorm.Session, a *monthlyAccess, v *CycleStudioView) (requestRoutes, error) {
	var links []CycleLink
	err := s.SQL(`SELECT l.trigger_name,l.scope FROM cycle_links l
		JOIN cycle_templates t ON t.org=l.org AND t.id=l.template_id AND t.kind='flow'
		WHERE l.org=? AND l.trigger_name IN ('increase','department','change')`, a.OrganizationID).Find(&links)
	if err != nil {
		return requestRoutes{}, err
	}
	return availableRoutes(a, v, links), nil
}

// availableRoutes 只对工作台已授权的资源匹配组织内关联。表单级提额不能替代新版团队提额流程。
// 返回入口集合，不修改快照。普通员工不能借此枚举其他团队的流程或成员。
func availableRoutes(a *monthlyAccess, v *CycleStudioView, links []CycleLink) requestRoutes {
	type key struct{ kind, scope string }
	configured := make(map[key]bool, len(links))
	for _, l := range links {
		configured[key{l.TriggerName, l.Scope}] = true
	}
	// has 根据同一事项的表单、团队、组织范围判断是否有入口，不推断具体审批人。
	has := func(kind, team, form string) bool {
		return (form != "" && configured[key{kind, "form:" + form}]) || (team != "" && configured[key{kind, "team:" + team}]) || configured[key{kind, "org"}]
	}
	var out requestRoutes
	if w := v.Wallet; w != nil && w.Team != "" {
		out.Personal = a.allows("quota.request", w.Team) && has("increase", w.Team, "")
	}
	for _, row := range v.Rows {
		if row.User != a.UserID || !row.Linked || row.State != "applied" {
			continue
		}
		if has("change", row.Team, row.Form) {
			out.Change = append(out.Change, row.Form)
		}
		if !a.Monthly && row.Amount > 0 && a.allows("quota.request", row.Team) && has("increase", row.Team, row.Form) {
			out.Increase = append(out.Increase, row.Form)
		}
	}
	// addTeam 兼顾仅持有申请权和同时持有读权的两种来源，不把查看权限当作申请权限。
	addTeam := func(team string) {
		if a.allows("pool.request", team) && has("department", team, "") {
			out.Department = append(out.Department, team)
		}
	}
	for _, p := range v.Pools {
		addTeam(p.Team)
	}
	for _, p := range v.PoolRequests {
		addTeam(p.Team)
	}
	return out
}
