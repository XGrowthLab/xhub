package regression

import "testing"

// TestBudgetCycleStudioManualForms 通过真实 HTTP 和隔离数据库验证人员模板授权与幂等、建表事务、日期独立、未填按默认发放和非整月关账。harness 自动清理。
func TestBudgetCycleStudioManualForms(t *testing.T) {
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
	if p := h.ok("POST", "/budget-cycles/preview", f.admin, input).json(); p["can_apply"] != true || p["published"] != nil {
		t.Fatalf("已发布的方案不应锁定日期模板 %#v", p)
	}
	changed := h.ok("PUT", "/budget-cycles", f.admin, input).json()["policy"].(map[string]any)
	remove := map[string]any{"organization_id": f.org, "action": "remove_window", "receipt": "remove-date-01", "version": changed["revision"], "start": input["manual_start"], "end": input["manual_end"]}
	if r := h.do("POST", "/cycle-studio", f.worker.session, remove); r.status != 403 {
		t.Fatalf("普通账号删除了日期模板 %s", r.describe())
	}
	h.ok("POST", "/cycle-studio", f.admin, remove)
	h.ok("POST", "/cycle-studio", f.admin, remove)
	remove["receipt"] = "remove-date-02"
	if r := h.do("POST", "/cycle-studio", f.admin, remove); r.status != 409 {
		t.Fatalf("旧版本删除未被拦截 %s", r.describe())
	}
	studio := h.ok("GET", "/cycle-studio?organization_id="+f.org, f.admin, nil).json()
	if studio["windows"] != nil || studio["presets"] != nil {
		t.Fatal("修改后删除仍显示旧模板")
	}
	if r := h.do("POST", "/monthly-forms", f.admin, b); r.status != 400 {
		t.Fatalf("新方案仍能套用被删除的日期模板 %s", r.describe())
	}
	f.setTime("2027-02-15T00:01:00Z")
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	if p := f.period(f.worker.id, "2027-02-15T00:00:00Z"); p["status"] != "active" || p["base_budget"] != float64(100) || !sameCycleInstant(strField(p, "end_at"), "2027-02-19T04:18:00Z") {
		t.Fatalf("未按默认选项自动发放 %#v", p)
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

// TestBudgetCycleStudioManualTransition 模拟原有自动续期组织已发布下期表单。切换只保留精确匹配的日期和发布名单，不续发未入选的固定人员；harness 回收数据库。
func TestBudgetCycleStudioManualTransition(t *testing.T) {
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
	if periods := f.periods(f.admin); len(periods) != 1 || periods[0]["user_id"] != f.worker.id || periods[0]["status"] != "active" || periods[0]["base_budget"] != float64(100) {
		t.Fatalf("应仅给发布名单自动发放 %#v", periods)
	}
}

// TestBudgetCycleStudioMultiplePeriods 在隔离库通过接口倒序发布两个手工期次，验证交叠空模板、组合模板、未填默认、禁止手工确认、间隔关账和按表归因。harness 自动回收组织与数据。
func TestBudgetCycleStudioMultiplePeriods(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	const a = "2027-02-15T00:00:00Z"
	const b = "2027-02-19T04:18:00Z"
	const c = "2027-03-01T00:00:00Z"
	const d = "2027-04-01T00:00:00Z"
	input := map[string]any{"organization_id": f.org, "revision": 0, "from_forms": true, "enabled": true, "add_window": true, "manual_start": c, "manual_end": d, "schedule": map[string]any{"day": 0, "hour": 0, "minute": 0, "timezone": "Asia/Shanghai"}, "default_budget": 0, "user_ids": []string{}, "overrides": []any{}}
	h.ok("PUT", "/budget-cycles", f.admin, input)
	body := manualDraftBody(f, d)
	body["period_start"], body["month"], body["user_ids"] = c, "2027-03", []string{f.worker.id, f.silent.id}
	delete(body, "organization_id")
	bundle := map[string]any{"organization_id": f.org, "action": "template", "kind": "bundle", "name": "三月研发方案", "spec": map[string]any{"bundle": body}, "receipt": "march-template"}
	if r := h.do("POST", "/cycle-studio", f.worker.session, bundle); r.status != 403 {
		t.Fatalf("员工越权创建方案 %s", r.describe())
	}
	h.ok("POST", "/cycle-studio", f.admin, bundle)
	if len(listField(h.ok("GET", "/monthly-forms?organization_id="+f.org+"&mine=false", f.admin, nil).json(), "forms")) != 0 {
		t.Fatal("方案保存时不应生成草稿")
	}
	body["organization_id"] = f.org
	// publish 按传入的可编辑副本发布，返回表单编号，后续用来核实发放来源。
	publish := func() string {
		t.Helper()
		id := strField(h.ok("POST", "/monthly-forms", f.admin, body).json()["form"].(map[string]any), "id")
		h.ok("POST", "/monthly-forms/"+id+"/publish", f.admin, map[string]any{"revision": 2})
		return id
	}
	march := publish()
	input["revision"], input["manual_start"], input["manual_end"] = 1, a, b
	h.ok("PUT", "/budget-cycles", f.admin, input)
	input["revision"], input["manual_start"], input["manual_end"] = 2, b, "2027-03-02T01:00:00Z"
	h.ok("PUT", "/budget-cycles", f.admin, input)
	input["revision"] = 3
	body["period_start"], body["period_end"], body["month"], body["user_ids"] = a, b, "2027-02", []string{f.worker.id}
	publish()
	// view 查询完整后台工作区验证排序、状态和权限，任何接口失败立即终止。
	view := func() map[string]any {
		t.Helper()
		return h.ok("GET", "/cycle-studio?organization_id="+f.org, f.admin, nil).json()
	}
	v := view()
	if w := listField(v, "windows"); len(w) != 3 || !sameCycleInstant(strField(w[0], "start"), a) || !sameCycleInstant(strField(w[1], "start"), b) || !sameCycleInstant(strField(w[2], "start"), c) {
		t.Fatalf("手动期次排序错误 %v", w)
	}
	var tokens []string
	for _, r := range listField(v, "rows") {
		if r["form"] == march {
			if r["auto_default"] != true || r["automatic"] != true || r["state"] != "scheduled" {
				t.Fatalf("未填默认不应需要补录 %#v", r)
			}
			tokens = append(tokens, strField(r, "token"))
		}
	}
	if len(tokens) != 2 {
		t.Fatalf("参与成员数量 %d", len(tokens))
	}
	// 手工确认接口不能改变自动排期，手选一行和全选都应拒绝。
	for _, action := range []string{"preflight", "confirm", "verify", "retry"} {
		if res := h.do("POST", "/cycle-studio", f.admin, map[string]any{"organization_id": f.org, "action": action, "tokens": tokens, "reason": "manual", "receipt": "manual-" + action}); res.status != 409 {
			t.Fatalf("自动表接受了手工操作 %s %s", action, res.describe())
		}
	}
	if len(listField(view(), "history")) != 0 {
		t.Fatal("生效前产生了发放记录")
	}
	// tick 仅推进本组织隔离时钟，验证非连续周期切换时不提前激活。
	tick := func(at string) {
		t.Helper()
		f.setTime(at)
		if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
			t.Fatal(err)
		}
	}
	// 已有另一手动期次时，原日期重存不应抹掉第三个月自动排期。
	input["manual_start"], input["manual_end"], input["add_window"], input["replace_start"] = c, d, false, c
	h.ok("PUT", "/budget-cycles", f.admin, input)
	tick("2027-02-15T00:01:00Z")
	if p := f.period(f.worker.id, a); p["status"] != "active" {
		t.Fatalf("二月未按默认选项自动发放 %v", p)
	}
	tick("2027-02-24T00:00:00Z")
	if len(f.periods(f.admin)) != 1 {
		t.Fatal("空档期生成了额外额度")
	}
	tick("2027-03-01T00:01:00Z")
	for _, id := range []string{f.worker.id, f.silent.id} {
		if p := f.period(id, c); p["status"] != "active" || p["base_budget"] != float64(100) {
			t.Fatalf("三月应使用本期默认额度 %v", p)
		}
	}
	if err := h.db.CheckBudgetCycleReady(t.Context(), f.worker.id, f.now()); err != nil {
		t.Fatalf("跨越空档后未恢复本期授权 %v", err)
	}
	var attributed bool
	for _, p := range listField(view(), "pools") {
		for _, r := range listField(p, "sources") {
			if r["form"] == march && r["assigned"] == float64(200) && r["count"] == float64(2) && r["amount"] == float64(150) {
				attributed = true
			}
		}
	}
	if !attributed {
		t.Fatalf("未按团队和表单归集额度 %v", view()["pools"])
	}
}

// TestBudgetCycleStudioAutomatic 在私有组织验证自动表与旧审批入口互斥、同周期叠加、预算阻断与修复，
// 通过真实接口检查回执和池归属，测试结束后夹具回收业务时钟与私有库。
func TestBudgetCycleStudioAutomatic(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	const start = "2027-02-15T00:00:00Z"
	const end = "2027-03-10T00:00:00Z"
	h.ok("PUT", "/budget-cycles", f.admin, map[string]any{
		"organization_id": f.org, "enabled": true, "from_forms": true, "add_window": true, "manual_start": start, "manual_end": end,
		"schedule":       map[string]any{"day": 0, "hour": 0, "minute": 0, "timezone": "Asia/Shanghai"},
		"default_budget": 0, "user_ids": []string{}, "overrides": []any{}, "revision": 0,
	})
	approvalGrant(t, f, "Review grants", []string{f.finance.id}, []string{f.team}, []string{"quota.review"})
	// issue 给本次操作附带独立回执和组织，以指定会话写真实网关，失败立即报告响应。
	issue := func(session, action, receipt string, body map[string]any) string {
		t.Helper()
		body["action"], body["receipt"], body["organization_id"] = action, receipt, f.org
		return strField(h.ok("POST", "/cycle-studio", session, body).json(), "id")
	}
	flow := issue(f.admin, "template", "approval-flow", map[string]any{"kind": "flow", "name": "Grant approval", "spec": map[string]any{
		"steps": []any{map[string]any{"name": "Review", "mode": "single", "reviewers": []string{f.finance.id}}},
	}})
	b := manualDraftBody(f, end)
	b["approvals"] = map[string]any{"batch": map[string]any{"template": flow}}
	if r := h.do("POST", "/monthly-forms", f.admin, b); r.status != 400 {
		t.Fatalf("仍可建立发放审批 %s", r.describe())
	}
	delete(b, "approvals")
	h.ok("POST", "/team/update", f.admin, map[string]any{"team_id": f.team, "max_budget": 150})
	for _, title := range []string{"Standard", "Project"} {
		b["title"] = title
		form := h.ok("POST", "/monthly-forms", f.admin, b).json()["form"].(map[string]any)
		id := strField(form, "id")
		if form["automatic"] != true || len(listField(form, "clashes")) > 0 {
			t.Fatalf("关联同一期的表应允许叠加 %v", form)
		}
		h.ok("POST", "/monthly-forms/"+id+"/publish", f.admin, map[string]any{"revision": form["revision"]})
		if res := h.do("POST", "/cycle-studio", f.admin, map[string]any{"organization_id": f.org, "action": "submit", "kind": "batch", "form": id, "team": f.team, "receipt": "illegal-" + title, "reason": "attempt"}); res.status != 400 {
			t.Fatalf("意外允许批次送审 %s", res.describe())
		}
	}
	// tick 在同一业务时间重复调度验证幂等性，直接读后台明细以区分实际投影和预计值。
	tick := func(at string) map[string]any {
		t.Helper()
		f.setTime(at)
		for i := 0; i < 2; i++ {
			if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
				t.Fatal(err)
			}
		}
		return h.ok("GET", "/cycle-studio?organization_id="+f.org, f.admin, nil).json()
	}
	v := tick(start)
	if f.period(f.worker.id, start)["status"] != "blocked" || len(listField(v, "history")) != 2 {
		t.Fatal("两份合计超过团队预算时不得部分发放")
	}
	for _, r := range listField(v, "history") {
		if r["state"] != "failed" || r["detail"] != "budget_cycle_allocation" {
			t.Fatalf("阻断记录不可定位 %v", r)
		}
	}
	h.ok("POST", "/team/update", f.admin, map[string]any{"team_id": f.team, "max_budget": 400})
	v = tick("2027-02-15T00:00:06Z")
	if len(listField(v, "history")) != 2 || len(listField(v, "tickets")) != 0 || len(f.periods(f.admin)) != 1 {
		t.Fatalf("重试产生重复回执、虚假审批或多个周期 %v", v)
	}
	if p := f.period(f.worker.id, start); p["status"] != "active" || p["total_budget"] != float64(200) {
		t.Fatalf("未按两表合计发放 %v", p)
	}
	for _, r := range listField(v, "history") {
		if r["state"] != "applied" || r["amount"] != float64(100) || r["reason"] != "default" {
			t.Fatalf("重试后的明细不正确 %v", r)
		}
	}
	for _, pool := range listField(v, "pools") {
		if pool["team"] != f.team {
			continue
		}
		if pool["count"] != float64(1) || pool["derived"] != float64(300) || pool["assigned"] != float64(200) {
			t.Fatalf("同人多表汇总错误 %v", pool)
		}
		for _, src := range listField(pool, "sources") {
			if src["assigned"] != float64(100) || src["shared"] != true {
				t.Fatalf("重复归集个人额度 %v", src)
			}
		}
		return
	}
	t.Fatal("缺少对应团队额度池")
}

// TestBudgetCycleStudioAutomaticPublisher 用隔离组织和两名员工模拟发布者撤权、恢复及期末释放。
// 核实撤权不发、恢复只发一次、到期保留历史并释放团队可分配余额。harness 回收测试数据。
func TestBudgetCycleStudioAutomaticPublisher(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	const start = "2027-02-15T00:00:00Z"
	const end = "2027-02-18T00:00:00Z"
	h.ok("PUT", "/budget-cycles", f.admin, map[string]any{
		"organization_id": f.org, "enabled": true, "from_forms": true, "add_window": true, "manual_start": start, "manual_end": end,
		"schedule": map[string]any{"day": 0, "hour": 0, "minute": 0, "timezone": "Asia/Shanghai"}, "default_budget": 0, "user_ids": []string{}, "overrides": []any{}, "revision": 0,
	})
	h.ok("POST", "/team/update", f.admin, map[string]any{"team_id": f.team, "max_budget": 100})
	role := approvalGrant(t, f, "Publisher", []string{f.finance.id}, []string{f.team}, []string{"form.read", "form.publish", "cycle.confirm"})
	form := h.ok("POST", "/monthly-forms", f.admin, manualDraftBody(f, end)).json()["form"].(map[string]any)
	h.ok("POST", "/monthly-forms/"+strField(form, "id")+"/publish", f.finance.session, map[string]any{"revision": form["revision"]})
	// replace 仅更新本例发布角色成员，带上服务端最新版本防止误覆盖。
	replace := func(users []string) {
		t.Helper()
		role = h.ok("PUT", "/monthly-roles/"+strField(role, "id")+"/members", f.admin, map[string]any{"organization_id": f.org, "user_ids": users, "revision": role["revision"]}).json()["role"].(map[string]any)
	}
	// tick 只推进本例额度时钟，读取真实发放结果，错误立即使测试失败。
	tick := func(at string) []map[string]any {
		t.Helper()
		f.setTime(at)
		if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
			t.Fatal(err)
		}
		return listField(h.ok("GET", "/cycle-studio?organization_id="+f.org, f.admin, nil).json(), "history")
	}
	replace([]string{})
	if logs := tick(start); len(logs) != 1 || logs[0]["detail"] != "monthly_forbidden" || logs[0]["state"] != "failed" {
		t.Fatalf("发布人已失权，发放应暂停 %v", logs)
	}
	replace([]string{f.finance.id})
	if logs := tick("2027-02-15T00:00:06Z"); len(logs) != 1 || logs[0]["state"] != "applied" {
		t.Fatalf("恢复权限后回执未正确更新 %v", logs)
	}
	tick(end)
	var value float64
	if ok, err := h.db.Engine.SQL("SELECT coalesce(max_budget,-1) FROM users WHERE id=?", f.worker.id).Get(&value); err != nil || !ok || value != 0 {
		t.Fatalf("到期额度仍被预占 %v %v %v", ok, err, value)
	}
	if p := f.period(f.worker.id, start); p["base_budget"] != float64(100) {
		t.Fatalf("历史额度被修改 %v", p)
	}
}
