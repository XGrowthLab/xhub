package regression

import "testing"

// TestMonthlyCreditsPlatformOverride 通过隔离网关验证普通负责人只能自审本节点，平台特批可以终结多级审批。
// 覆盖锁定部分金额、无权调用、重复提交、审批暂占释放和平台本人单；私有 schema 由 harness 回收。
func TestMonthlyCreditsPlatformOverride(t *testing.T) {
	c := newCreditFixture(t)
	c.h.ok("POST", "/team/member_update", c.admin, map[string]any{"team_id": c.team, "user_id": c.worker.id, "role": "admin"})
	c.h.ok("POST", "/organization/member_add", c.admin, map[string]any{"organization_id": c.org, "member": map[string]any{"user_email": c.finance.email, "role": "org_admin"}})
	c.flow("increase", map[string]any{"name": "Team", "mode": "any", "lead": true}, map[string]any{"name": "Finance", "mode": "single", "reviewers": []string{c.finance.id}})
	c.flow("department", map[string]any{"name": "Finance", "mode": "single", "reviewers": []string{c.finance.id}})
	c.grant(c.team, "", 100)
	id := c.run(c.worker.session, "submit", map[string]any{"kind": "increase", "amount": 80})
	if r := c.ticket(c.worker.session, id); r["can_vote"] != true || r["can_override"] == true {
		t.Fatalf("自审与特批混淆 %v", r)
	}
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.worker.session, c.body("override_approve", map[string]any{"id": id, "version": 1})), 403, "monthly_forbidden")
	c.run(c.worker.session, "approve", map[string]any{"id": id, "version": 1, "amount": 50})
	c.checkPool(c.team, 20, 0, 0)
	if c.ticket(c.admin, id)["can_override"] != true || c.ticket(c.finance.session, id)["can_override"] == true {
		t.Fatal("组织与平台授权边界错误")
	}
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.finance.session, c.body("override_reject", map[string]any{"id": id, "version": 2})), 403, "monthly_forbidden")
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.admin, c.body("override_approve", map[string]any{"id": id, "version": 2, "reason": " "})), 400, "monthly_invalid")
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.admin, c.body("override_approve", map[string]any{"id": id, "version": 2, "amount": 80})), 400, "monthly_invalid")
	body := c.body("override_approve", map[string]any{"id": id, "version": 2, "reason": "Emergency"})
	for range 2 {
		c.h.ok("POST", "/cycle-studio", c.admin, body)
	}
	c.checkPool(c.team, 50, 50, 0)
	r := c.ticket(c.worker.session, id)
	votes := listField(r["payload"].(map[string]any), "votes")
	if r["state"] != "applied" || r["can_override"] == true || len(votes) != 2 || votes[1]["action"] != "override_approve" || votes[1]["reason"] != "Emergency" || votes[1]["by"] == votes[0]["by"] {
		t.Fatalf("平台特批记录错误 %v", r)
	}
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.finance.session, c.body("approve", map[string]any{"id": id, "version": 2})), 409, "monthly_conflict")
	id = c.run(c.worker.session, "submit", map[string]any{"kind": "increase", "amount": 50})
	c.checkPool(c.team, 0, 50, 0)
	c.run(c.admin, "override_reject", map[string]any{"id": id, "version": 1})
	if c.ticket(c.worker.session, id)["state"] != "rejected" {
		t.Fatal("平台否决未终止后续节点")
	}
	c.checkPool(c.team, 50, 50, 0)
	id = c.run(c.admin, "submit", map[string]any{"kind": "department", "team": c.team, "amount": 20})
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.admin, c.body("approve", map[string]any{"id": id, "version": 1})), 403, "monthly_forbidden")
	c.run(c.admin, "override_approve", map[string]any{"id": id, "version": 1})
	c.checkPool(c.team, 70, 50, 0)
}
