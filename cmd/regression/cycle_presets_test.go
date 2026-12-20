package regression

import "testing"

// TestStudioIndependentPresets 在隔离库内复用名单和选项、保存草稿、改名、删除并重新发布。
// 仅已保存的组合可复用原选项，越权和并发覆盖被拦截，原日期、成员、默认额度保持不变。harness 删除本例数据。
func TestStudioIndependentPresets(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	const start = "2027-02-15T00:00:00Z"
	const end = "2027-03-10T00:00:00Z"
	h.ok("PUT", "/budget-cycles", f.admin, map[string]any{"organization_id": f.org, "enabled": true, "from_forms": true, "add_window": true, "manual_start": start, "manual_end": end, "schedule": map[string]any{"day": 0, "hour": 0, "minute": 0, "timezone": "Asia/Shanghai"}, "default_budget": 0, "user_ids": []string{}, "overrides": []any{}, "revision": 0})
	body := manualDraftBody(f, end)
	preset := map[string]any{"action": "template", "name": "Design", "kind": "audience", "organization_id": f.org, "spec": map[string]any{"team_ids": body["team_ids"], "user_ids": body["user_ids"]}, "receipt": "people-create"}
	audience := h.ok("POST", "/cycle-studio", f.admin, preset).json()["id"]
	draft := h.ok("POST", "/monthly-forms", f.admin, body).json()["form"].(map[string]any)
	delete(body, "organization_id")
	bundle := h.ok("POST", "/cycle-studio", f.admin, map[string]any{"organization_id": f.org, "action": "template", "kind": "bundle", "name": "Saved", "receipt": "bundle-create", "spec": map[string]any{"bundle": body}}).json()["id"]
	body["organization_id"] = f.org
	preset["id"], preset["name"], preset["version"], preset["receipt"] = audience, "Renamed", 1, "people-change"
	preset["spec"] = map[string]any{"team_ids": []string{f.peerTeam}}
	revised := h.ok("POST", "/cycle-studio", f.admin, preset).json()["id"]
	for _, c := range []struct {
		kind string
		id   any
	}{{"audience", revised}, {"plan", body["plan_id"]}} {
		remove := map[string]any{"id": c.id, "action": "remove_template", "organization_id": f.org, "kind": c.kind, "version": 1, "receipt": "remove-" + c.kind}
		monthlyAssertError(t, h.do("POST", "/cycle-studio", f.worker.session, remove), 403, "monthly_forbidden")
		h.ok("POST", "/cycle-studio", f.admin, remove)
		h.ok("POST", "/cycle-studio", f.admin, remove)
		remove["receipt"] = "stale-" + c.kind
		monthlyAssertError(t, h.do("POST", "/cycle-studio", f.admin, remove), 404, "monthly_not_found")
	}
	view := listField(h.ok("GET", "/cycle-studio?organization_id="+f.org, f.admin, nil).json(), "templates")
	if len(view) != 1 || view[0]["id"] != bundle {
		t.Fatal("撤下后出现原模板或误删组合")
	}
	monthlyAssertError(t, h.do("POST", "/monthly-forms", f.admin, body), 404, "monthly_not_found")
	body["bundle_id"] = bundle
	reused := h.ok("POST", "/monthly-forms", f.admin, body).json()["form"].(map[string]any)
	if reused["default_option_id"] != "A" || reused["linked"] != true {
		t.Fatalf("已存组合丢失原选项: %#v", reused)
	}
	h.ok("POST", "/cycle-studio", f.admin, map[string]any{"action": "remove_window", "organization_id": f.org, "version": 1, "receipt": "before-publication", "start": start, "end": end})
	h.ok("POST", "/monthly-forms/"+strField(draft, "id")+"/publish", f.admin, map[string]any{"revision": draft["revision"]})
	f.setTime(start)
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	if rows := f.periods(f.admin); len(rows) != 1 || rows[0]["user_id"] != f.worker.id || rows[0]["total_budget"] != float64(100) {
		t.Fatalf("已复制的名单、日期或选项被错误改动 %v", rows)
	}
	preset["name"], preset["version"], preset["id"], preset["receipt"] = "Renamed", 0, "", "people-rebuild"
	h.ok("POST", "/cycle-studio", f.admin, preset)
}

// TestMonthlyTeamReader 在两团队的真实组织中只赋予一个团队的查看答卷权限；查看不包含越权行、代改、发放、导出或审批。私有库随测试回收。
func TestMonthlyTeamReader(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	b := monthlyFormBody(f.org, false)
	b["studio"] = true
	b["user_ids"] = []string{f.worker.id, f.peer.id}
	id, _ := monthlyCreatePublished(t, f.monthlyFixture, b)
	approvalGrant(t, f, "Reader", []string{f.finance.id}, []string{f.team}, []string{"entry.read"})
	path := "/monthly-forms/" + id
	view := h.ok("GET", path, f.finance.session, nil).json()["form"].(map[string]any)
	if view["participant_count"] != float64(1) || view["audience_limited"] != true {
		t.Fatalf("未按查看范围收窄人数 %v", view)
	}
	rows := listField(h.ok("GET", path+"/entries", f.finance.session, nil).json(), "entries")
	if len(rows) != 1 || rows[0]["user_id"] != f.worker.id || rows[0]["can_supplement"] == true {
		t.Fatalf("团队只读权限泄露其他答卷或包含代改权限 %v", rows)
	}
	monthlyAssertError(t, h.do("PUT", path+"/entries/"+f.worker.id, f.finance.session, map[string]any{"option_id": "gateway", "revision": 0, "reason": "test"}), 403, "monthly_forbidden")
	monthlyAssertError(t, h.do("POST", path+"/export?kind=choices", f.finance.session, map[string]any{"user_ids": []string{f.worker.id}}), 403, "monthly_forbidden")
	if len(listField(h.ok("GET", "/cycle-studio?organization_id="+f.org, f.finance.session, nil).json(), "tickets")) != 0 {
		t.Fatal("查看答卷不应授予审批权")
	}
}

// TestMonthlyScopedReaderVisibility 用指定人员但未限定团队的方案验证只读身份不能查看未发布名单、其他团队标题或内容。
// 真实读接口逐项校验，数据库和会话均由独立用例回收。
func TestMonthlyScopedReaderVisibility(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	approvalGrant(t, f, "Reader limited", []string{f.finance.id}, []string{f.team}, []string{"entry.read"})
	b := monthlyFormBody(f.org, false)
	b["studio"] = true
	b["user_ids"] = []string{f.peer.id}
	draft := h.ok("POST", "/monthly-forms", f.admin, b).json()["form"].(map[string]any)
	path := "/monthly-forms/" + strField(draft, "id")
	monthlyAssertError(t, h.do("GET", path, f.finance.session, nil), 403, "monthly_forbidden")
	h.ok("POST", path+"/publish", f.admin, map[string]any{"revision": draft["revision"]})
	monthlyAssertError(t, h.do("GET", path, f.finance.session, nil), 403, "monthly_forbidden")
	rows := listField(h.ok("GET", "/monthly-forms?organization_id="+f.org, f.finance.session, nil).json(), "forms")
	if len(rows) > 0 {
		t.Fatal("指定人员不在授权团队，不能显示方案")
	}
}
