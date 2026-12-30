package regression

import (
	"fmt"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/iam"
)

// creditFixture 仅在单例私有数据库中演练自然月，复用登录会话、领域时钟和清理器。
type creditFixture struct {
	*cycleFixture
	seq atomic.Int64
}

// newCreditFixture 创建隔离租户并用真实管理路由启用自然月。任何中途失败亦由 harness 删除全部测试对象。
func newCreditFixture(t *testing.T) *creditFixture {
	t.Helper()
	c := &creditFixture{cycleFixture: newCycleFixture(t)}
	c.run(c.admin, "enable_monthly", nil)
	return c
}

// body 给管理请求加组织和唯一回执。只修改测试创建的输入，返回值还可直接用于验证网络重放。
func (c *creditFixture) body(action string, data map[string]any) map[string]any {
	if data == nil {
		data = map[string]any{}
	}
	data["organization_id"], data["receipt"], data["action"] = c.org, fmt.Sprintf("credit-%d", c.seq.Add(1)), action
	if data["reason"] == nil {
		data["reason"] = "Monthly allocation check"
	}
	return data
}

// run 经已登录用户发送本例命令并返回回执标识。遇到失败报告路由与业务结果，数据库由用例清理。
func (c *creditFixture) run(session, action string, data map[string]any) string {
	c.h.t.Helper()
	return strField(c.h.ok("POST", "/cycle-studio", session, c.body(action, data)).json(), "id")
}

// get 按真实授权取回本组织工作台以验证可见性和金额。不会通过直接读取数据库代替接口断言。
func (c *creditFixture) get(session string) map[string]any {
	c.h.t.Helper()
	return c.h.ok("GET", "/cycle-studio?organization_id="+c.org, session, nil).json()
}

// wallet 按传入会话读取个人余额或组织统计，缺失即失败。供隔离回归调用，纯读取。
func (c *creditFixture) wallet(session string) map[string]any {
	c.h.t.Helper()
	return c.get(session)["wallet"].(map[string]any)
}

// checkPool 校验指定团队的当前可分配、已发和消费。没有记录也须返回零余额；不增加额外测试数据。
func (c *creditFixture) checkPool(team string, available, assigned, spent float64) {
	c.h.t.Helper()
	for _, p := range listField(c.get(c.admin), "pools") {
		if p["team"] == team {
			if p["available"] != available || p["assigned"] != assigned || p["used"] != spent || p["mode"] != "monthly" {
				c.h.t.Fatalf("团队应可分配 %v、已分配 %v、实用 %v，实际 %v", available, assigned, spent, p)
			}
			return
		}
	}
	c.h.t.Fatal("已开户的团队没有可访问的额度池")
}

// flow 创建并关联一个或多个审批节点，作用范围限本例组织。模板随测试 schema 清理。
func (c *creditFixture) flow(kind string, steps ...map[string]any) {
	c.h.t.Helper()
	id := c.run(c.admin, "template", map[string]any{"name": "Flow " + kind, "kind": "flow", "spec": map[string]any{"steps": steps}})
	c.run(c.admin, "link", map[string]any{"kind": kind, "template": id})
}

// grant 用平台管理员给团队或成员直接发当月额度，返回流水。全部数据由用例清理。
func (c *creditFixture) grant(team, member string, amount float64) string {
	c.h.t.Helper()
	return c.run(c.admin, "grant", map[string]any{"team": team, "member": member, "funding": "new", "amount": amount, "month": "2027-01"})
}

// advance 推进测试领域时钟并执行一次真实到期扫描，不改机器时间。调度失败向当前测试报告，夹具回收实例。
func (c *creditFixture) advance(at string) {
	c.h.t.Helper()
	c.setTime(at)
	if err := c.h.db.ReconcileManagedBudgetCycles(c.h.t.Context(), c.now()); err != nil {
		c.h.t.Fatal(err)
	}
}

// TestMonthlyCreditsDirectAndExpiry 在独立组织验证空团队、零余额、跨月预约、直发、团队再分配与重复回执，拒绝旧组织目标及来源。
// 通过真实结算写入费用，核实汇总只算组织新增、消耗与过期不回流，私有库在测试结束时删除。
func TestMonthlyCreditsDirectAndExpiry(t *testing.T) {
	c := newCreditFixture(t)
	c.checkPool(c.team, 0, 0, 0)
	empty := firstString(c.h.ok("POST", "/team/new", c.admin, map[string]any{"organization_id": c.org, "team_alias": "New group"}).json(), "team_id")
	c.grant(empty, "", 12)
	c.checkPool(empty, 12, 0, 0)
	// 旧客户端仍可能带预警命令，管理员和员工都不能再启用。
	for _, session := range []string{c.admin, c.worker.session} {
		monthlyAssertError(t, c.h.do("POST", "/cycle-studio", session, c.body("set_warning", map[string]any{"amount": 20})), 400, "monthly_invalid")
	}
	// 旧客户端仍可能送出无归属的请求。即使是平台管理员也不得创建或预约这类流水。
	for _, input := range []map[string]any{
		{"team": "", "funding": "new", "month": "2027-01", "amount": 100},
		{"funding": "new", "month": "2027-02", "amount": 100},
		{"member": c.worker.id, "funding": "new", "month": "2027-01", "amount": 100},
		{"team": c.team, "funding": "organization", "month": "2027-01", "amount": 80},
		{"team": c.team, "member": c.worker.id, "funding": "organization", "month": "2027-01", "amount": 8},
	} {
		monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.admin, c.body("grant", input)), 400, "monthly_invalid")
	}
	c.checkPool(c.team, 0, 0, 0)
	c.grant(c.team, "", 80)
	c.grant(c.team, c.worker.id, 8)
	c.checkPool(c.team, 80, 8, 0)
	transfer := c.body("grant", map[string]any{"team": c.team, "member": c.worker.id, "month": "2027-01", "funding": "team", "amount": 30})
	for i := 0; i < 2; i++ {
		c.h.ok("POST", "/cycle-studio", c.admin, transfer)
	}
	c.checkPool(c.team, 50, 38, 0)
	c.run(c.admin, "grant", map[string]any{"team": c.team, "member": c.worker.id, "month": "2027-02", "funding": "new", "amount": 88})
	if w := c.wallet(c.worker.session); w["available"] != float64(38) || w["records"] != nil || w["totals"] != nil || w["warning"] != nil {
		t.Fatalf("个人余额错误或泄露全组织信息 %v", w)
	}
	info := c.wallet(c.admin)
	if r := listField(info, "totals"); len(r) != 2 || info["warning"] != nil || r[0]["added"] != float64(100) || r[0]["unassigned"] != nil || r[1]["scheduled"] != float64(88) {
		t.Fatalf("组织新增额重复入账或预约月份错误 %v", r)
	}
	for _, input := range []map[string]any{
		{"team": c.team, "member": c.worker.id, "funding": "team", "month": "2027-01", "amount": 51},
		{"team": c.team, "member": c.peer.id, "funding": "new", "month": "2027-01", "amount": 5},
		{"team": c.team, "funding": "new", "month": "2026-12", "amount": 5},
	} {
		if r := c.h.do("POST", "/cycle-studio", c.admin, c.body("grant", input)); r.status < 400 || r.status >= 500 {
			t.Fatalf("不合法的直发没有拒绝 %s", r.describe())
		}
	}
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.worker.session, c.body("grant", map[string]any{"team": c.team, "funding": "new", "month": "2027-01", "amount": 100})), 403, "monthly_forbidden")
	c.h.recordSpendFor(iam.UsageRecord{RequestID: "january-use", UserID: c.worker.id, TeamID: c.team, OrganizationID: c.org, TS: c.now(), Cost: 12})
	c.checkPool(c.team, 50, 38, 12)
	if v := c.wallet(c.worker.session)["available"]; v != float64(26) {
		t.Fatalf("个人可用应为26，实际 %v", v)
	}
	c.advance("2027-01-31T16:00:00Z")
	c.advance("2027-01-31T16:00:01Z")
	c.checkPool(c.team, 0, 88, 0)
	if w := c.wallet(c.admin); listField(w, "totals")[0]["added"] != float64(88) {
		t.Fatalf("新月没有正确发放 %v", w)
	}
	c.advance("2027-02-28T16:00:00Z")
	c.checkPool(c.team, 0, 0, 0)
	if err := c.h.db.CheckBudgetCycleReady(t.Context(), c.worker.id, c.now()); err == nil {
		t.Fatal("过期后仍可调用")
	}
}

// TestMonthlyCreditsConcurrentHolds 在一百额度下并发两笔八十申请，验证同事隐私、释放与批准只扣一次。
// 仅使用隔离测试成员、会话及审批模板；子协程全部退出后由 harness 删除 schema。
func TestMonthlyCreditsConcurrentHolds(t *testing.T) {
	c := newCreditFixture(t)
	approvalGrant(t, c.cycleFixture, "Members", []string{c.worker.id, c.silent.id}, []string{c.team}, []string{"quota.request"})
	approvalGrant(t, c.cycleFixture, "Lead", []string{c.finance.id}, []string{c.team}, []string{"quota.review"})
	c.flow("increase", map[string]any{"name": "Finance", "mode": "single", "reviewers": []string{c.finance.id}})
	c.grant(c.team, "", 100)
	var wg sync.WaitGroup
	sessions := []string{c.worker.session, c.silent.session}
	var results [2]reply
	for i := range sessions {
		wg.Add(1)
		// 每个并发请求使用独立回执和真实会话，等待并发结果后统一断言，避免仅覆盖串行路径。
		go func(index int) {
			defer wg.Done()
			results[index] = c.h.do("POST", "/cycle-studio", sessions[index], c.body("submit", map[string]any{"kind": "increase", "amount": 80}))
		}(i)
	}
	wg.Wait()
	winner := 0
	if results[0].status != 200 {
		winner = 1
	}
	if results[winner].status != 200 {
		t.Fatalf("需要恰好一笔成功 %s %s", results[0].describe(), results[1].describe())
	}
	monthlyAssertError(t, results[1-winner], 400, "credit_insufficient")
	c.checkPool(c.team, 20, 0, 0)
	if other := c.get(sessions[1-winner]); len(listField(other, "tickets")) > 0 || other["wallet"].(map[string]any)["requestable"] != float64(20) {
		t.Fatalf("同事看到了他人申请或可申请金额错误 %v", other)
	}
	c.run(sessions[winner], "withdraw", map[string]any{"id": results[winner].json()["id"], "version": 1})
	c.checkPool(c.team, 100, 0, 0)
	for _, action := range []string{"reject", "approve"} {
		id := c.run(c.worker.session, "submit", map[string]any{"kind": "increase", "amount": 80})
		c.checkPool(c.team, 20, 0, 0)
		c.run(c.finance.session, action, map[string]any{"id": id, "version": 1})
		if action == "reject" {
			c.checkPool(c.team, 100, 0, 0)
		}
	}
	c.checkPool(c.team, 20, 80, 0)
	if c.wallet(c.worker.session)["available"] != float64(80) {
		t.Fatal("批准后本人未到账")
	}
}

// monthPlan 通过真实创建发布路由生成自然月方案。输入团队、月份及填报截止，返回服务端冻结对象；旧客户端日期刻意错误以验证服务器重算。
func (c *creditFixture) monthPlan(team, month, close string) (string, map[string]any) {
	c.h.t.Helper()
	body := monthlyFormBody(c.org, false)
	body["opens_at"] = "2026-01-01T00:00:00Z"
	body["closes_at"], body["quota_month"], body["studio"] = close, month, true
	body["team_ids"], body["user_ids"] = []string{team}, []string{}
	body["options"] = []any{map[string]any{"id": "A", "label": "Gateway", "amount_usd": 1000, "pool_usd": 1500}, map[string]any{"id": "C", "label": "Reimburse", "amount_usd": 0, "pool_usd": 0}}
	body["default_option_id"], body["allow_change"] = "A", true
	return monthlyCreatePublished(c.h.t, c.monthlyFixture, body)
}

// ticket 校验给定身份的可见单据，失败回报业务状态，不增加可见权限。由审批及换组回归调用。
func (c *creditFixture) ticket(session, id string) map[string]any {
	c.h.t.Helper()
	for _, r := range listField(c.get(session), "tickets") {
		if r["id"] == id {
			return r
		}
	}
	c.h.t.Fatalf("申请记录缺失 %s", id)
	return nil
}

// TestMonthlyCreditsApprovalHierarchy 让团队负责人同时担任组织审批节点，真实调用组织授权、模板、提额与投票。
// 验证零余额可申请、不再下发预警信息、双节点自审不会跳过另一节点、月末过期保留记录，harness 回收所有对象。
func TestMonthlyCreditsApprovalHierarchy(t *testing.T) {
	c := newCreditFixture(t)
	c.h.ok("POST", "/team/member_update", c.admin, map[string]any{"team_id": c.team, "user_id": c.worker.id, "role": "admin"})
	c.h.ok("POST", "/organization/member_add", c.admin, map[string]any{"organization_id": c.org, "member": map[string]any{"user_email": c.worker.email, "role": "org_admin"}})
	approvalGrant(t, c.cycleFixture, "Next reviewer", []string{c.finance.id}, []string{c.team}, []string{"quota.review"})
	c.flow("department", map[string]any{"name": "Organization", "mode": "single", "org_admin": true}, map[string]any{"name": "Double check", "mode": "single", "reviewers": []string{c.finance.id}})
	c.flow("increase", map[string]any{"name": "Lead", "mode": "any", "lead": true})
	id := c.run(c.worker.session, "submit", map[string]any{"kind": "department", "amount": 100, "team": c.team})
	if r := c.ticket(c.worker.session, id); r["can_vote"] != true || r["warning"] != nil || r["state"] != "pending" {
		t.Fatalf("负责人自审被误拦或仍显示预警 %v", r)
	}
	c.run(c.worker.session, "approve", map[string]any{"id": id, "version": 1})
	c.checkPool(c.team, 0, 0, 0)
	if r := c.ticket(c.worker.session, id); r["can_vote"] != false || r["state"] != "pending" {
		t.Fatal("跳过组织复核或可重复表决")
	}
	c.run(c.finance.session, "approve", map[string]any{"id": id, "version": 2})
	c.checkPool(c.team, 100, 0, 0)
	id = c.run(c.worker.session, "submit", map[string]any{"kind": "increase", "amount": 65})
	c.checkPool(c.team, 35, 0, 0)
	c.run(c.worker.session, "approve", map[string]any{"id": id, "version": 1})
	c.checkPool(c.team, 35, 65, 0)
	if w := c.wallet(c.worker.session); listField(w, "totals")[0]["added"] != float64(100) {
		t.Fatal("内部提额重复计入组织汇总")
	}
	pending := c.run(c.worker.session, "submit", map[string]any{"kind": "increase", "amount": 35})
	extra := c.run(c.worker.session, "submit", map[string]any{"kind": "department", "team": c.team, "amount": 800})
	c.advance("2027-01-31T16:00:00Z")
	for _, ticket := range []string{pending, extra} {
		if r := c.ticket(c.worker.session, ticket); r["can_vote"] != false || r["state"] != "expired" {
			t.Fatal("未完成的申请跨月仍可审批")
		}
		monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.worker.session, c.body("approve", map[string]any{"id": ticket, "version": 1})), 409, "monthly_conflict")
	}
	c.checkPool(c.team, 0, 0, 0)
}

// TestMonthlyCreditsPlanChange 用两份同日同月的自动方案验证逐笔入账、真实扣费、改选时团队不足以及终审前复核。
// 首个团队包括自动加入的创建者和两名员工，均由默认项发放；额度减少不能覆盖既有消费。隔离组织和申请由 harness 回收。
func TestMonthlyCreditsPlanChange(t *testing.T) {
	c := newCreditFixture(t)
	approvalGrant(t, c.cycleFixture, "Approver", []string{c.finance.id}, []string{c.team}, []string{"quota.review"})
	c.flow("change", map[string]any{"name": "Review switch", "mode": "single", "reviewers": []string{c.finance.id}})
	id, plan := c.monthPlan(c.team, "2027-01", "2027-01-21T04:00:00Z")
	if !sameCycleInstant(strField(plan, "period_start"), "2027-01-21T04:00:00Z") || !sameCycleInstant(strField(plan, "period_end"), "2027-01-31T16:00:00Z") {
		t.Fatalf("本月方案边界错误 %v", plan)
	}
	c.monthPlan(c.team, "2027-01", "2027-01-21T04:00:00Z")
	approvalGrant(t, c.cycleFixture, "Issued credits only", []string{c.finance.id}, []string{c.team}, []string{"cycle.read"})
	published := c.get(c.finance.session)
	if len(listField(published, "rows")) != 0 || len(listField(published, "history")) != 0 {
		t.Fatal("发放前不得向只读财务返回其他人的填报名单")
	}
	c.advance("2027-01-21T04:00:00Z")
	issued := c.get(c.finance.session)
	if len(listField(issued, "rows")) != 6 || len(listField(issued, "history")) != 6 {
		t.Fatal("发放后只读财务没有拿到两份方案的六笔回执")
	}
	c.checkPool(c.team, 3000, 6000, 0)
	// 组织升级后，不能为个人提额指定任意表单跳过所在团队的审批规则。错误请求不应预留额度。
	approvalGrant(t, c.cycleFixture, "Apply for credit", []string{c.worker.id}, []string{c.team}, []string{"quota.request"})
	template := c.run(c.admin, "template", map[string]any{"kind": "flow", "name": "Team review", "spec": map[string]any{"steps": []any{map[string]any{"name": "Manager", "mode": "single", "reviewers": []string{c.finance.id}}}}})
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.admin, c.body("link", map[string]any{"kind": "increase", "form": id, "template": template})), 400, "monthly_invalid")
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.worker.session, c.body("submit", map[string]any{"kind": "increase", "form": id, "amount": 100})), 409, "quota_approval_disabled")
	c.checkPool(c.team, 3000, 6000, 0)
	if w := c.wallet(c.worker.session); w["available"] != float64(2000) || len(listField(w, "mine")) != 2 {
		t.Fatalf("同秒两份方案未分开记账 %v", w)
	}
	c.h.recordSpendFor(iam.UsageRecord{RequestID: "month-plan-use", UserID: c.worker.id, TeamID: c.team, OrganizationID: c.org, TS: c.now(), Cost: 1050})
	c.checkPool(c.team, 3000, 6000, 1050)
	input := map[string]any{"kind": "change", "form": id, "option": "C"}
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.worker.session, c.body("submit", input)), 400, "credit_personal_used")
	pending := c.run(c.silent.session, "submit", input)
	// 通用余额为零时不允许自由直发挤占专项，只有本方案的提额申请能消耗它。
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.admin, c.body("grant", map[string]any{"month": "2027-01", "funding": "team", "team": c.team, "member": c.worker.id, "amount": 1})), 400, "credit_insufficient")
	c.flow("increase", map[string]any{"name": "Increase", "mode": "single", "reviewers": []string{c.finance.id}})
	raise := c.run(c.worker.session, "submit", map[string]any{"kind": "increase", "form": id, "amount": 1200})
	c.run(c.finance.session, "approve", map[string]any{"id": raise, "version": 1})
	c.checkPool(c.team, 1800, 7200, 1050)
	c.run(c.finance.session, "approve", map[string]any{"id": pending, "version": 1})
	if r := c.ticket(c.silent.session, pending); r["state"] != "failed" || r["payload"].(map[string]any)["failure"] != "credit_change_short" {
		t.Fatalf("终审未阻止团队超发 %v", r)
	}
	c.checkPool(c.team, 1800, 7200, 1050)
	c.run(c.silent.session, "withdraw", map[string]any{"id": pending, "version": 2})
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.silent.session, c.body("submit", input)), 400, "credit_change_short")
	c.flow("department", map[string]any{"name": "Department", "mode": "single", "reviewers": []string{c.finance.id}})
	topUp := c.run(c.admin, "submit", map[string]any{"kind": "department", "form": id, "team": c.team, "amount": 200})
	c.run(c.finance.session, "approve", map[string]any{"id": topUp, "version": 1})
	id = c.run(c.silent.session, "submit", input)
	c.run(c.finance.session, "approve", map[string]any{"id": id, "version": 1})
	c.checkPool(c.team, 1500, 6200, 1050)
	if c.wallet(c.silent.session)["available"] != float64(1000) {
		t.Fatal("改选影响了同月另一份方案")
	}
}

// TestMonthlyCreditsTransfer 先发旧团队方案、提交提额再调动。检查真实名单、旧单失效、原额留用与新团队申请，并验证次月无漏发。
// 另建月中新人验证全额默认项，所有人员、组织和扣款仅存在于 harness 私有 schema。
func TestMonthlyCreditsTransfer(t *testing.T) {
	c := newCreditFixture(t)
	approvalGrant(t, c.cycleFixture, "Apply", []string{c.worker.id}, []string{c.team, c.peerTeam}, []string{"quota.request"})
	approvalGrant(t, c.cycleFixture, "Review", []string{c.finance.id}, []string{c.team, c.peerTeam}, []string{"quota.review"})
	c.flow("increase", map[string]any{"name": "Check", "mode": "single", "reviewers": []string{c.finance.id}})
	original, _ := c.monthPlan(c.team, "2027-01", "2027-01-21T00:00:00Z")
	other, _ := c.monthPlan(c.peerTeam, "2027-01", "2027-01-21T00:00:00Z")
	_, future := c.monthPlan(c.peerTeam, "2027-02", "2027-01-22T00:00:00Z")
	if !sameCycleInstant(strField(future, "period_start"), "2027-01-31T16:00:00Z") {
		t.Fatalf("下月方案应在北京月初生效 %v", future)
	}
	c.advance("2027-01-22T03:00:00Z")
	id := c.run(c.worker.session, "submit", map[string]any{"kind": "increase", "form": original, "amount": 90})
	c.checkPool(c.team, 1410, 3000, 0)
	c.h.ok("POST", "/team/member_delete", c.admin, map[string]any{"team_id": c.team, "user_id": c.worker.id})
	c.h.ok("POST", "/team/member_add", c.admin, map[string]any{"team_id": c.peerTeam, "member": map[string]any{"user_email": c.worker.email, "role": "member"}})
	if c.ticket(c.worker.session, id)["state"] != "transferred" {
		t.Fatal("转岗前的个人申请仍在占用")
	}
	c.checkPool(c.team, 1500, 3000, 0)
	c.checkPool(c.peerTeam, 1000, 2000, 0)
	// 调岗后原方案和未入选的新团队专项均不可申请。仅当新团队另获通用余额才可从通用来源申请。
	for _, plan := range []string{original, other} {
		r := c.h.do("POST", "/cycle-studio", c.worker.session, c.body("submit", map[string]any{"kind": "increase", "form": plan, "amount": 10}))
		if r.status < 400 || r.status >= 500 {
			t.Fatalf("调岗后仍能使用错误的专项 %s", r.describe())
		}
	}
	c.grant(c.peerTeam, "", 200)
	id = c.run(c.worker.session, "submit", map[string]any{"kind": "increase", "amount": 200})
	c.run(c.finance.session, "approve", map[string]any{"id": id, "version": 1})
	c.checkPool(c.peerTeam, 1000, 2200, 0)
	if c.wallet(c.worker.session)["available"] != float64(1200) {
		t.Fatal("转岗后可用额度未按来源叠加，或重复领取新团队方案")
	}
	c.h.recordSpendFor(iam.UsageRecord{RequestID: "cross-team-use", UserID: c.worker.id, TeamID: c.peerTeam, OrganizationID: c.org, TS: c.now(), Cost: 1100})
	c.checkPool(c.team, 1500, 3000, 1000)
	c.checkPool(c.peerTeam, 1000, 2200, 100)
	c.h.ok("POST", "/user/new", c.admin, map[string]any{"user_alias": "Starter", "user_email": "starter@example.invalid", "user_role": "internal_user", "team_id": c.peerTeam, "password": "example-test-pass"})
	c.checkPool(c.peerTeam, 1500, 3200, 100)
	c.advance("2027-01-31T16:00:00Z")
	c.checkPool(c.peerTeam, 2000, 4000, 0)
	if c.wallet(c.worker.session)["available"] != float64(1000) {
		t.Fatal("下月未随新团队发放")
	}
}

// TestMonthlyCreditsMigrationAndIsolation 在旧用户余额八百已用三百的私有库开户，验证只迁五百、清除个人刷新、禁止旧入口覆写。
// 使用真实 HTTP 名册和只读授权检查审批、跨团队和用量字段隔离，月界后旧余额作废。所有账号和流水由 harness 删除。
func TestMonthlyCreditsMigrationAndIsolation(t *testing.T) {
	c := &creditFixture{cycleFixture: newCycleFixture(t)}
	c.h.ok("POST", "/user/update", c.admin, map[string]any{"user_id": c.worker.id, "max_budget": 800, "budget_reset_day": 5})
	c.h.recordSpendFor(iam.UsageRecord{RequestID: "old-spend", UserID: c.worker.id, TeamID: c.team, OrganizationID: c.org, TS: c.now().Add(-time.Minute), Cost: 300})
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.worker.session, c.body("enable_monthly", nil)), 403, "monthly_forbidden")
	c.run(c.admin, "enable_monthly", nil)
	if w := c.wallet(c.worker.session); w["available"] != float64(500) || len(listField(w, "mine")) != 1 || listField(w, "mine")[0]["kind"] != "legacy" {
		t.Fatalf("旧额度应只迁移五百且标明来源 %v", w)
	}
	if w := c.wallet(c.admin); listField(w, "totals")[0]["added"] != float64(0) {
		t.Fatal("旧余额不应重复计入月度新增")
	}
	u := c.h.ok("GET", "/user/info?user_id="+c.worker.id, c.admin, nil).json()["user_info"].(map[string]any)
	if u["budget_reset_day"] != float64(0) || u["budget_reset_at"] != nil || u["max_budget"] != float64(500) || u["spend"] != float64(0) {
		t.Fatalf("旧个人刷新没有退出或网关投影不符 %v", u)
	}
	for _, request := range []struct {
		path string
		body map[string]any
	}{
		{"/user/update", map[string]any{"user_id": c.worker.id, "max_budget": 1}},
		{"/user/new", map[string]any{"user_email": "bypass@example.invalid", "team_id": c.team, "password": "blocked-create-budget", "max_budget": 120}},
		{"/user/bulk_update", map[string]any{"users": []any{map[string]any{"user_id": c.worker.id, "budget_reset_day": 2}}}},
		{"/team/member_update", map[string]any{"team_id": c.team, "user_id": c.worker.id, "role": "user", "max_budget": 22}},
		{"/team/update", map[string]any{"team_id": c.team, "max_budget": 55}},
		{"/organization/update", map[string]any{"organization_id": c.org, "max_budget": 500}},
		{"/cycle-studio", c.body("enable_monthly", nil)},
	} {
		if r := c.h.do("POST", request.path, c.admin, request.body); r.status < 400 || r.status >= 500 {
			t.Fatalf("旧预算入口未拒绝 %s %s", request.path, r.describe())
		}
	}
	for _, rows := range [][]map[string]any{
		rowsOf(c.h.ok("GET", "/team/member_list?team_id="+c.team, c.silent.session, nil), "members", "data"),
		listField(c.h.ok("GET", "/team/info?team_id="+c.team, c.silent.session, nil).json()["team_info"].(map[string]any), "members_with_roles"),
	} {
		found := false
		for _, r := range rows {
			if r["user_id"] != c.worker.id {
				continue
			}
			found = true
			for _, key := range []string{"max_budget", "spend", "litellm_budget_table", "rpm_limit", "tpm_limit"} {
				if _, ok := r[key]; ok {
					t.Fatalf("普通成员可从名册读到同事的 %s", key)
				}
			}
		}
		if !found {
			t.Fatal("普通成员未能读取同团队基础名册")
		}
	}
	approvalGrant(t, c.cycleFixture, "Read only ledger", []string{c.finance.id}, []string{c.team}, []string{"cycle.read"})
	c.grant(c.peerTeam, c.peer.id, 80)
	c.grant(c.team, c.worker.id, 30)
	if w := c.wallet(c.finance.session); len(listField(w, "records")) != 2 || w["totals"] != nil || w["recipients"] != nil {
		t.Fatalf("团队明细授权范围异常 %v", w)
	}
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.finance.session, c.body("grant", map[string]any{"team": c.team, "member": c.worker.id, "month": "2027-01", "funding": "team", "amount": 1})), 403, "monthly_forbidden")
	c.checkPool(c.team, 0, 530, 0)
	c.advance("2027-01-31T16:00:00Z")
	if w := c.wallet(c.worker.session); w["available"] != float64(0) || listField(w, "mine")[1]["state"] != "expired" {
		t.Fatalf("旧个人余额未在月末作废 %v", w)
	}
}

// TestMonthlyCreditsLateBill 使用隔离账本给员工连续两月发放，模拟上月请求在本月才完成结算。
// 检查旧月记录的真实消耗与本月余额互不污染，相同账单仅落一次；harness 负责清理两月流水。
func TestMonthlyCreditsLateBill(t *testing.T) {
	c := newCreditFixture(t)
	c.grant(c.team, c.worker.id, 80)
	c.run(c.admin, "grant", map[string]any{"team": c.team, "member": c.worker.id, "month": "2027-02", "funding": "new", "amount": 120})
	c.advance("2027-01-31T15:59:59Z")
	old := iam.UsageRecord{RequestID: "late-january", UserID: c.worker.id, TeamID: c.team, OrganizationID: c.org, TS: c.now(), Cost: 32}
	c.advance("2027-01-31T16:00:01Z")
	c.h.recordSpendFor(old)
	c.h.recordSpendFor(old)
	w := c.wallet(c.worker.session)
	lines := listField(w, "mine")
	if w["available"] != float64(120) || w["spent"] != float64(0) || len(lines) != 2 || lines[1]["spent"] != float64(32) || lines[1]["state"] != "expired" {
		t.Fatalf("迟到账单记入错误的来源或被重复累计 %v", w)
	}
	c.checkPool(c.team, 0, 120, 0)
}

// TestMonthlyCreditsUsageExport 建立同月同一时刻生效的两份方案，随后增加直发额度。一笔真实账单拆成两个扣款来源。
// 核对英文主表和用量附表的金额一致、调用次数和令牌不重复，中文授权范围与历史版本不串账。私有数据库由夹具销毁。
func TestMonthlyCreditsUsageExport(t *testing.T) {
	c := newCreditFixture(t)
	approvalGrant(t, c.cycleFixture, "Report", []string{c.finance.id}, []string{c.team}, []string{"usage.export", "form.read"})
	ids := make([]string, 2)
	for i := range ids {
		ids[i], _ = c.monthPlan(c.team, "2027-01", "2027-01-21T04:00:00Z")
	}
	c.advance("2027-01-21T04:00:00Z")
	c.advance("2027-01-21T04:00:05Z")
	c.grant(c.team, c.worker.id, 100)
	for _, id := range ids {
		c.h.ok("GET", "/monthly-forms/"+id+"/export?kind=usage&locale=en", c.finance.session, nil)
	}
	c.h.recordSpendFor(iam.UsageRecord{RequestID: "split-exports", UserID: c.worker.id, TeamID: c.team, OrganizationID: c.org, TS: c.now(), Cost: 1050, PromptTokens: 8, CompletionTokens: 4})
	totals := map[string]float64{}
	for _, id := range ids {
		path := "/monthly-forms/" + id + "/export?kind=usage&locale="
		raw := c.h.ok("GET", path+"en", c.finance.session, nil).body
		rows := monthlyWorkbookData(t, raw)
		detail := monthlyWorkbookSheet(t, raw, "xl/worksheets/sheet4.xml")
		if len(detail) != 3 || len(rows) != 3 {
			t.Fatalf("方案只应包含三人的一笔来源，主表 %d 行，附表 %d 行", len(rows), len(detail))
		}
		for _, r := range rows {
			if r["Email"] != c.worker.email {
				continue
			}
			if r["Charged team"] != "Alpha Design" || r["Since last export"] != "Changed" {
				t.Fatalf("扣款团队或迟到入账标志有误 %v", r)
			}
			for _, key := range []string{"Requests", "Input tokens", "Output tokens", "Recorded usage cost (USD)"} {
				v, err := strconv.ParseFloat(r[key], 64)
				if err != nil {
					t.Fatalf("主表缺少用量字段 %s %v", key, r)
				}
				totals[key] += v
				for _, u := range detail {
					if u["Recorded usage cost (USD)"] != "0" && u[key] != r[key] {
						t.Fatalf("主表附表不一致 %v %v", r, u)
					}
				}
			}
		}
		zh := monthlyWorkbookText(t, c.h.ok("GET", path+"zh-CN", c.finance.session, nil).body)
		if !strings.Contains(zh, "扣款团队") || !strings.Contains(zh, "额度月份") || !strings.Contains(zh, "+08:00") {
			t.Fatal("自然月中文导出缺少来源、月份或北京时间")
		}
		monthlyAssertError(t, c.h.do("GET", path+"en", c.worker.session, nil), 403, "monthly_forbidden")
	}
	if totals["Recorded usage cost (USD)"] != 1050 || totals["Requests"] != 1 || totals["Input tokens"] != 8 || totals["Output tokens"] != 4 {
		t.Fatalf("一次调用跨两份方案发生重算或遗漏 %v", totals)
	}
}

// TestMonthlyCreditsRequestOnly 向有实际余额的团队授予经办人单独的团队提额权，验收入口、单据与明细的授权边界。
// 使用真实审批模板提交和撤回；余额、用量、组织预警不可通过本人的申请旁路取得。全部测试角色由夹具回收。
func TestMonthlyCreditsRequestOnly(t *testing.T) {
	c := newCreditFixture(t)
	c.grant(c.team, "", 777)
	approvalGrant(t, c.cycleFixture, "Submit", []string{c.silent.id}, []string{c.team}, []string{"pool.request"})
	approvalGrant(t, c.cycleFixture, "Review", []string{c.finance.id}, []string{c.team}, []string{"quota.review"})
	c.flow("department", map[string]any{"name": "Manager", "mode": "single", "reviewers": []string{c.finance.id}})
	input := map[string]any{"kind": "department", "team": c.team, "amount": 80}
	id := c.run(c.silent.session, "submit", input)
	v := c.get(c.silent.session)
	w := v["wallet"].(map[string]any)
	if len(listField(v, "pools")) != 0 || len(listField(v, "pool_requests")) != 1 || w["records"] != nil || w["totals"] != nil || w["recipients"] != nil || w["requestable"] != nil {
		t.Fatal("申请权不应获得用量、成员、预警或团队可分配金额")
	}
	r := c.ticket(c.silent.session, id)
	if p := r["payload"].(map[string]any); p["delta"] != float64(80) || p["old"] != float64(0) || r["warning"] != nil || r["can_vote"] == true {
		t.Fatal("本人申请不应显示团队余额、组织预警或未授予的审核权限")
	}
	if c.ticket(c.finance.session, id)["warning"] != nil {
		t.Fatal("审批人仍收到已移除的组织预警")
	}
	c.run(c.silent.session, "withdraw", map[string]any{"id": id, "version": 1})
	c.checkPool(c.team, 777, 0, 0)
}

// TestMonthlyCreditsExistingPlans 在旧组织发布相邻的两笔额度，一份生效并消费后开启自然月。
// 验证进行中和已预约额度均只映射一次，日期、已用和实际网关余额一致，管理员新增的额度独立到期。所有对象由夹具销毁。
func TestMonthlyCreditsExistingPlans(t *testing.T) {
	c := &creditFixture{cycleFixture: newCycleFixture(t)}
	const first = "2027-02-15T00:00:00Z"
	const second = "2027-02-16T00:00:00Z"
	const end = "2027-02-17T00:00:00Z"
	body := manualDraftBody(c.cycleFixture, end)
	for i, start := range []string{first, second} {
		c.h.ok("PUT", "/budget-cycles", c.admin, map[string]any{"organization_id": c.org, "enabled": true, "add_window": true, "revision": i, "manual_start": start, "manual_end": end, "from_forms": true, "schedule": map[string]any{"day": 0, "hour": 0, "minute": 0, "timezone": "Asia/Shanghai"}, "default_budget": 0, "user_ids": []string{}, "overrides": []any{}})
		body["period_start"] = start
		f := c.h.ok("POST", "/monthly-forms", c.admin, body).json()["form"].(map[string]any)
		c.h.ok("POST", "/monthly-forms/"+strField(f, "id")+"/publish", c.admin, map[string]any{"revision": f["revision"]})
	}
	c.advance(first)
	c.h.recordSpendFor(iam.UsageRecord{RequestID: "before-activation", TS: c.now(), UserID: c.worker.id, TeamID: c.team, OrganizationID: c.org, Cost: 35})
	c.run(c.admin, "enable_monthly", nil)
	// assertBalance 同时比较用户账本、当前网关可用投影及来源条数，参数为剩余额和累计记录数，断言失败输出当前时钟，仅读取。
	assertBalance := func(amount float64, count int) {
		t.Helper()
		w := c.wallet(c.worker.session)
		u, e := c.h.db.GetUser(t.Context(), c.worker.id)
		if e != nil || u.MaxBudget == nil || *u.MaxBudget-u.Spend != amount || w["available"] != amount || len(listField(w, "mine")) != count {
			t.Fatalf("%v 迁移后应显示 %v 和 %d 笔来源，工作台与准入投影不一致 %v %v", c.now(), amount, count, w, e)
		}
	}
	assertBalance(65, 1)
	c.run(c.admin, "grant", map[string]any{"team": c.team, "member": c.worker.id, "month": "2027-02", "amount": 50, "funding": "new"})
	assertBalance(115, 2)
	c.advance(second)
	c.advance(second)
	assertBalance(215, 3)
	if listField(c.wallet(c.admin), "totals")[0]["added"] != float64(50) {
		t.Fatal("原额度被重复计入本月新增预警")
	}
	c.advance(end)
	assertBalance(50, 3)
	c.advance("2027-02-28T16:00:00Z")
	assertBalance(0, 3)
}

// TestMonthlyCreditsSharedAudienceTransfer 同一张下月方案同时发给两个团队，员工在生效前转入另一个覆盖范围。
// 一人始终仅有一条答卷，下月按新团队记账。检查原团队不重复发放，来自空白默认的零选项也不能绕过规则。夹具删除所有数据。
func TestMonthlyCreditsSharedAudienceTransfer(t *testing.T) {
	c := newCreditFixture(t)
	b := monthlyFormBody(c.org, false)
	b["opens_at"], b["closes_at"], b["quota_month"], b["studio"] = "2026-01-01T00:00:00Z", "2027-01-25T04:00:00Z", "2027-02", true
	b["team_ids"], b["user_ids"] = []string{c.team, c.peerTeam}, []string{}
	b["options"] = []any{map[string]any{"id": "A", "label": "Project", "amount_usd": 80, "pool_usd": 100}, map[string]any{"id": "B", "label": "Trial", "amount_usd": 20, "pool_usd": 30}}
	b["default_option_id"] = "A"
	id, _ := monthlyCreatePublished(t, c.monthlyFixture, b)
	// 本月选择零额度，转岗不能因此再自动发一份新团队本月的默认选项。
	b["options"] = []any{map[string]any{"id": "A", "label": "Reimburse", "amount_usd": 0, "pool_usd": 0}, map[string]any{"id": "B", "label": "Trial", "amount_usd": 20, "pool_usd": 30}}
	b["quota_month"], b["team_ids"] = "2027-01", []string{c.team}
	monthlyCreatePublished(t, c.monthlyFixture, b)
	c.monthPlan(c.peerTeam, "2027-01", "2027-01-25T04:00:00Z")
	c.advance("2027-01-26T00:00:00Z")
	c.h.ok("POST", "/team/member_delete", c.admin, map[string]any{"team_id": c.team, "user_id": c.worker.id})
	c.h.ok("POST", "/team/member_add", c.admin, map[string]any{"team_id": c.peerTeam, "member": map[string]any{"user_email": c.worker.email, "role": "member"}})
	if r := monthlyFindEntry(t, monthlyEntries(t, c.monthlyFixture, id, c.admin), c.worker.id); r["team_id"] != c.peerTeam || r["source"] != "unfilled" {
		t.Fatalf("同一张跨团队下月方案的名单未更新或答卷被改写 %v", r)
	}
	if c.wallet(c.worker.session)["available"] != float64(0) {
		t.Fatal("零额度的改选不能借调岗绕开")
	}
	c.advance("2027-01-31T16:00:00Z")
	if w := c.wallet(c.worker.session); w["available"] != float64(80) || listField(w, "mine")[0]["team"] != c.peerTeam {
		t.Fatalf("月初应仅跟随新团队发放一份 %v", w)
	}
	c.checkPool(c.team, 40, 160, 0)
	c.checkPool(c.peerTeam, 60, 240, 0)
}

// TestMonthlyCarriedChange 以旧方案默认 A 发放后切换月度，在私有库验证无审批流拦截、
// 在途占用、结转改为零和审批后的实际账本。测试复用真实路由，容器数据由夹具回收。
func TestMonthlyCarriedChange(t *testing.T) {
	c := &creditFixture{cycleFixture: newCycleFixture(t)}
	body := manualDraftBody(c.cycleFixture, "2027-02-17T00:00:00Z")
	c.h.ok("PUT", "/budget-cycles", c.admin, map[string]any{"organization_id": c.org, "enabled": true, "add_window": true, "revision": 0, "manual_start": body["period_start"], "manual_end": body["period_end"], "from_forms": true, "schedule": map[string]any{"day": 0, "hour": 0, "minute": 0, "timezone": "Asia/Shanghai"}, "default_budget": 0, "user_ids": []string{}, "overrides": []any{}})
	f := c.h.ok("POST", "/monthly-forms", c.admin, body).json()["form"].(map[string]any)
	id := strField(f, "id")
	c.h.ok("POST", "/monthly-forms/"+id+"/publish", c.admin, map[string]any{"revision": f["revision"]})
	c.advance("2027-02-15T00:00:00Z")
	c.run(c.admin, "enable_monthly", nil)
	input := map[string]any{"kind": "change", "form": id, "option": "B"}
	if c.get(c.worker.session)["request_routes"].(map[string]any)["change"] != nil {
		t.Fatal("无流程时仍显示改选")
	}
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.worker.session, c.body("submit", input)), 409, "quota_approval_disabled")
	approvalGrant(t, c.cycleFixture, "Review", []string{c.finance.id}, []string{c.team}, []string{"quota.review"})
	c.flow("change", map[string]any{"name": "Review", "mode": "single", "reviewers": []string{c.finance.id}})
	v := c.get(c.worker.session)
	if v["request_routes"].(map[string]any)["change"] == nil || len(listField(v, "links")) != 0 {
		t.Fatal("本人未看到入口或泄露模板关联")
	}
	if _, err := c.h.db.ReserveBudget(t.Context(), "carried-hold", "user", c.worker.id, 10, iam.BudgetReservationOptions{CallID: "carried-hold", Snapshot: "synthetic", StartedAt: c.now()}); err != nil {
		t.Fatal(err)
	}
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.worker.session, c.body("preview", input)), 400, "credit_settling")
	if err := c.h.db.ReleaseBudget(t.Context(), "carried-hold"); err != nil {
		t.Fatal(err)
	}
	c.run(c.worker.session, "preview", input)
	ticket := c.run(c.worker.session, "submit", input)
	c.run(c.finance.session, "approve", map[string]any{"id": ticket, "version": 1})
	if r := c.ticket(c.worker.session, ticket); r["state"] != "applied" || c.wallet(c.worker.session)["available"] != float64(0) {
		t.Fatalf("旧方案未正确清零 %+v", r)
	}
	c.checkPool(c.team, 0, 0, 0)
}
