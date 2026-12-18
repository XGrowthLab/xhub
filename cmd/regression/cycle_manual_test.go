package regression

import "testing"

// TestBudgetCycleStudioManualForms 通过真实 HTTP 和隔离数据库验证人员模板授权与幂等、建表事务、发布锁、到期暂停和非整月关账。harness 自动清理。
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
	if periods := f.periods(f.admin); len(periods) != 1 || periods[0]["user_id"] != f.worker.id || periods[0]["reason"] != "cycle_waiting" {
		t.Fatalf("不应沿用固定名单或跳过待确认 %#v", periods)
	}
}

// TestBudgetCycleStudioMultiplePeriods 在隔离库通过接口倒序发布两个手工期次，验证组合模板、未填默认、整表确认、间隔关账和按表归因。harness 自动回收组织与数据。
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
	if res := h.do("PUT", "/budget-cycles", f.admin, input); res.status < 400 || res.status >= 500 {
		t.Fatalf("交叉期次未被拒绝 %s", res.describe())
	}
	body["period_start"], body["period_end"], body["month"], body["user_ids"] = a, b, "2027-02", []string{f.worker.id}
	publish()
	// view 查询完整后台工作区验证排序、状态和权限，任何接口失败立即终止。
	view := func() map[string]any {
		t.Helper()
		return h.ok("GET", "/cycle-studio?organization_id="+f.org, f.admin, nil).json()
	}
	v := view()
	if w := listField(v, "windows"); len(w) != 2 || !sameCycleInstant(strField(w[0], "start"), a) || !sameCycleInstant(strField(w[1], "start"), c) {
		t.Fatalf("手动期次排序错误 %v", w)
	}
	var tokens []string
	for _, r := range listField(v, "rows") {
		if r["form"] == march {
			if r["auto_default"] != true || r["whole"] != true || r["state"] != "ready" {
				t.Fatalf("未填默认不应需要补录 %#v", r)
			}
			tokens = append(tokens, strField(r, "token"))
		}
	}
	if len(tokens) != 2 {
		t.Fatalf("参与成员数量 %d", len(tokens))
	}
	// confirm 先预检再提交同一范围，验证失败不留半次发放，成功重放同一回执只写一次。
	confirm := func(key string, selected []string, partial bool) {
		t.Helper()
		args := map[string]any{"organization_id": f.org, "action": "preflight", "tokens": selected, "reason": "checked", "receipt": key + "-preview"}
		h.ok("POST", "/cycle-studio", f.admin, args)
		args["action"], args["previous"], args["receipt"] = "confirm", args["receipt"], key+"-confirm"
		if partial {
			if r := h.do("POST", "/cycle-studio", f.admin, args); r.status != 409 {
				t.Fatalf("未拦截拆单 %s", r.describe())
			}
			return
		}
		first := h.ok("POST", "/cycle-studio", f.admin, args).json()
		if first["id"] != h.ok("POST", "/cycle-studio", f.admin, args).json()["id"] {
			t.Fatal("重复提交生成多条发放")
		}
	}
	confirm("partial", tokens[:1], true)
	confirm("complete", tokens, false)
	// tick 仅推进本组织隔离时钟，验证非连续周期切换时不提前激活。
	tick := func(at string) {
		t.Helper()
		f.setTime(at)
		if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
			t.Fatal(err)
		}
	}
	// 已有另一手动期次时，原日期重存不应抹掉第三个月已核验的回执。
	input["manual_start"], input["manual_end"], input["add_window"], input["replace_start"] = c, d, false, c
	h.ok("PUT", "/budget-cycles", f.admin, input)
	tick("2027-02-15T00:01:00Z")
	if p := f.period(f.worker.id, a); p["reason"] != "cycle_waiting" {
		t.Fatalf("二月未确认却发放 %v", p)
	}
	tick("2027-02-24T00:00:00Z")
	if len(f.periods(f.admin)) != 1 {
		t.Fatal("空档期生成了额外额度")
	}
	tick("2027-03-01T00:01:00Z")
	for _, id := range []string{f.worker.id, f.silent.id} {
		if p := f.period(id, c); p["status"] != "active" || p["base_budget"] != float64(100) {
			t.Fatalf("三月应使用之前整表确认的额度 %v", p)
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

// TestBudgetCycleStudioApprovalBeforeIssue 在私有组织发布带批次审批的手动周期表，核实整表审批不能替代管理员确认，
// 审批中禁止确认，确认后只排期，到期执行一次并能从原审批单追溯。数据、时钟与会话随测试夹具释放。
func TestBudgetCycleStudioApprovalBeforeIssue(t *testing.T) {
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
	form := h.ok("POST", "/monthly-forms", f.admin, b).json()["form"].(map[string]any)
	id := strField(form, "id")
	h.ok("POST", "/monthly-forms/"+id+"/publish", f.admin, map[string]any{"revision": form["revision"]})
	// read 只读回管理员的单条发放记录或审批单。夹具只有一个员工，意外出现其他行应失败。
	read := func(key string) map[string]any {
		t.Helper()
		rows := listField(h.ok("GET", "/cycle-studio?organization_id="+f.org, f.admin, nil).json(), key)
		if len(rows) != 1 {
			t.Fatalf("预期仅一条 %s 记录，实际 %d", key, len(rows))
		}
		return rows[0]
	}
	row := read("rows")
	if row["state"] == "warning" {
		issue(f.admin, "verify", "verify-grant", map[string]any{"tokens": []string{strField(row, "token")}, "reason": "Review defaults"})
		row = read("rows")
	}
	if row["batch_review"] != "required" || row["amount"] != float64(100) {
		t.Fatalf("默认项发放未按流程送审 %v", row)
	}
	tokens := []string{strField(row, "token")}
	first := issue(f.admin, "preflight", "check-for-review", map[string]any{"tokens": tokens, "reason": "Check batch"})
	ticket := issue(f.admin, "submit", "submit-review", map[string]any{"tokens": tokens, "kind": "batch", "form": id, "team": f.team, "reason": "Check batch"})
	if r := h.do("POST", "/cycle-studio", f.admin, map[string]any{"organization_id": f.org, "action": "confirm", "receipt": "skip-review", "tokens": tokens, "previous": first, "reason": "Check batch"}); r.status != 409 {
		t.Fatalf("审批中应拒绝直接确认 %s", r.describe())
	}
	issue(f.finance.session, "approve", "approve-batch", map[string]any{"id": ticket, "version": 1, "reason": "Approved"})
	row = read("rows")
	if row["batch_review"] != "approved" || row["state"] != "ready" || len(f.periods(f.admin)) != 0 {
		t.Fatalf("审批通过后应继续等待确认 %v", row)
	}
	tokens = []string{strField(row, "token")}
	check := issue(f.admin, "preflight", "check-for-issue", map[string]any{"tokens": tokens, "reason": "Issue after approval"})
	issue(f.admin, "confirm", "schedule-grant", map[string]any{"tokens": tokens, "previous": check, "reason": "Issue after approval"})
	if row = read("rows"); row["state"] != "scheduled" || len(f.periods(f.admin)) != 0 {
		t.Fatalf("周期开始前提前发放 %v", row)
	}
	f.setTime(start)
	for i := 0; i < 2; i++ {
		if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
			t.Fatal(err)
		}
	}
	outcome, ok := read("tickets")["execution"].(map[string]any)
	if !ok || outcome["applied"] != float64(1) || outcome["failed"] != float64(0) || len(f.periods(f.admin)) != 1 {
		t.Fatalf("审批单未正确关联唯一生效的发放记录 %v", outcome)
	}
	if got := f.period(f.worker.id, start); got["total_budget"] != float64(100) {
		t.Fatalf("重复执行时额度发生变化 %v", got)
	}
}
