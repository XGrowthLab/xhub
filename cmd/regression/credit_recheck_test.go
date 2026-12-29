package regression

import (
	"github.com/sunqirui1987/xhub/internal/iam"
	"testing"
)

// TestMonthlyCreditsRosterRevision 在草稿预览后调动一名员工，验证旧预览提交冲突且新预览按真实团队拆分。
// 仅操作隔离的测试组织；名单、发放和两次发布操作由测试夹具回收。
func TestMonthlyCreditsRosterRevision(t *testing.T) {
	c := newCreditFixture(t)
	b := monthlyFormBody(c.org, false)
	b["studio"], b["quota_month"], b["closes_at"] = true, "2027-01", "2027-01-21T04:00:00Z"
	b["team_ids"], b["user_ids"] = []string{c.team, c.peerTeam}, []string{c.worker.id}
	draft := c.h.ok("POST", "/monthly-forms", c.admin, b).json()["form"].(map[string]any)
	path := "/monthly-forms/" + strField(draft, "id")
	key := strField(draft, "audience_key")
	if key == "" {
		t.Fatal("有发布权限的草稿未返回名单校验标识")
	}
	c.h.ok("POST", "/team/member_delete", c.admin, map[string]any{"team_id": c.team, "user_id": c.worker.id})
	c.h.ok("POST", "/team/member_add", c.admin, map[string]any{"team_id": c.peerTeam, "member": map[string]any{"user_email": c.worker.email, "role": "member"}})
	request := map[string]any{"revision": draft["revision"], "audience_key": key}
	monthlyAssertError(t, c.h.do("POST", path+"/publish", c.admin, request), 409, "monthly_audience_conflict")
	draft = c.h.ok("GET", path, c.admin, nil).json()["form"].(map[string]any)
	if draft["status"] != "draft" || strField(draft, "audience_key") == key {
		t.Fatal("拒绝旧预览后应保持草稿并返回新标识")
	}
	request["audience_key"] = draft["audience_key"]
	c.h.ok("POST", path+"/publish", c.admin, request)
	c.advance("2027-01-21T04:00:00Z")
	c.checkPool(c.team, 0, 0, 0)
	c.checkPool(c.peerTeam, 0, 1000, 0)
}

// TestMonthlyCreditsChangeRecheck 用一笔真实预留及两次入账验证降额限制，结算中、已用超额、正好相等分别处理。
// 预览不占改选次数，审批等待期间消费会在批准时复核。夹具清除审核记录、账单与预留。
func TestMonthlyCreditsChangeRecheck(t *testing.T) {
	c := newCreditFixture(t)
	approvalGrant(t, c.cycleFixture, "Review", []string{c.finance.id}, []string{c.team}, []string{"quota.review"})
	c.flow("change", map[string]any{"name": "Review", "mode": "single", "reviewers": []string{c.finance.id}})
	form := c.scopedPlan("Trial", []string{c.worker.id, c.silent.id}, "2027-02-05T04:00:00Z", true, false)
	c.advance("2027-01-21T04:00:00Z")
	c.h.recordSpendFor(iam.UsageRecord{RequestID: "before-switch", UserID: c.worker.id, TeamID: c.team, OrganizationID: c.org, TS: c.now(), Cost: 200})
	if _, err := c.h.db.ReserveBudget(t.Context(), "settling", "user", c.worker.id, 10, iam.BudgetReservationOptions{CallID: "settling", Snapshot: "synthetic", StartedAt: c.now()}); err != nil {
		t.Fatal(err)
	}
	input := map[string]any{"kind": "change", "form": form, "option": "B"}
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.worker.session, c.body("preview", input)), 400, "credit_settling")
	if err := c.h.db.ReleaseBudget(t.Context(), "settling"); err != nil {
		t.Fatal(err)
	}
	c.run(c.worker.session, "preview", input)
	id := c.run(c.worker.session, "submit", input)
	c.run(c.finance.session, "approve", map[string]any{"id": id, "version": 1})
	if c.ticket(c.worker.session, id)["state"] != "applied" || c.wallet(c.worker.session)["available"] != float64(0) {
		t.Fatal("刚好覆盖已用额的改选没有生效")
	}
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.worker.session, c.body("submit", map[string]any{"kind": "change", "form": form, "option": "A"})), 409, "quota_approval_pending")
	id = c.run(c.silent.session, "submit", input)
	c.h.recordSpendFor(iam.UsageRecord{RequestID: "new-usage-during-review", UserID: c.silent.id, TeamID: c.team, OrganizationID: c.org, TS: c.now(), Cost: 201})
	c.run(c.finance.session, "approve", map[string]any{"id": id, "version": 1})
	if r := c.ticket(c.silent.session, id); r["state"] != "failed" || r["payload"].(map[string]any)["failure"] != "credit_personal_used" {
		t.Fatalf("未复核新增用量 %v", r)
	}
	if c.wallet(c.silent.session)["available"] != float64(299) {
		t.Fatal("改选失败不应影响原额度")
	}
}

// TestMonthlyCreditsTransferredApproval 完成一次提额后让同一员工再次申请，在通过首个节点后转出。
// 验证旧审批链接不可继续、冻结金额释放一次、已批准额度不回收且财务导出包含这笔来源。私有库销毁所有测试数据。
func TestMonthlyCreditsTransferredApproval(t *testing.T) {
	c := newCreditFixture(t)
	approvalGrant(t, c.cycleFixture, "Apply", []string{c.worker.id}, []string{c.team}, []string{"quota.request"})
	approvalGrant(t, c.cycleFixture, "Review", []string{c.finance.id, c.peer.id}, []string{c.team}, []string{"quota.review"})
	c.flow("increase", map[string]any{"name": "First", "mode": "single", "reviewers": []string{c.finance.id}}, map[string]any{"name": "Final", "mode": "single", "reviewers": []string{c.peer.id}})
	form := c.scopedPlan("Transfer", []string{c.worker.id}, "2027-02-05T04:00:00Z", false, false)
	c.advance("2027-01-22T04:00:00Z")
	input := map[string]any{"kind": "increase", "form": form, "amount": 200}
	id := c.run(c.worker.session, "submit", input)
	c.run(c.finance.session, "approve", map[string]any{"id": id, "version": 1})
	c.run(c.peer.session, "approve", map[string]any{"id": id, "version": 2})
	c.h.recordSpendFor(iam.UsageRecord{RequestID: "also-use-raise", UserID: c.worker.id, TeamID: c.team, OrganizationID: c.org, TS: c.now(), Cost: 560})
	path := "/monthly-forms/" + form + "/export?kind=usage&locale=en"
	rows := monthlyWorkbookData(t, c.h.ok("GET", path, c.admin, nil).body)
	if len(rows) != 1 || rows[0]["Recorded usage cost (USD)"] != "560" {
		t.Fatalf("提额消费未按方案导出 %v", rows)
	}
	other := c.run(c.worker.session, "submit", input)
	c.run(c.finance.session, "approve", map[string]any{"id": other, "version": 1})
	c.checkPool(c.team, 600, 700, 560)
	c.h.ok("POST", "/team/member_delete", c.admin, map[string]any{"team_id": c.team, "user_id": c.worker.id})
	c.h.ok("POST", "/team/member_add", c.admin, map[string]any{"team_id": c.peerTeam, "member": map[string]any{"user_email": c.worker.email, "role": "member"}})
	monthlyAssertError(t, c.h.do("POST", "/cycle-studio", c.peer.session, c.body("approve", map[string]any{"id": other, "version": 2})), 409, "monthly_conflict")
	c.checkPool(c.team, 800, 700, 560)
	if c.ticket(c.worker.session, other)["state"] != "transferred" || c.ticket(c.worker.session, id)["state"] != "applied" || c.wallet(c.worker.session)["available"] != float64(140) {
		t.Fatal("转岗应保留已发额度并取消跨节点旧单")
	}
}
