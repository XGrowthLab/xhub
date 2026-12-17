package regression

import "testing"

// TestCycleStudioManualForms 通过真实 HTTP 和隔离数据库验证人员模板授权与幂等、建表事务、发布锁、到期暂停和非整月关账。harness 自动清理。
func TestCycleStudioManualForms(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	input := f.input()
	input["from_forms"] = true
	input["user_ids"] = []string{}
	input["overrides"] = []any{}
	input["default_budget"] = 0
	input["manual_start"] = "2027-02-15T00:00:00Z"
	input["manual_end"] = "2027-02-19T04:18:00Z"
	input["schedule"] = map[string]any{"day": 0, "hour": 0, "minute": 0, "timezone": "Asia/Shanghai"}
	if r := h.do("PUT", "/budget-cycles", f.worker.session, input); r.status != 403 {
		t.Fatalf("普通员工修改周期 %s", r.describe())
	}
	if p := h.ok("POST", "/budget-cycles/preview", f.admin, input).json(); p["can_apply"] != true {
		t.Fatalf("单次区间无法预览 %#v", p)
	}
	people := map[string]any{"organization_id": f.org, "action": "template", "kind": "audience", "receipt": "people-0001", "name": "名单", "spec": map[string]any{"team_ids": []string{f.team}, "user_ids": []string{f.worker.id}}}
	if r := h.do("POST", "/cycle-studio", f.worker.session, people); r.status != 403 {
		t.Fatalf("员工越权写入人员模板 %s", r.describe())
	}
	preset := h.ok("POST", "/cycle-studio", f.admin, people).json()["id"]
	if preset == nil || preset != h.ok("POST", "/cycle-studio", f.admin, people).json()["id"] {
		t.Fatal("重复请求没有复用模板回执")
	}
	people["receipt"] = "people-0002"
	if r := h.do("POST", "/cycle-studio", f.admin, people); r.status != 409 {
		t.Fatalf("没有防止模板版本覆盖 %s", r.describe())
	}
	h.ok("PUT", "/budget-cycles", f.admin, input)
	b := manualDraftBody(f, "2027-02-19T04:18:00Z")
	b["approvals"] = map[string]any{"batch": map[string]string{"template": "missing"}}
	if r := h.do("POST", "/monthly-forms", f.admin, b); r.status < 400 || r.status >= 500 {
		t.Fatalf("无效审批关联未阻断 %s", r.describe())
	}
	if len(listField(h.ok("GET", "/monthly-forms?organization_id="+f.org+"&mine=false", f.admin, nil).json(), "forms")) > 0 {
		t.Fatal("审批失败留下了半张表")
	}
	delete(b, "approvals")
	form := h.ok("POST", "/monthly-forms", f.admin, b).json()["form"].(map[string]any)
	id := strField(form, "id")
	if form["linked"] != true {
		t.Fatalf("保存未返回已关联草稿 %#v", form)
	}
	h.ok("POST", "/monthly-forms/"+id+"/publish", f.admin, map[string]any{"revision": 2})
	input["revision"] = 1
	input["manual_end"] = "2027-02-20T00:00:00Z"
	if p := h.ok("POST", "/budget-cycles/preview", f.admin, input).json(); p["can_apply"] != false {
		t.Fatal("已发布表可随意改期")
	}
	if r := h.do("PUT", "/budget-cycles", f.admin, input); r.status < 400 || r.status >= 500 {
		t.Fatalf("未拦截改期 %s", r.describe())
	}
	f.setTime("2027-02-15T00:01:00Z")
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	if p := f.period(f.worker.id, "2027-02-15T00:00:00Z"); p["status"] != "blocked" || p["reason"] != "cycle_waiting" {
		t.Fatalf("未确认却发放 %#v", p)
	}
	f.setTime("2027-02-19T04:18:01Z")
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	v := h.ok("GET", "/budget-cycles?organization_id="+f.org, f.admin, nil).json()
	if v["policy"].(map[string]any)["enabled"] != false || len(f.periods(f.admin)) != 1 {
		t.Fatal("手动周期结束后仍在续发")
	}
	// 已经关账后再次预览和保存。重复执行关账不能自增版本，排期可编辑，且没有关联表单时不应生成任何成员额度。
	input["revision"] = v["policy"].(map[string]any)["revision"]
	input["manual_start"] = "2027-03-02T10:00:00Z"
	input["manual_end"] = "2027-03-07T12:00:00Z"
	next := h.ok("PUT", "/budget-cycles", f.admin, input).json()
	input["revision"] = next["policy"].(map[string]any)["revision"]
	input["manual_end"] = "2027-03-08T12:00:00Z"
	updated := h.ok("PUT", "/budget-cycles", f.admin, input).json()
	if !sameCycleInstant(strField(updated["policy"].(map[string]any), "manual_end"), "2027-03-08T12:00:00Z") {
		t.Fatal("未发布时不能调整日期")
	}
	f.setTime("2027-03-03T01:01:00Z")
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	if len(f.periods(f.admin)) != 1 {
		t.Fatal("新周期未发布表单却沿用上期人员")
	}
}

// manualDraftBody 给本组隔离夹具生成固定起点、指定截止的研发额度表请求，附带已持久化的模板编号，随调用测试一起清理。
func manualDraftBody(f *cycleFixture, end string) map[string]any {
	f.h.t.Helper()
	h := f.h
	plan := h.ok("POST", "/cycle-studio", f.admin, map[string]any{"organization_id": f.org, "action": "template", "kind": "plan", "receipt": "schedule-test", "name": "月度", "spec": map[string]any{"default": "A", "options": []any{map[string]any{"id": "A", "label": "A", "amount_usd": 100, "pool_usd": 150}, map[string]any{"id": "B", "label": "B", "amount_usd": 0, "pool_usd": 0}}}}).json()
	b := monthlyFormBody(f.org, true)
	b["studio"] = true
	b["team_ids"] = []string{f.team}
	b["user_ids"] = []string{f.worker.id}
	b["opens_at"] = "2026-01-01T00:00:00Z"
	b["closes_at"] = "2026-02-01T00:00:00Z"
	b["period_start"] = "2027-02-15T00:00:00Z"
	b["period_end"] = end
	b["month"] = "2027-02"
	b["plan_id"] = plan["id"]

	return b
}

// TestCycleStudioManualTransition 模拟原有自动续期组织已发布下期表单。切换只保留精确匹配的日期和发布名单，不续发未入选的固定人员；harness 回收数据库。
func TestCycleStudioManualTransition(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	legacy := f.input()
	h.ok("PUT", "/budget-cycles", f.admin, legacy)
	b := manualDraftBody(f, "2027-03-15T00:00:00Z")
	form := h.ok("POST", "/monthly-forms", f.admin, b).json()["form"].(map[string]any)
	id := strField(form, "id")
	h.ok("POST", "/monthly-forms/"+id+"/publish", f.admin, map[string]any{"revision": 2})
	manual := map[string]any{"organization_id": f.org, "revision": 1, "from_forms": true, "enabled": true, "manual_start": b["period_start"], "manual_end": b["period_end"], "schedule": map[string]any{"day": 0, "hour": 0, "minute": 0, "timezone": "Asia/Shanghai"}, "default_budget": 0, "user_ids": []string{}, "overrides": []any{}}
	preview := h.ok("POST", "/budget-cycles/preview", f.admin, manual).json()
	if preview["can_apply"] != true || preview["published"] == nil {
		t.Fatalf("已发布的同时间表无法保留 %#v", preview)
	}
	h.ok("PUT", "/budget-cycles", f.admin, manual)
	legacy["revision"] = 2
	if r := h.do("PUT", "/budget-cycles", f.admin, legacy); r.status < 400 || r.status >= 500 {
		t.Fatalf("旧客户端恢复自动续期 %s", r.describe())
	}
	f.setTime("2027-02-15T00:01:00Z")
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	if periods := f.periods(f.admin); len(periods) != 1 || periods[0]["user_id"] != f.worker.id || periods[0]["reason"] != "cycle_waiting" {
		t.Fatalf("不应沿用固定名单或跳过待确认 %#v", periods)
	}
}
