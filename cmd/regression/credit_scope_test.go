package regression

import (
	"testing"

	"github.com/sunqirui1987/xhub/internal/iam"
)

// scopedPlan 发布指定名单的跨月专项。参数为私有夹具、名称、目标成员、到期时点及两个独立开关。
// 走实际建表与发布路由，返回表单编号；默认选项每人发五百并给所在团队一千可分配。测试结束由夹具回收。
func (c *creditFixture) scopedPlan(title string, members []string, end string, change, zero bool) string {
	c.h.t.Helper()
	b := monthlyFormBody(c.org, false)
	b["title"], b["team_ids"], b["user_ids"] = title, []string{c.team, c.peerTeam}, members
	b["studio"], b["custom_window"], b["quota_month"] = true, true, "2027-01"
	b["opens_at"], b["closes_at"] = "2026-01-01T00:00:00Z", "2027-01-21T02:00:00Z"
	b["period_start"], b["period_end"] = "2027-01-21T04:00:00Z", end
	if change {
		b["allow_change"] = true
	}
	if zero {
		b["allow_zero_increase"] = true
	}
	b["options"] = []any{
		map[string]any{"id": "A", "label": "Standard", "amount_usd": 500, "pool_usd": 1500},
		map[string]any{"id": "B", "label": "Mini", "amount_usd": 200, "pool_usd": 1200},
		map[string]any{"id": "C", "label": "Expenses", "amount_usd": 0, "pool_usd": 1000, "reimbursement_text": "Receipt only"},
	}
	b["default_option_id"] = "A"
	id, f := monthlyCreatePublished(c.h.t, c.monthlyFixture, b)
	if f["plan_scoped"] != true || f["custom_window"] != true || (f["allow_change"] == true) != change || (f["allow_zero_increase"] == true) != zero || !sameCycleInstant(strField(f, "period_end"), end) {
		c.h.t.Fatalf("发布没有保留两项独立开关或所选日期 %v", f)
	}
	return id
}

// planRow 按当前身份的真实团队视图查找一笔有效方案，核对用量、余额和待办暂占。
// 传入用户会话、团队和表单，返回已裁剪的 API 行，找不到即报告该来源。仅读取，无需清理。
func (c *creditFixture) planRow(session, team, form string) map[string]any {
	c.h.t.Helper()
	for _, p := range listField(c.get(session), "pools") {
		if p["team"] != team {
			continue
		}
		for _, row := range listField(p, "plans") {
			if row["form"] == form {
				return row
			}
		}
	}
	c.h.t.Fatalf("缺少团队 %s 的有效方案 %s", team, form)
	return nil
}

// TestMonthlyCreditsPlanBoundaries 用两个团队三名成员和同名重复发布的方案，验证空档、默认项、团队隔离、
// 部分批准、拒绝释放、跨月发放和先到期先扣。真实路由、扣费账本与全部登录账号仅存在于一次性 schema。
func TestMonthlyCreditsPlanBoundaries(t *testing.T) {
	c := newCreditFixture(t)
	approvalGrant(t, c.cycleFixture, "Request", []string{c.worker.id, c.silent.id, c.peer.id, c.finance.id}, nil, []string{"quota.request"})
	approvalGrant(t, c.cycleFixture, "Review", []string{c.finance.id}, []string{c.team}, []string{"quota.review"})
	c.flow("increase", map[string]any{"name": "Approve", "mode": "single", "reviewers": []string{c.finance.id}})
	people := []string{c.worker.id, c.silent.id, c.peer.id}
	id := c.scopedPlan("Tools", people, "2027-02-06T04:00:00Z", false, false)
	early := c.scopedPlan("Tools", []string{c.worker.id}, "2027-01-23T04:00:00Z", true, false)
	c.advance("2027-01-21T03:59:59Z")
	c.checkPool(c.team, 0, 0, 0)
	if c.wallet(c.worker.session)["available"] != float64(0) {
		t.Fatal("空档期间不能自动发放过渡额度")
	}
	c.advance("2027-01-21T04:00:00Z")
	c.advance("2027-01-21T04:00:01Z")
	c.checkPool(c.team, 3000, 1500, 0)
	c.checkPool(c.peerTeam, 1000, 500, 0)
	if p := c.planRow(c.admin, c.team, id); p["available"] != float64(2000) || p["assigned"] != float64(1000) || p["incoming"] != float64(3000) {
		t.Fatalf("同一方案两人拆分错误 %v", p)
	}
	for _, r := range listField(c.wallet(c.worker.session), "mine") {
		if r["form"] == nil || r["can_increase"] != true || r["plan_available"] == nil {
			t.Fatalf("本人无法在已生效的默认项申请 %v", r)
		}
	}
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.finance.session, c.body("submit", map[string]any{"kind": "increase", "form": id, "amount": 1})), 403, "monthly_forbidden")
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.peer.session, c.body("preview", map[string]any{"kind": "increase", "form": id, "team": c.team, "amount": 1})), 403, "monthly_forbidden")
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.silent.session, c.body("submit", map[string]any{"kind": "increase", "form": early, "amount": 1})), 403, "monthly_forbidden")
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.worker.session, c.body("submit", map[string]any{"kind": "increase", "form": early, "amount": 1001})), 400, "credit_insufficient")
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.worker.session, c.body("submit", map[string]any{"kind": "change", "form": id, "option": "B"})), 409, "monthly_closed")
	req := c.run(c.worker.session, "submit", map[string]any{"kind": "increase", "form": id, "amount": 300})
	if p := c.planRow(c.admin, c.team, id); p["available"] != float64(1700) || p["held"] != float64(300) || p["unused"] != float64(1000) {
		t.Fatalf("暂占重复扣款或误算收回额 %v", p)
	}
	if p := c.ticket(c.finance.session, req); p["payload"].(map[string]any)["old"] != float64(500) || !sameCycleInstant(strField(p, "end"), "2027-02-06T04:00:00Z") {
		t.Fatalf("审批原值混入其他方案或月底提前失效 %v", p)
	}
	vote := c.body("approve", map[string]any{"id": req, "version": 1, "amount": 200})
	c.h.ok("POST", "/cycle-studio", c.finance.session, vote)
	c.h.ok("POST", "/cycle-studio", c.finance.session, vote)
	if p := c.planRow(c.admin, c.team, id); p["available"] != float64(1800) || p["assigned"] != float64(1200) || p["held"] != float64(0) {
		t.Fatalf("部分批准重复到账或未释放差额 %v", p)
	}
	c.checkPool(c.peerTeam, 1000, 500, 0)
	req = c.run(c.silent.session, "submit", map[string]any{"kind": "increase", "form": id, "amount": 1800})
	c.run(c.finance.session, "reject", map[string]any{"id": req, "version": 1})
	c.checkPool(c.team, 2800, 1700, 0)
	c.h.recordSpendFor(iam.UsageRecord{RequestID: "early-first", UserID: c.worker.id, TeamID: c.team, OrganizationID: c.org, TS: c.now(), Cost: 620})
	if p := c.planRow(c.admin, c.team, early); p["unused"] != float64(0) || p["used"] != float64(500) {
		t.Fatalf("未按最近到期优先扣费 %v", p)
	}
	if p := c.planRow(c.admin, c.team, id); p["unused"] != float64(1080) || p["used"] != float64(120) {
		t.Fatalf("剩余消费未落到第二份方案 %v", p)
	}
	open := c.run(c.worker.session, "submit", map[string]any{"kind": "increase", "form": early, "amount": 100})
	c.advance("2027-01-23T04:00:00Z")
	if c.ticket(c.worker.session, open)["state"] != "expired" {
		t.Fatal("方案到期后审批仍未失效")
	}
	c.checkPool(c.team, 1800, 1200, 120)
	c.advance("2027-02-01T04:00:00Z")
	if w := c.wallet(c.worker.session); w["available"] != float64(580) {
		t.Fatalf("跨月误清空个人额度 %v", w)
	}
	c.advance("2027-02-06T04:00:00Z")
	c.checkPool(c.team, 0, 0, 0)
	c.checkPool(c.peerTeam, 0, 0, 0)
}

// TestMonthlyCreditsZeroAndLead 在未分配通用审批角色的情况下任命本团队管理员。用两个纯报销选项区分开关，
// 验证改选审批关联、截止前重选、部分批准、原选项不变、提额权限收回及跨团队拒绝。夹具清除账号、表单和审批。
func TestMonthlyCreditsZeroAndLead(t *testing.T) {
	c := newCreditFixture(t)
	approvalGrant(t, c.cycleFixture, "Requests", []string{c.worker.id}, []string{c.team}, []string{"quota.request"})
	c.h.ok("POST", "/team/member_update", c.admin, map[string]any{"team_id": c.team, "user_id": c.silent.id, "role": "admin"})
	c.flow("increase", map[string]any{"name": "Lead", "mode": "any", "lead": true})
	c.flow("department", map[string]any{"name": "Final", "mode": "single", "reviewers": []string{c.finance.id}})
	approvalGrant(t, c.cycleFixture, "Final", []string{c.finance.id}, []string{c.team}, []string{"quota.review"})
	closed := c.scopedPlan("Closed", []string{c.worker.id}, "2027-01-30T00:00:00Z", true, false)
	open := c.scopedPlan("Open", []string{c.worker.id}, "2027-01-30T00:00:00Z", false, true)
	flow := c.run(c.admin, "template", map[string]any{"kind": "flow", "name": "Review changes", "spec": map[string]any{"steps": []any{map[string]any{"name": "Review", "mode": "single", "reviewers": []string{c.finance.id}}}}})
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.admin, c.body("link", map[string]any{"kind": "change", "form": open, "template": flow})), 400, "monthly_invalid")
	c.run(c.admin, "link", map[string]any{"kind": "change", "form": closed, "template": flow})
	for _, form := range []string{closed, open} {
		path := "/monthly-forms/" + form + "/response"
		c.h.ok("PUT", path, c.worker.session, map[string]any{"option_id": "B", "revision": 0})
		c.h.ok("PUT", path, c.worker.session, map[string]any{"option_id": "C", "revision": 1})
	}
	c.advance("2027-01-21T04:00:00Z")
	if w := c.wallet(c.worker.session); w["available"] != float64(0) || w["requestable"] != nil || len(listField(w, "mine")) != 2 {
		t.Fatalf("零选项漏记或自动加钱 %v", w)
	}
	for _, r := range listField(c.wallet(c.worker.session), "mine") {
		if (r["can_increase"] == true) != (r["form"] == open) {
			t.Fatalf("零额度提额开关未按表单生效 %v", r)
		}
	}
	for _, action := range []string{"preview", "submit"} {
		monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.worker.session, c.body(action, map[string]any{"kind": "increase", "amount": 1})), 403, "monthly_forbidden")
		monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.worker.session, c.body(action, map[string]any{"kind": "increase", "form": closed, "amount": 1})), 403, "monthly_forbidden")
	}
	view := c.get(c.silent.session)
	if p := listField(view, "pools"); len(p) != 1 || p[0]["team"] != c.team || len(listField(p[0], "plans")) != 2 || c.wallet(c.silent.session)["records"] != nil {
		t.Fatal("团队负责人范围错误或获得成员消费明细")
	}
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.silent.session, c.body("submit", map[string]any{"kind": "department", "team": c.peerTeam, "form": open, "amount": 1})), 403, "monthly_forbidden")
	req := c.run(c.silent.session, "submit", map[string]any{"kind": "department", "team": c.team, "form": open, "amount": 50})
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.silent.session, c.body("approve", map[string]any{"id": req, "version": 1})), 403, "monthly_forbidden")
	c.run(c.finance.session, "approve", map[string]any{"id": req, "version": 1})
	if p := c.planRow(c.silent.session, c.team, open); p["available"] != float64(1050) {
		t.Fatalf("团队提额应仅落入指定方案 %v", p)
	}
	req = c.run(c.worker.session, "submit", map[string]any{"kind": "increase", "form": open, "amount": 300})
	if c.ticket(c.silent.session, req)["can_vote"] != true {
		t.Fatal("负责人无权审批本团队个人提额")
	}
	c.run(c.silent.session, "approve", map[string]any{"id": req, "version": 1, "amount": 200})
	if w := c.wallet(c.worker.session); w["available"] != float64(200) || len(listField(w, "mine")) != 3 {
		t.Fatalf("零网关员工部分批准未到账 %v", w)
	}
	if r := monthlyFindEntry(t, monthlyEntries(t, c.monthlyFixture, open, c.admin), c.worker.id); r["option_id"] != "C" {
		t.Fatal("批准提额不应改变报销选项")
	}
	c.checkPool(c.team, 1850, 200, 0)
	req = c.run(c.worker.session, "submit", map[string]any{"kind": "increase", "form": open, "amount": 20})
	c.h.ok("POST", "/team/member_update", c.admin, map[string]any{"team_id": c.team, "user_id": c.silent.id, "role": "member"})
	if len(listField(c.get(c.silent.session), "pools")) != 0 {
		t.Fatal("卸任后仍可查看原团队的余额")
	}
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.silent.session, c.body("approve", map[string]any{"id": req, "version": 1})), 403, "monthly_forbidden")
	c.run(c.worker.session, "withdraw", map[string]any{"id": req, "version": 1})
	c.checkPool(c.team, 1850, 200, 0)
}

// TestMonthlyCreditsLeadChange 通过真实路由验证月度团队负责人无需额外角色即可审批方案改选。
// 用启用改选的定向方案验证分派、跨团队隔离、撤权及重新任命后的到账，夹具回收团队、申请和额度。
func TestMonthlyCreditsLeadChange(t *testing.T) {
	c := newCreditFixture(t)
	approvalGrant(t, c.cycleFixture, "Requests", []string{c.worker.id}, []string{c.team}, []string{"quota.request"})
	leader := map[string]any{"team_id": c.team, "user_id": c.silent.id, "role": "admin"}
	c.h.ok("POST", "/team/member_update", c.admin, leader)
	c.flow("change", map[string]any{"name": "Lead", "mode": "any", "lead": true})
	form := c.scopedPlan("Choice", []string{c.worker.id}, "2027-01-30T00:00:00Z", true, false)
	c.advance("2027-01-21T04:00:00Z")
	req := c.run(c.worker.session, "submit", map[string]any{"kind": "change", "form": form, "option": "B"})
	if c.ticket(c.silent.session, req)["can_vote"] != true {
		t.Fatal("未配额外角色的团队负责人应能审批分派给自己的本团队改选")
	}
	// 提交后再任命同团队的另一名负责人，验证团队身份只带来审批资格，不会接管原单。
	const email = "later-lead@monthly.example.invalid"
	const password = "monthly-review-test-only"
	person := c.h.ok("POST", "/user/new", c.admin, map[string]any{
		"user_email": email, "user_alias": "Later lead", "password": password, "user_role": "internal_user", "team_id": c.team,
	}).json()
	c.h.ok("POST", "/team/member_update", c.admin, map[string]any{"team_id": c.team, "user_id": firstString(person, "user_id"), "role": "admin"})
	c.h.ok("POST", "/team/member_update", c.admin, map[string]any{"team_id": c.peerTeam, "user_id": c.peer.id, "role": "admin"})
	for _, session := range []string{c.h.login(email, password), c.peer.session} {
		for _, ticket := range listField(c.get(session), "tickets") {
			if ticket["id"] == req {
				t.Fatal("未获分派的管理员不应看到他人的改选待办")
			}
		}
		monthlyAssertError(t, c.h.do("POST", "/cycle-studio", session, c.body("approve", map[string]any{"id": req, "version": 1})), 403, "monthly_forbidden")
	}
	leader["role"] = "member"
	c.h.ok("POST", "/team/member_update", c.admin, leader)
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.silent.session, c.body("approve", map[string]any{"id": req, "version": 1})), 403, "monthly_forbidden")
	if c.ticket(c.worker.session, req)["state"] != "pending" || c.wallet(c.worker.session)["available"] != float64(500) {
		t.Fatal("原负责人越权审批不能改变申请或余额")
	}
	leader["role"] = "admin"
	c.h.ok("POST", "/team/member_update", c.admin, leader)
	c.run(c.silent.session, "approve", map[string]any{"id": req, "version": 1})
	if c.ticket(c.worker.session, req)["state"] != "applied" || c.wallet(c.worker.session)["available"] != float64(200) {
		t.Fatal("重新任命后，本团队改选应按 B 选项生效")
	}
	c.checkPool(c.team, 1000, 200, 0)
}
