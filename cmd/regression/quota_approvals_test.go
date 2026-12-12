package regression

import (
	"fmt"
	"net/http"
	"strings"
	"testing"
)

// approvalFixture 组合真实 HTTP 周期夹具和显式业务角色；管理员身份不替代申请人或当前节点审批人。
type approvalFixture struct {
	*cycleFixture
	requestRole, reviewRole map[string]any
}

// approvalGrant 通过生产角色接口保存动作及团队范围、绑定成员；返回更新后的角色版本供撤权测试使用。
// 所有角色只属于本例私有 schema；harness 无论成功失败都删除 schema，不影响已有用户。
func approvalGrant(t *testing.T, f *cycleFixture, name string, users, teams, actions []string) map[string]any {
	t.Helper()
	grants := make([]any, 0, len(actions))
	for _, action := range actions {
		grants = append(grants, map[string]any{"action": action, "team_ids": teams})
	}
	role := f.h.ok(http.MethodPost, "/monthly-roles", f.admin, map[string]any{"organization_id": f.org, "name": name, "grants": grants}).json()["role"].(map[string]any)
	return f.h.ok(http.MethodPut, "/monthly-roles/"+strField(role, "id")+"/members", f.admin, map[string]any{"organization_id": f.org, "user_ids": users, "revision": role["revision"]}).json()["role"].(map[string]any)
}

// newApprovalFixture 建立每期 100/50 USD 的两名员工与明确授权的两位审批人、代理人；随后启用真实当前周期。
// 参数 t 为当前测试；固定日期仅影响业务周期，不改变真实认证时间，不启用任何外部凭据。
func newApprovalFixture(t *testing.T) *approvalFixture {
	t.Helper()
	f := &approvalFixture{cycleFixture: newCycleFixture(t)}
	f.requestRole = approvalGrant(t, f.cycleFixture, "Allowance applicants", []string{f.worker.id, f.silent.id}, []string{f.team}, []string{"quota.request"})
	f.reviewRole = approvalGrant(t, f.cycleFixture, "Design reviewers", []string{f.finance.id, f.peer.id, f.silent.id}, []string{f.team}, []string{"quota.review"})
	f.h.ok(http.MethodPut, "/budget-cycles", f.admin, f.input())
	f.setTime("2027-02-15T00:00:00Z")
	if err := f.h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	return f
}

// policyBody 返回首级必审、总额大于 200 USD 追加第二级的完整组织配置；自定义名称故意含中文，不能被翻译。
func (f *approvalFixture) policyBody(twoSteps bool) map[string]any {
	steps := []any{map[string]any{"id": "department", "name": "Department 原始名称", "metric": "total", "when": "always", "threshold": 0, "approver_type": "user", "approver_id": f.finance.id}}
	if twoSteps {
		steps = append(steps, map[string]any{"id": "final", "name": "Final approval", "metric": "total", "when": "gt", "threshold": 200, "approver_type": "user", "approver_id": f.peer.id})
	}
	return map[string]any{"organization_id": f.org, "enabled": true, "notifications_enabled": true, "revision": 0, "steps": steps}
}

// enablePolicy 使用真实 HTTP 保存规则并返回服务端快照；不直接插入配置或跳过权限检查。
func (f *approvalFixture) enablePolicy(twoSteps bool) map[string]any {
	return f.h.ok(http.MethodPut, "/quota-approvals/policy", f.admin, f.policyBody(twoSteps)).json()
}

// requestBody 从真实周期接口读取申请时版本，构造目标总额和幂等键；目标不隐式修改个人额度。
func (f *approvalFixture) requestBody(target float64, key string) map[string]any {
	p := f.period(f.worker.id, "2027-02-15T00:00:00Z")
	return map[string]any{"organization_id": f.org, "period_id": p["id"], "period_revision": p["revision"], "target_budget": target, "reason": "Keep original 中文 reason for this period.", "idempotency_key": key}
}

// createRequest 经普通员工会话提交自己的当期申请；返回服务器持久化结果，所有记录随夹具回收。
func (f *approvalFixture) createRequest(target float64, key string) map[string]any {
	return f.h.ok(http.MethodPost, "/quota-approvals/requests", f.worker.session, f.requestBody(target, key)).json()
}

// approvalRequestPath 生成已知申请的固定资源路由；只拼接服务端生成 ID，不接受任意外部路径。
func approvalRequestPath(request map[string]any) string {
	return "/quota-approvals/requests/" + strField(request, "id")
}

// decisionBody 绑定申请版本、组织与幂等键；审批理由是用户原文，后端不得根据界面语言修改。
func (f *approvalFixture) decisionBody(request map[string]any, decision, key string) map[string]any {
	return map[string]any{"organization_id": f.org, "revision": request["revision"], "decision": decision, "reason": "Reviewed 原始说明", "idempotency_key": key}
}

// decide 使用指定真实审批会话办理当前节点；最终返回 applied 或具体执行失败，不能把 HTTP 200 当作额度已生效。
func (f *approvalFixture) decide(request map[string]any, session, decision, key string) map[string]any {
	return f.h.ok(http.MethodPost, approvalRequestPath(request)+"/decision", session, f.decisionBody(request, decision, key)).json()
}

// approvalState 核对用户可见业务状态；失败输出整份脱敏测试对象，方便定位节点推进和生效问题。
func approvalState(t *testing.T, request map[string]any, expected string) {
	t.Helper()
	if request["status"] != expected {
		t.Fatalf("审批状态应为 %s，实际 %#v", expected, request)
	}
}

// TestQuotaApprovalsHTTPContract 验证默认关闭、完整输入、会话和组织隔离、申请重放及撤回契约。
// 前置真实员工及月度周期；所有写入走生产 HTTP，私有 schema 由 harness 清理。
func TestQuotaApprovalsHTTPContract(t *testing.T) {
	f := newApprovalFixture(t)
	h := f.h
	ctx := h.ok(http.MethodGet, "/quota-approvals/context?organization_id="+f.org, f.worker.session, nil).json()
	if ctx["enabled"] != false || ctx["can_request"] != false {
		t.Fatalf("未启用审批时不得允许申请: %#v", ctx)
	}
	monthlyAssertError(t, h.do(http.MethodPost, "/quota-approvals/requests", f.worker.session, f.requestBody(125, "disabled")), 409, "quota_approval_disabled")
	for _, field := range []string{"enabled", "notifications_enabled", "steps"} {
		for _, null := range []bool{false, true} {
			body := f.policyBody(false)
			if null {
				body[field] = nil
			} else {
				delete(body, field)
			}
			response := h.do(http.MethodPut, "/quota-approvals/policy", f.admin, body)
			monthlyAssertError(t, response, 400, "monthly_invalid")
			if !strings.Contains(response.text(), field) {
				t.Fatalf("遗漏字段没有明确定位 %s: %s", field, response.describe())
			}
		}
	}
	f.enablePolicy(false)
	key := h.keyFor(t, f.worker.session, f.team, "approval-api-key")
	for _, token := range []string{f.outsider.session, key} {
		monthlyAssertError(t, h.do(http.MethodGet, "/quota-approvals/context?organization_id="+f.org, token, nil), 403, "monthly_forbidden")
	}
	for _, field := range []string{"target_budget", "period_revision", "reason", "idempotency_key"} {
		body := f.requestBody(125, "missing")
		delete(body, field)
		response := h.do(http.MethodPost, "/quota-approvals/requests", f.worker.session, body)
		monthlyAssertError(t, response, 400, "monthly_invalid")
		if !strings.Contains(response.text(), field) {
			t.Fatalf("申请字段错误缺少定位 %s: %s", field, response.describe())
		}
	}
	body := f.requestBody(125, "submit-once")
	first := h.ok(http.MethodPost, "/quota-approvals/requests", f.worker.session, body).json()
	second := h.ok(http.MethodPost, "/quota-approvals/requests", f.worker.session, body).json()
	if first["id"] != second["id"] {
		t.Fatal("同一申请重放创建了重复记录")
	}
	approvalState(t, first, "pending")
	body["target_budget"] = 126
	monthlyAssertError(t, h.do(http.MethodPost, "/quota-approvals/requests", f.worker.session, body), 409, "quota_approval_conflict")
	monthlyAssertError(t, h.do(http.MethodPost, "/quota-approvals/requests", f.worker.session, f.requestBody(130, "second-open")), 409, "quota_approval_pending")
	monthlyAssertError(t, h.do(http.MethodGet, approvalRequestPath(first)+"?organization_id="+f.org, f.outsider.session, nil), 403, "monthly_forbidden")
	if len(listField(h.ok(http.MethodGet, "/quota-approvals/requests?organization_id="+f.org+"&view=mine", f.silent.session, nil).json(), "requests")) != 0 {
		t.Fatal("我的申请泄露了同团队他人的申请")
	}
	command := map[string]any{"organization_id": f.org, "revision": first["revision"], "idempotency_key": "withdraw-once", "reason": "No longer needed 中文"}
	withdrawn := h.ok(http.MethodPost, approvalRequestPath(first)+"/withdraw", f.worker.session, command).json()
	approvalState(t, withdrawn, "withdrawn")
	h.ok(http.MethodPost, approvalRequestPath(first)+"/withdraw", f.worker.session, command)
	if p := f.period(f.worker.id, "2027-02-15T00:00:00Z"); p["total_budget"] != float64(100) {
		t.Fatalf("撤回改变了额度: %#v", p)
	}
}

// TestQuotaApprovalsThresholdSequential 验证大于门槛的两侧及相等值、顺序办理和最终生效幂等。
// 前置 100 USD 当前周期，>200 才追加最终审批；高额场景还经普通和 SSE 真实计费并核对下期临调失效。
func TestQuotaApprovalsThresholdSequential(t *testing.T) {
	for _, target := range []float64{199, 200, 201} {
		t.Run(fmt.Sprintf("target=%.0f", target), func(t *testing.T) {
			f := newApprovalFixture(t)
			f.enablePolicy(true)
			r := f.createRequest(target, "threshold")
			wantSteps := 1
			if target > 200 {
				wantSteps = 2
			}
			if len(listField(r, "steps")) != wantSteps {
				t.Fatalf("总额度门槛错误: target=%.0f request=%#v", target, r)
			}
			// 平台管理员也不能越过指定审批人直接批准。
			monthlyAssertError(t, f.h.do(http.MethodPost, approvalRequestPath(r)+"/decision", f.admin, f.decisionBody(r, "approve", "unassigned")), 403, "monthly_forbidden")
			r = f.decide(r, f.finance.session, "approve", "department")
			if wantSteps == 2 {
				approvalState(t, r, "pending")
				if p := f.period(f.worker.id, "2027-02-15T00:00:00Z"); p["total_budget"] != float64(100) {
					t.Fatal("未完成必要审批就提前增额")
				}
				body := f.decisionBody(r, "approve", "final")
				r = f.h.ok(http.MethodPost, approvalRequestPath(r)+"/decision", f.peer.session, body).json()
				f.h.ok(http.MethodPost, approvalRequestPath(r)+"/decision", f.peer.session, body)
			}
			approvalState(t, r, "applied")
			period := f.period(f.worker.id, "2027-02-15T00:00:00Z")
			if period["total_budget"] != target || period["adjustment"] != target-100 {
				t.Fatalf("已生效目标额度未写入周期: %#v", period)
			}
			var adjustments int64
			_, err := f.h.db.Engine.SQL(`SELECT count(*) FROM budget_cycle_adjustments WHERE period_id=?`, period["id"]).Get(&adjustments)
			if err != nil || adjustments != 1 {
				t.Fatalf("审批必须只入账一次: count=%d err=%v", adjustments, err)
			}
			if target != 201 {
				return
			}
			key := f.h.keyFor(t, f.worker.session, f.team, "approval-use")
			for _, stream := range []bool{false, true} {
				body := chatRequest("monthly-forms-chat", "Use the approved allowance in the current period.")
				body["stream"] = stream
				response := f.h.ok(http.MethodPost, "/v1/chat/completions", key, body)
				if stream && !strings.Contains(response.text(), "[DONE]") {
					t.Fatal("SSE没有完整终态")
				}
			}
			f.h.flushSpend()
			period = f.period(f.worker.id, "2027-02-15T00:00:00Z")
			if period["requests"] != float64(2) || !nearlyEqual(period["spend"].(float64), 2*expectedCost()) {
				t.Fatalf("审批后真实调用扣费不符: %#v", period)
			}
			f.setTime("2027-03-15T00:00:00Z")
			if err := f.h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
				t.Fatal(err)
			}
			if next := f.period(f.worker.id, "2027-03-15T00:00:00Z"); next["total_budget"] != float64(100) || next["adjustment"] != float64(0) {
				t.Fatalf("审批临时额度跨期延续: %#v", next)
			}
		})
	}
}

// TestQuotaApprovalsFailureRetryAndNotifications 验证上级容量不足时审批结果与执行失败分离，补足容量后授权重试且不会重复入账。
// 通知通过真实 outbox 扫描和本人消息接口读取，不把消息投递作为业务成功条件；测试资源由独立 schema 回收。
func TestQuotaApprovalsFailureRetryAndNotifications(t *testing.T) {
	f := newApprovalFixture(t)
	f.enablePolicy(false)
	f.h.setTeamBudget(t, f.admin, f.team, 150)
	r := f.createRequest(125, "capacity")
	if err := f.h.db.ScanQuotaApprovalNotifications(t.Context()); err != nil {
		t.Fatal(err)
	}
	items := listField(f.h.ok(http.MethodGet, "/notifications", f.finance.session, nil).json(), "items")
	if len(items) != 1 || !strings.Contains(fmt.Sprint(items), strField(r, "id")) {
		t.Fatalf("审批待办通知缺失: %#v", items)
	}
	r = f.decide(r, f.finance.session, "approve", "approve-capacity")
	approvalState(t, r, "execution_failed")
	if r["failure_code"] != "budget_cycle_allocation" {
		t.Fatalf("额度不足没有明确原因: %#v", r)
	}
	if p := f.period(f.worker.id, "2027-02-15T00:00:00Z"); p["total_budget"] != float64(100) {
		t.Fatal("失败审批留下部分预算写入")
	}
	command := map[string]any{"organization_id": f.org, "revision": r["revision"], "idempotency_key": "retry-capacity", "reason": "Parent capacity was explicitly increased."}
	monthlyAssertError(t, f.h.do(http.MethodPost, approvalRequestPath(r)+"/retry", f.worker.session, command), 403, "quota_approval_self_review")
	f.h.setTeamBudget(t, f.admin, f.team, 175)
	r = f.h.ok(http.MethodPost, approvalRequestPath(r)+"/retry", f.finance.session, command).json()
	approvalState(t, r, "applied")
	f.h.ok(http.MethodPost, approvalRequestPath(r)+"/retry", f.finance.session, command)
	if p := f.period(f.worker.id, "2027-02-15T00:00:00Z"); p["total_budget"] != float64(125) {
		t.Fatalf("授权重试未正确生效: %#v", p)
	}
	for range 2 {
		if err := f.h.db.ScanQuotaApprovalNotifications(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	items = listField(f.h.ok(http.MethodGet, "/notifications", f.worker.session, nil).json(), "items")
	applied := 0
	for _, item := range items {
		data, _ := item["data"].(map[string]any)
		if data["request_id"] == r["id"] && data["event"] == "applied" {
			applied++
		}
		if _, found := data["reason"]; found {
			t.Fatal("站内通知保存了不必要的申请正文")
		}
	}
	if applied != 1 {
		t.Fatalf("结果通知应幂等投递一次，实际=%d items=%#v", applied, items)
	}
}

// delegationBody 构造有限期、仅原团队的直接代理，不给予组织级或链式代理权限；供真实配置接口使用。
func (f *approvalFixture) delegationBody() map[string]any {
	return map[string]any{"organization_id": f.org, "principal_id": f.finance.id, "delegate_id": f.silent.id, "team_ids": []string{f.team}, "starts_at": "2027-02-14T00:00:00Z", "ends_at": "2027-02-16T00:00:00Z", "enabled": true, "revision": 0}
}

// TestQuotaApprovalsDelegationReassignment 验证代理只在有效范围内办理、真实操作人留痕，以及管理员带原因改派当前节点。
// 所有候选都使用明确 review 授权，审批记录保留原负责人和代理身份；每个子用例独立清理 schema。
func TestQuotaApprovalsDelegationReassignment(t *testing.T) {
	for _, mode := range []string{"active", "expired", "revoked", "reassigned"} {
		t.Run(mode, func(t *testing.T) {
			f := newApprovalFixture(t)
			f.enablePolicy(false)
			delegation := f.h.ok(http.MethodPost, "/quota-approvals/delegations", f.admin, f.delegationBody()).json()
			r := f.createRequest(125, "delegation")
			if mode == "expired" {
				f.setTime("2027-02-17T00:00:00Z")
			}
			if mode == "revoked" {
				f.h.ok(http.MethodPut, "/monthly-roles/"+strField(f.reviewRole, "id")+"/members", f.admin, map[string]any{"organization_id": f.org, "user_ids": []string{f.finance.id, f.peer.id}, "revision": f.reviewRole["revision"]})
			}
			if mode == "expired" || mode == "revoked" {
				monthlyAssertError(t, f.h.do(http.MethodPost, approvalRequestPath(r)+"/decision", f.silent.session, f.decisionBody(r, "approve", mode)), 403, "monthly_forbidden")
				return
			}
			if mode == "reassigned" {
				command := map[string]any{"organization_id": f.org, "revision": r["revision"], "idempotency_key": "reassign", "reason": "Explicit alternate reviewer.", "approver_id": f.peer.id}
				r = f.h.ok(http.MethodPost, approvalRequestPath(r)+"/reassign", f.admin, command).json()
				monthlyAssertError(t, f.h.do(http.MethodPost, approvalRequestPath(r)+"/decision", f.finance.session, f.decisionBody(r, "approve", "old-reviewer")), 403, "monthly_forbidden")
				r = f.decide(r, f.peer.session, "approve", "new-reviewer")
				if !strings.Contains(fmt.Sprint(r["history"]), "reassign") {
					t.Fatalf("改派缺少审计事件: %#v", r)
				}
			} else {
				r = f.decide(r, f.silent.session, "approve", "delegate-approve")
				step := listField(r, "steps")[0]
				if step["acted_by"] != f.silent.id || step["approver_id"] != f.finance.id || step["delegation_id"] != delegation["id"] {
					t.Fatalf("代理审批身份留痕错误: %#v", step)
				}
			}
			approvalState(t, r, "applied")
		})
	}
}

// TestQuotaApprovalsExpiryStaleAndSelfReview 验证跨期和人工调额后不能覆盖当前额度，自审批也不因角色有效而放行。
// 过期与版本冲突不写调整，原始目标和规则快照保留；harness 清理全部临时数据。
func TestQuotaApprovalsExpiryStaleAndSelfReview(t *testing.T) {
	for _, mode := range []string{"expired", "stale", "self", "rejected"} {
		t.Run(mode, func(t *testing.T) {
			f := newApprovalFixture(t)
			policy := f.policyBody(false)
			if mode == "self" {
				approvalGrant(t, f.cycleFixture, "Self reviewer still prohibited", []string{f.worker.id}, []string{f.team}, []string{"quota.review"})
				policy["steps"].([]any)[0].(map[string]any)["approver_id"] = f.worker.id
			}
			f.h.ok(http.MethodPut, "/quota-approvals/policy", f.admin, policy)
			if mode == "self" {
				monthlyAssertError(t, f.h.do(http.MethodPost, "/quota-approvals/requests", f.worker.session, f.requestBody(125, "self")), 403, "quota_approval_self_review")
				return
			}
			r := f.createRequest(125, mode)
			if mode == "rejected" {
				r = f.decide(r, f.finance.session, "reject", "reject")
				approvalState(t, r, "rejected")
				if p := f.period(f.worker.id, "2027-02-15T00:00:00Z"); p["total_budget"] != float64(100) {
					t.Fatal("驳回改变了额度")
				}
				return
			}
			if mode == "expired" {
				f.setTime("2027-03-15T00:00:00Z")
				if err := f.h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
					t.Fatal(err)
				}
			} else {
				p := f.period(f.worker.id, "2027-02-15T00:00:00Z")
				f.h.ok(http.MethodPost, "/budget-cycles/periods/"+strField(p, "id")+"/adjustments", f.admin, map[string]any{"organization_id": f.org, "revision": p["revision"], "amount": 10, "reason": "Explicit manual adjustment.", "idempotency_key": "manual"})
			}
			response := f.h.do(http.MethodPost, approvalRequestPath(r)+"/decision", f.finance.session, f.decisionBody(r, "approve", "decision-"+mode))
			// 业务执行失败允许以明确状态返回，前置过期校验则以 409 返回；两者均不得增加任何额度。
			if response.status == 200 {
				result := response.json()
				if result["status"] != "execution_failed" && result["status"] != "expired" {
					t.Fatalf("失效申请被执行: %#v", result)
				}
			} else {
				monthlyAssertError(t, response, 409, "quota_approval_"+mode)
			}
			start, expected := "2027-02-15T00:00:00Z", float64(110)
			if mode == "expired" {
				start, expected = "2027-03-15T00:00:00Z", 100
			}
			if p := f.period(f.worker.id, start); p["total_budget"] != expected {
				t.Fatalf("失效申请覆盖了最新额度: %#v", p)
			}
		})
	}
}

// TestQuotaApprovalsPaginationIsolation 经真实创建/撤回积累超过一页历史，验证固定页大小、无重无漏和游标隔离。
// 101 条记录只在私有 schema 内产生；未知、跨组织或重复游标明确拒绝，所有历史由 harness 清理。
func TestQuotaApprovalsPaginationIsolation(t *testing.T) {
	f := newApprovalFixture(t)
	f.enablePolicy(false)
	want := map[string]bool{}
	for i := range 101 {
		r := f.createRequest(125, fmt.Sprintf("page-create-%d", i))
		want[strField(r, "id")] = true
		f.h.ok(http.MethodPost, approvalRequestPath(r)+"/withdraw", f.worker.session, map[string]any{"organization_id": f.org, "revision": r["revision"], "idempotency_key": fmt.Sprintf("page-withdraw-%d", i), "reason": "Retain immutable history for pagination."})
	}
	path := "/quota-approvals/requests?organization_id=" + f.org + "&view=mine"
	first := f.h.ok(http.MethodGet, path, f.worker.session, nil).json()
	rows := listField(first, "requests")
	if len(rows) != 100 || strField(first, "next_cursor") == "" {
		t.Fatalf("历史第一页缺少边界或续页游标: rows=%d cursor=%v", len(rows), first["next_cursor"])
	}
	cursor := strField(first, "next_cursor")
	second := f.h.ok(http.MethodGet, path+"&before="+cursor, f.worker.session, nil).json()
	tail := listField(second, "requests")
	if len(tail) != 1 || strField(second, "next_cursor") != "" {
		t.Fatalf("历史末页错误: %#v", second)
	}
	for _, row := range append(rows, tail...) {
		id := strField(row, "id")
		if !want[id] {
			t.Fatalf("分页出现重复或未知申请: %s", id)
		}
		delete(want, id)
	}
	if len(want) != 0 {
		t.Fatalf("分页漏掉历史申请: %d", len(want))
	}
	for _, route := range []string{
		path + "&before=missing-request",
		path + "&before=" + cursor + "&before=" + cursor,
		"/quota-approvals/requests?organization_id=" + f.foreignOrg + "&view=managed&before=" + cursor,
	} {
		response := f.h.do(http.MethodGet, route, f.admin, nil)
		if strings.Count(route, "before=") > 1 {
			monthlyAssertError(t, response, 400, "monthly_invalid")
		} else {
			monthlyAssertError(t, response, 404, "monthly_not_found")
		}
		failure := response.json()["error"].(map[string]any)
		if failure["param"] != "before" && failure["param"] != "request_id" {
			t.Fatalf("游标错误没有明确字段: %s", response.describe())
		}
	}
}

// TestQuotaApprovalsNotificationVisibility 在真实 HTTP 和 PostgreSQL 夹具中为在岗审批人生成一条未读待办。
// t 所属独立 schema 会在用例结束清理。离开和停用时历史 ID 不得读写，恢复后可读原消息并正常审批。
func TestQuotaApprovalsNotificationVisibility(t *testing.T) {
	f := newApprovalFixture(t)
	f.enablePolicy(false)
	req := f.createRequest(125, "scope")
	if err := f.h.db.ScanQuotaApprovalNotifications(t.Context()); err != nil {
		t.Fatal(err)
	}
	reviewer := f.finance.session
	const inbox = "/notifications?type=quota_approval"
	items := listField(f.h.ok(http.MethodGet, inbox, reviewer, nil).json(), "items")
	if len(items) != 1 || strField(items[0], "id") == "" || items[0]["read"] != false {
		t.Fatalf("审批人未收到初始未读提醒：%#v", items)
	}
	id := strField(items[0], "id")
	mark := map[string]any{"id": id}
	// revoked 检查失去组织资格后所有列表与角标均不可见，且原消息 ID 无法越权修改。申请详情由独立权限检查拒绝。
	revoked := func() {
		t.Helper()
		for _, route := range []string{"/notifications", inbox} {
			result := f.h.ok(http.MethodGet, route, reviewer, nil).json()
			if len(listField(result, "items")) != 0 || result["total"] != float64(0) {
				t.Fatalf("%s 撤权后仍暴露审批提醒：%#v", route, result)
			}
		}
		if got := f.h.ok(http.MethodGet, "/notifications/unread", reviewer, nil).json()["count"]; got != float64(0) {
			t.Fatalf("撤权后角标仍泄露审批提醒：%v", got)
		}
		if r := f.h.do(http.MethodPost, "/notifications/read", reviewer, mark); r.status != http.StatusNotFound {
			t.Fatalf("撤权后旧消息仍能操作，HTTP %d", r.status)
		}
		monthlyAssertError(t, f.h.do(http.MethodGet, approvalRequestPath(req)+"?organization_id="+f.org, reviewer, nil), http.StatusForbidden, "monthly_forbidden")
	}
	// restored 确认授权恢复后能读取原始未读消息。既不额外投递，也不被撤权期间的越权写入影响。
	restored := func() {
		t.Helper()
		page := f.h.ok(http.MethodGet, inbox, reviewer, nil).json()
		rows := listField(page, "items")
		if page["total"] != float64(1) || len(rows) != 1 || strField(rows[0], "id") != id || rows[0]["read"] != false {
			t.Fatalf("恢复后未保留同一条未读提醒：%#v", page)
		}
		if got := f.h.ok(http.MethodGet, "/notifications/unread", reviewer, nil).json()["count"]; got != float64(1) {
			t.Fatalf("恢复后角标错误：%v", got)
		}
	}
	f.h.ok(http.MethodPost, "/team/member_delete", f.admin, map[string]any{"team_id": f.peerTeam, "user_id": f.finance.id})
	revoked()
	f.h.ok(http.MethodPost, "/team/member_add", f.admin, map[string]any{"team_id": f.peerTeam, "member": map[string]any{"user_email": f.finance.email, "role": "member"}})
	restored()
	f.h.ok(http.MethodPatch, "/organization/update", f.admin, map[string]any{"organization_id": f.org, "status": "blocked"})
	revoked()
	f.h.ok(http.MethodPatch, "/organization/update", f.admin, map[string]any{"organization_id": f.org, "status": "active"})
	restored()
	for range 2 {
		f.h.ok(http.MethodPost, "/notifications/read", reviewer, mark)
	}
	if got := f.h.ok(http.MethodGet, "/notifications/unread", reviewer, nil).json()["count"]; got != float64(0) {
		t.Fatalf("恢复后重复标记未清除角标：%v", got)
	}
	approvalState(t, f.decide(req, reviewer, "approve", "rejoin"), "applied")
}
