package regression

import (
	"fmt"
	"github.com/sunqirui1987/xhub/internal/iam"
	"testing"
)

// TestBudgetCycleStudioDispatch 用迁移前的两套已发布方案，用真实管理接口验证冲突、撤权、会签、部门提额、失败重试幂等及数据范围。测试域时钟和所有表由 harness 回收。
func TestBudgetCycleStudioDispatch(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	input := f.input()
	input["user_ids"] = []string{f.worker.id, f.silent.id, f.peer.id, f.finance.id}
	h.ok("PUT", "/budget-cycles", f.admin, input)
	n := 0
	// cmd 返回附带组织与不重用回执的调用体，供下一步模拟网络重试。
	cmd := func(action string, body map[string]any) map[string]any {
		n++
		body["organization_id"] = f.org
		body["action"] = action
		body["receipt"] = fmt.Sprintf("studio-%d", n)
		return body
	}
	// run 发送命令并要求真实事务成功，返回对象编号。
	run := func(session, action string, body map[string]any) string {
		t.Helper()
		return strField(h.ok("POST", "/cycle-studio", session, cmd(action, body)).json(), "id")
	}
	// get 按指定身份读取工作区集合，验证接口按成员隔离。
	get := func(session, key string) []map[string]any {
		t.Helper()
		return listField(h.ok("GET", "/cycle-studio?organization_id="+f.org, session, nil).json(), key)
	}
	// publish 为指定团队创建草稿并通过周期关联模板，返回已发布的编号。
	publish := func(team, name string, amount int) string {
		t.Helper()
		plan := run(f.admin, "template", map[string]any{"kind": "plan", "name": name, "spec": map[string]any{"default": "A", "options": []any{map[string]any{"id": "A", "label": "Alpha", "amount_usd": amount, "pool_usd": 1500}, map[string]any{"id": "B", "label": "Beta", "amount_usd": 500, "pool_usd": 1500}}}})
		b := monthlyFormBody(f.org, true)
		b["studio"] = true
		b["title"] = name
		b["team_ids"] = []string{team}
		if team == f.team {
			b["user_ids"] = []string{f.worker.id, f.silent.id}
		} else {
			b["user_ids"] = []string{f.peer.id, f.finance.id}
		}
		b["opens_at"] = "2026-01-01T00:00:00Z"
		b["closes_at"] = "2026-02-01T00:00:00Z"
		b["period_start"] = "2027-02-15T00:00:00Z"
		b["period_end"] = "2027-03-15T00:00:00Z"
		b["month"] = "2027-02"
		form := h.ok("POST", "/monthly-forms", f.admin, b).json()["form"].(map[string]any)
		id := strField(form, "id")
		run(f.admin, "bind", map[string]any{"form": id, "template": plan, "version": form["revision"]})
		h.ok("POST", "/monthly-forms/"+id+"/publish", f.admin, map[string]any{"revision": 2})
		// 在本例私有数据库复现升级前无发布主体的旧表。不能通过任何公开请求选择旧版，历史确认和改选审批仍应可用。
		if _, err := h.db.Engine.Exec("UPDATE monthly_forms SET auto_publisher='' WHERE id=?", id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	id := publish(f.team, "Design", 1000)
	publish(f.peerTeam, "Ops", 300)
	// grant 仅在设计团队授权，返回角色路径和新修订用于撤销。
	grant := func(person, name, action string) (string, any) {
		role := h.ok("POST", "/monthly-roles", f.admin, map[string]any{"organization_id": f.org, "name": name, "grants": []any{map[string]any{"action": action, "team_ids": []string{f.team}}}}).json()["role"].(map[string]any)
		path := "/monthly-roles/" + strField(role, "id") + "/members"
		role = h.ok("PUT", path, f.admin, map[string]any{"organization_id": f.org, "user_ids": []string{person}, "revision": role["revision"]}).json()["role"].(map[string]any)
		return path, role["revision"]
	}
	path, rev := grant(f.finance.id, "Confirm", "cycle.confirm")
	if rows := get(f.worker.session, "rows"); len(rows) != 1 || rows[0]["user"] != f.worker.id {
		t.Fatalf("普通员工可见范围错误 %v", rows)
	}
	// row 按成员获取指定状态，失败时输出本次预检结果定位异常。
	row := func(uid, state string) string {
		t.Helper()
		rows := get(f.admin, "rows")
		for _, r := range rows {
			if r["user"] == uid && r["state"] == state {
				return strField(r, "token")
			}
		}
		t.Fatalf("未找到 %s 的 %s 记录 %v", uid, state, rows)
		return ""
	}
	run(f.admin, "verify", map[string]any{"tokens": []string{row(f.worker.id, "warning"), row(f.silent.id, "warning"), row(f.peer.id, "warning"), row(f.finance.id, "warning")}, "reason": "defaults checked"})
	if res := h.do("POST", "/cycle-studio", f.finance.session, cmd("confirm", map[string]any{"tokens": []string{row(f.peer.id, "ready")}, "reason": "forbidden"})); res.status < 400 {
		t.Fatal("跨团队发放未阻断")
	}
	confirm := cmd("confirm", map[string]any{"tokens": []string{row(f.worker.id, "ready")}, "reason": "checked"})
	if h.do("POST", "/cycle-studio", f.finance.session, confirm).status != 409 {
		t.Fatal("未预检却可确认")
	}
	confirm["previous"] = run(f.finance.session, "preflight", map[string]any{"tokens": confirm["tokens"], "reason": "checked"})
	first := h.ok("POST", "/cycle-studio", f.finance.session, confirm).json()
	if h.ok("POST", "/cycle-studio", f.finance.session, confirm).json()["id"] != first["id"] {
		t.Fatal("重放批次不一致")
	}
	confirm["reason"] = "changed"
	if h.do("POST", "/cycle-studio", f.finance.session, confirm).status < 400 {
		t.Fatal("相同回执更换参数未被拒绝")
	}
	run(f.admin, "confirm", map[string]any{"tokens": []string{row(f.peer.id, "ready")}, "reason": "ops checked", "previous": run(f.admin, "preflight", map[string]any{"tokens": []string{row(f.peer.id, "ready")}, "reason": "ops checked"})})
	h.ok("PUT", path, f.admin, map[string]any{"organization_id": f.org, "user_ids": []string{}, "revision": rev})
	const start = "2027-02-15T00:00:00Z"
	f.setTime(start)
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	row(f.peer.id, "applied")
	if err := h.db.CheckBudgetCycleReady(t.Context(), f.silent.id, f.now()); err == nil {
		t.Fatal("未确认的成员仍可在数据面调用")
	}
	if f.period(f.silent.id, start)["status"] != "blocked" || f.period(f.worker.id, start)["status"] != "blocked" {
		t.Fatal("未确认或已撤权仍然生效")
	}
	run(f.admin, "retry", map[string]any{"tokens": []string{row(f.worker.id, "failed")}, "reason": "reviewed again"})
	run(f.admin, "confirm", map[string]any{"tokens": []string{row(f.silent.id, "waiting")}, "reason": "checked late", "previous": run(f.admin, "preflight", map[string]any{"tokens": []string{row(f.silent.id, "waiting")}, "reason": "checked late"})})
	row(f.worker.id, "applied")
	row(f.silent.id, "applied")
	key := h.keyWith(t, f.worker.session, map[string]any{"key_alias": "settled-only", "team_id": f.team})
	// 真实写入已结算费用并保留未结算的请求。审批前后均使用同一个数据库和预算预占路径。
	record := func(user, request string, amount float64) {
		t.Helper()
		h.recordSpendFor(iam.UsageRecord{RequestID: request, UserID: user, TeamID: f.team, OrganizationID: f.org, TS: f.now(), Cost: amount})
	}
	record(f.worker.id, "first-450", 450)
	record(f.silent.id, "over-510", 510)
	if _, err := h.db.ReserveBudget(t.Context(), "pending-60", "user", f.worker.id, 60, iam.BudgetReservationOptions{CallID: "pending-60", Snapshot: "synthetic", StartedAt: f.now()}); err != nil {
		t.Fatal(err)
	}
	grant(f.finance.id, "Reviewer one", "quota.review")
	grant(f.peer.id, "Reviewer two", "quota.review")
	flow := run(f.admin, "template", map[string]any{"kind": "flow", "name": "Dual", "spec": map[string]any{"steps": []any{map[string]any{"name": "Dual review", "mode": "all", "reviewers": []string{f.finance.id, f.peer.id}}}}})
	// 新接口拒绝废弃字段；模拟老模板保留字段时，审批节点仍正常执行，但曾被抄送者不能查看或表决。
	if r := h.do("POST", "/cycle-studio", f.admin, cmd("template", map[string]any{"kind": "flow", "name": "Bad", "spec": map[string]any{"steps": []any{map[string]any{"name": "A", "mode": "single", "reviewers": []string{f.finance.id}, "cc": []string{f.silent.id}}}}})); r.status != 400 {
		t.Fatalf("仍接受抄送字段 %s", r.describe())
	}
	if _, err := h.db.Engine.Exec("UPDATE cycle_templates SET spec=jsonb_set(jsonb_set(spec,'{steps,0,cc}',jsonb_build_array(?::text)),'{steps,0,notify}','\"submit\"') WHERE id=?", f.silent.id, flow); err != nil {
		t.Fatal(err)
	}
	// 旧模板的高门槛和仅报销条件不允许跳过新单的审批，降额也必须通过两位审批人。
	if _, err := h.db.Engine.Exec("UPDATE cycle_templates SET spec=jsonb_set(jsonb_set(spec,'{steps,0,threshold}','99999'),'{steps,0,reimbursement}','true') WHERE id=?", flow); err != nil {
		t.Fatal(err)
	}
	run(f.admin, "link", map[string]any{"kind": "change", "form": id, "template": flow})
	if h.do("POST", "/cycle-studio", f.silent.session, cmd("submit", map[string]any{"kind": "change", "form": id, "option": "B", "reason": "over"})).status < 400 {
		t.Fatal("已结算 510 美元仍能申请降到 500 美元")
	}
	ticket := run(f.worker.session, "submit", map[string]any{"kind": "change", "form": id, "option": "B", "reason": "change"})
	if list := get(f.silent.session, "tickets"); len(list) != 0 {
		t.Fatalf("抄送可见范围异常 %v", list)
	}
	if h.do("POST", "/cycle-studio", f.silent.session, cmd("approve", map[string]any{"id": ticket, "version": 1, "reason": "not allowed"})).status < 400 {
		t.Fatal("抄送人可投票")
	}
	if h.do("POST", "/cycle-studio", f.finance.session, cmd("approve", map[string]any{"id": ticket, "version": 1, "reason": "change amount", "amount": 55})).status < 400 {
		t.Fatal("会签中的方案改选不允许审批人自行改写金额")
	}
	// 管理员改派会签的两个席位，第二人跨组织必须整笔回滚，原审批人仍可按原版本完成会签。
	grant(f.silent.id, "Alternate", "quota.review")
	for _, to := range []string{f.outsider.id, f.worker.id, f.silent.id} {
		moves := []map[string]string{{"from": f.finance.id, "to": f.silent.id}, {"from": f.peer.id, "to": to}}
		if r := h.do("POST", "/cycle-studio", f.admin, cmd("reassign", map[string]any{"id": ticket, "version": 1, "reason": "不可部分改派", "replacements": moves})); r.status < 400 || r.status >= 500 {
			t.Fatalf("未拦截非法会签改派 %s", r.describe())
		}
	}
	// 两个席位一次改派，原审批人失去权限。改回后仍须两票通过，不把改派动作计为审批。
	sub := firstString(h.ok("POST", "/user/new", f.admin, map[string]any{"user_email": "substitute@monthly.example.invalid", "password": "monthly-forms-test-password", "user_role": "internal_user", "team_id": f.team}).json(), "user_id")
	grant(sub, "Alternate two", "quota.review")
	run(f.admin, "reassign", map[string]any{"id": ticket, "version": 1, "reason": "共同休假", "replacements": []map[string]string{{"from": f.finance.id, "to": f.silent.id}, {"from": f.peer.id, "to": sub}}})
	if h.do("POST", "/cycle-studio", f.finance.session, cmd("approve", map[string]any{"id": ticket, "version": 2, "reason": "stale"})).status < 400 {
		t.Fatal("原审批人仍能表决")
	}
	run(f.admin, "reassign", map[string]any{"id": ticket, "version": 2, "reason": "恢复原分工", "replacements": []map[string]string{{"to": f.finance.id, "from": f.silent.id}, {"to": f.peer.id, "from": sub}}})
	run(f.finance.session, "approve", map[string]any{"id": ticket, "version": 3, "reason": "reviewer one"})
	if get(f.worker.session, "tickets")[0]["state"] != "pending" {
		t.Fatal("会签提前通过")
	}
	run(f.peer.session, "approve", map[string]any{"id": ticket, "version": 4, "reason": "reviewer two"})
	if list := get(f.worker.session, "tickets"); list[0]["state"] != "applied" {
		t.Fatalf("会签没有生效 %v", list)
	}
	record(f.worker.id, "pending-60", 60)
	record(f.worker.id, "pending-60", 60)
	paid := f.period(f.worker.id, start)
	if paid["total_budget"] != float64(500) || paid["spend"] != float64(510) || paid["can_adjust"] == true {
		t.Fatalf("预占完成或重复结算后明细不符 %v", paid)
	}
	if r := h.do("POST", "/v1/chat/completions", key, chatRequest("monthly-forms-chat", "Check new admission.")); r.status != 403 {
		t.Fatalf("已超限时数据面未拒绝 %d %s", r.status, r.text())
	}
	if h.do("POST", "/cycle-studio", f.worker.session, cmd("submit", map[string]any{"kind": "change", "form": id, "option": "A", "reason": "twice"})).status < 400 {
		t.Fatal("当期第二次改选未被阻断")
	}
	// 同部门总可用 1500，同时批准两笔各 1000，只允许一笔成功；失败单保留，不能产生部分扣款。
	approvalGrant(t, f, "Apply", []string{f.worker.id, f.silent.id}, []string{f.team}, []string{"quota.request"})
	one := run(f.admin, "template", map[string]any{"kind": "flow", "name": "Increase", "spec": map[string]any{"steps": []any{map[string]any{"name": "Check", "mode": "single", "reviewers": []string{f.finance.id}}}}})
	run(f.admin, "link", map[string]any{"kind": "increase", "template": one})
	drafts := []map[string]any{}
	for _, account := range []string{f.worker.session, f.silent.session} {
		trial := h.ok("POST", "/cycle-studio", account, cmd("preview", map[string]any{"kind": "increase", "form": id, "amount": 1000})).json()
		if trial["id"] != one || len(listField(trial, "path")) != 1 {
			t.Fatalf("提交前预览未匹配 %v", trial)
		}
		req := run(account, "submit", map[string]any{"kind": "increase", "form": id, "amount": 1000, "reason": "capacity"})
		drafts = append(drafts, cmd("approve", map[string]any{"id": req, "version": 1, "reason": "allow"}))
	}
	// 换版后旧单使用提交时版本，新版本仅作用于新单据。
	revision := run(f.admin, "template", map[string]any{"kind": "flow", "name": "Increase", "version": 1, "spec": map[string]any{"steps": []any{map[string]any{"name": "New", "mode": "single", "reviewers": []string{f.peer.id}}}}})
	if res := h.do("POST", "/cycle-studio", f.admin, cmd("link", map[string]any{"kind": "increase", "template": one, "previous": revision})); res.status != 409 {
		t.Fatalf("旧版本覆盖了新流程 %s", res.describe())
	}
	run(f.admin, "link", map[string]any{"kind": "increase", "template": flow, "previous": revision})
	done := make(chan reply, 2)
	for _, draft := range drafts {
		go func() { done <- h.do("POST", "/cycle-studio", f.finance.session, draft) }()
	}
	for range drafts {
		if r := <-done; r.status != 200 {
			t.Fatalf("核实并发申请时响应异常 %s", r.describe())
		}
	}
	state := map[string]int{}
	for _, r := range get(f.admin, "tickets") {
		if r["kind"] == "increase" {
			state[strField(r, "state")]++
		}
	}
	if state["applied"] != 1 || state["failed"] != 1 {
		t.Fatalf("并发额度超发或错误回滚 %v", state)
	}
	balances := map[string]any{}
	for _, pool := range get(f.admin, "pools") {
		balances[strField(pool, "team")] = pool["available"]
	}
	if len(balances) != 2 || balances[f.team] != float64(500) || balances[f.peerTeam] != float64(1200) {
		t.Fatalf("竞争后研发应余500，运营仍为1200 %v", balances)
	}
	// 失败的个人提额不能由申请人自行重试。给同团队负责人一次临时增额权限，分别验证撤回、拒绝和通过，
	// 在本期补齐差额后重新执行原单；重复命令只能得到同一回执，另一团队和下期均不得继承该增额。
	var failedID string
	var failedRevision any
	for _, ticket := range get(f.admin, "tickets") {
		if ticket["kind"] == "increase" && ticket["state"] == "failed" {
			failedID, failedRevision = strField(ticket, "id"), ticket["revision"]
		}
	}
	if failedID == "" {
		t.Fatal("缺少因部门余额不足而挂起的个人提额单")
	}
	if reply := h.do("POST", "/cycle-studio", f.worker.session, cmd("resume", map[string]any{"id": failedID, "version": failedRevision, "reason": "unauthorized"})); reply.status != 403 {
		t.Fatalf("未授权员工不得重试失败单 %s", reply.describe())
	}
	grant(f.worker.id, "Department requests", "pool.request")
	// 单独授予申请权限只应增加团队选择项；历史、用量、上限明细仍需查看权限。下文验证实际提额不受影响。
	requestView := h.ok("GET", "/cycle-studio?organization_id="+f.org, f.worker.session, nil).json()
	targets := listField(requestView, "pool_requests")
	if len(targets) != 1 || len(targets[0]) != 3 || targets[0]["team"] != f.team || targets[0]["request_block"] != "" || len(listField(requestView, "pools")) != 0 || requestView["pool_options"] != nil {
		t.Fatalf("只有团队提额权限的员工不应收到额度明细，提额范围为 %#v", targets)
	}
	if r := h.do("POST", "/cycle-studio", f.worker.session, cmd("pool_history", map[string]any{"team": f.team, "version": 30})); r.status != 403 {
		t.Fatalf("仅有申请权时应拒绝查看团队额度趋势 %s", r.describe())
	}
	deptFlow := run(f.admin, "template", map[string]any{"kind": "flow", "name": "Department funding", "spec": map[string]any{"steps": []any{map[string]any{"name": "Review increase", "mode": "single", "reviewers": []string{f.finance.id}}}}})
	run(f.admin, "link", map[string]any{"kind": "department", "template": deptFlow})
	if reply := h.do("POST", "/cycle-studio", f.worker.session, cmd("submit", map[string]any{"team": f.peerTeam, "kind": "department", "amount": 500, "reason": "other team"})); reply.status != 403 {
		t.Fatalf("部门提额跨团队越权未拒绝 %s", reply.describe())
	}
	for _, decision := range []string{"withdraw", "reject", "approve"} {
		req := run(f.worker.session, "submit", map[string]any{"team": f.team, "kind": "department", "amount": 500, "reason": "Unblock a budget request"})
		actor := f.finance.session
		if decision == "withdraw" {
			actor = f.worker.session
		}
		input := cmd(decision, map[string]any{"id": req, "version": 1, "reason": "Team budget review"})
		first := h.ok("POST", "/cycle-studio", actor, input).json()
		if replay := h.ok("POST", "/cycle-studio", actor, input).json(); replay["id"] != first["id"] {
			t.Fatalf("部门提额 %s 重试未返回原回执", decision)
		}
		for _, pool := range get(f.admin, "pools") {
			if pool["team"] != f.team {
				continue
			}
			want := float64(0)
			if decision == "approve" {
				want = 500
			}
			if pool["extra"] != want || pool["available"] != 500+want {
				t.Fatalf("部门提额 %s 影响预算不正确 %v", decision, pool)
			}
		}
	}
	resume := cmd("resume", map[string]any{"id": failedID, "version": failedRevision, "reason": "Capacity restored"})
	h.ok("POST", "/cycle-studio", f.admin, resume)
	h.ok("POST", "/cycle-studio", f.admin, resume)
	remaining := map[string]any{}
	for _, pool := range get(f.admin, "pools") {
		remaining[strField(pool, "team")] = pool["available"]
	}
	if len(remaining) != 2 || remaining[f.team] != float64(0) || remaining[f.peerTeam] != float64(1200) {
		t.Fatalf("恢复原申请时重复扣减、漏扣或影响其他团队 %v", remaining)
	}
	var recovered string
	for _, ticket := range get(f.admin, "tickets") {
		if ticket["id"] == failedID {
			recovered = strField(ticket, "state")
		}
	}
	if recovered != "applied" {
		t.Fatalf("增加部门额度后原单未恢复，实际状态 %q", recovered)
	}
	trend := h.ok("POST", "/cycle-studio", f.admin, cmd("pool_history", map[string]any{"team": f.team, "version": 30})).json()
	if len(listField(trend, "trend")) < 2 {
		t.Fatal("缺少从部门增额到补发的变化记录")
	}
	f.setTime("2027-03-15T00:01:00Z")
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	if got := get(f.admin, "pools"); len(got) != 0 {
		t.Fatal("新周期继承旧部门额度")
	}
	if p := f.period(f.worker.id, "2027-03-15T00:00:00Z"); p["total_budget"] != float64(100) {
		t.Fatalf("上期审批覆盖新周期基础额 %v", p)
	}
}
