package regression

import "testing"

// TestBudgetCycleJoiningMember 用隔离组织、真实用户创建与团队接口验证整团队随入职更新。
// 加入时同日两份全额叠加，固定名单、其他团队以及到期后均不追加。重复调度不多发，结束由 harness 清理。
func TestBudgetCycleJoiningMember(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	const start = "2027-02-15T00:00:00Z"
	const end = "2027-03-10T00:00:00Z"
	h.ok("PUT", "/budget-cycles", f.admin, map[string]any{"organization_id": f.org, "enabled": true, "from_forms": true, "add_window": true, "manual_start": start, "manual_end": end, "schedule": map[string]any{"day": 0, "hour": 0, "minute": 0, "timezone": "Asia/Shanghai"}, "default_budget": 0, "user_ids": []string{}, "overrides": []any{}, "revision": 0})
	b := manualDraftBody(f, end)
	monthlyCreatePublished(t, f.monthlyFixture, b)
	b["user_ids"] = []string{}
	for _, title := range []string{"Team allowance", "Additional allowance"} {
		b["title"] = title
		monthlyCreatePublished(t, f.monthlyFixture, b)
	}
	// create 经真实路由创建指定团队的普通用户，返回用户标识，所有账号仅存在本例私有库。
	create := func(name, team string) string {
		t.Helper()
		return firstString(h.ok("POST", "/user/new", f.admin, map[string]any{"user_alias": name, "user_email": name + "@join.example.invalid", "user_role": "internal_user", "team_id": team, "password": "example-test-12345"}).json(), "user_id")
	}
	early := create("early", f.team)
	other := create("different", f.peerTeam)
	f.setTime(start)
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	initial := len(f.periods(f.admin))
	for _, row := range f.periods(f.admin) {
		if row["user_id"] == other {
			t.Fatal("新员工尚未转入目标团队就被发放")
		}
	}
	f.setTime("2027-03-09T23:58:00Z")
	late := create("late", f.team)
	h.ok("POST", "/team/member_delete", f.admin, map[string]any{"team_id": f.peerTeam, "user_id": other})
	h.ok("POST", "/team/member_add", f.admin, map[string]any{"team_id": f.team, "member": map[string]any{"user_email": "different@join.example.invalid", "role": "member"}})
	for _, user := range []string{early, late, other} {
		if p := f.period(user, start); p["status"] != "active" || p["total_budget"] != float64(200) || !sameCycleInstant(strField(p, "end_at"), end) {
			t.Fatalf("入组后未按原日期全额发放两份方案: %v", p)
		}
	}
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	if len(f.periods(f.admin)) != initial+2 {
		t.Fatalf("入组导致重复创建个人账期: %v", f.periods(f.admin))
	}
	f.setTime(end)
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	create("expired", f.team)
	if len(f.periods(f.admin)) != initial+2 || f.period(late, start)["status"] == "active" {
		t.Fatal("补发额度应与原方案同时收回，禁止过期后再发")
	}
}
