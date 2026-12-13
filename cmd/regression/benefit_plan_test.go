package regression

import (
	"github.com/sunqirui1987/xhub/internal/iam"
	"strings"
	"testing"
	"time"
)

// benefitFixture 创建已截止联动方案、两个成员和真实策略，为跨月及权限场景返回 HTTP 路径，全部由隔离库回收。
func benefitFixture(t *testing.T) (*cycleFixture, string) {
	t.Helper()
	f := newCycleFixture(t)
	f.h.ok("PUT", "/budget-cycles", f.admin, f.input())
	body := monthlyFormBody(f.org, true)
	body["linked"] = true
	body["month"] = "2027-02"
	body["timezone"] = "UTC"
	body["team_ids"] = []string{f.team}
	body["user_ids"] = []string{f.worker.id, f.silent.id}
	body["period_start"] = "2027-02-15T00:00:00Z"
	body["period_end"] = "2027-03-15T00:00:00Z"
	body["opens_at"] = "2026-01-01T00:00:00Z"
	body["closes_at"] = "2026-02-01T00:00:00Z"
	body["options"] = append(body["options"].([]any), map[string]any{"id": "mixed", "label": "Mixed", "amount_usd": 500, "reimbursement_usd": 20})
	id, _ := monthlyCreatePublished(t, f.monthlyFixture, body)
	return f, "/monthly-forms/" + id
}

// benefitRows 只读取当前会话可访问的行，按成员编号索引，供后续构造旧版本与新版本请求，测试结束清理租户。
func benefitRows(f *cycleFixture, path, session string) map[string]map[string]any {
	rows := listField(f.h.ok("GET", path+"/benefits", session, nil).json(), "rows")
	result := map[string]map[string]any{}
	for _, r := range rows {
		result[strField(r, "user_id")] = r
	}
	return result
}

// benefitCommand 使用真实预览凭据拼装申请或批量复核命令；不提交，不需要额外清理。
func benefitCommand(rows map[string]map[string]any, action, option string, ids ...string) map[string]any {
	versions := map[string]any{}
	for _, id := range ids {
		versions[id] = rows[id]["version"]
	}
	return map[string]any{"action": action, "versions": versions, "reason": "Reviewed with finance", "option": option}
}

// TestMonthlyFormsBenefitConfirmAndChange 验证默认确认、补录重审、权限、幂等、跨月、审批和真实账务。
// 隔离库内录入已结算消费，拒绝冲销历史，导出实际方案及原申报，harness 清理所有账号和报表。
func TestMonthlyFormsBenefitConfirmAndChange(t *testing.T) {
	f, path := benefitFixture(t)
	h := f.h
	api := path + "/benefits"
	worker, silent := f.worker.id, f.silent.id
	if len(benefitRows(f, path, f.worker.session)) != 1 {
		t.Fatal("员工看到他人名单")
	}
	monthlyAssertError(t, h.do("GET", api, f.outsider.session, nil), 403, "monthly_forbidden")
	rows := benefitRows(f, path, f.admin)
	if rows[worker]["source"] != "unfilled" || rows[silent]["override"] != true {
		t.Fatalf("默认与个人例外未区分 %v", rows)
	}
	first := benefitCommand(rows, "confirm", "", worker, silent)
	monthlyAssertError(t, h.do("POST", api, f.worker.session, first), 403, "monthly_forbidden")
	h.ok("POST", api, f.admin, first)
	monthlyAssertError(t, h.do("POST", api, f.admin, first), 409, "monthly_conflict")
	h.ok("PUT", path+"/entries/"+worker, f.admin, map[string]any{"option_id": "mixed", "revision": 0, "reason": "Missed the cutoff"})
	rows = benefitRows(f, path, f.admin)
	if rows[worker]["state"] != "review" || rows[silent]["state"] != "scheduled" {
		t.Fatalf("补录使其他人的确认失效 %v", rows)
	}
	h.ok("POST", api, f.admin, benefitCommand(rows, "confirm", "", worker))
	f.setTime("2027-02-15T00:00:00Z")
	for range 2 {
		if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
			t.Fatal(err)
		}
	}
	p := f.period(worker, "2027-02-15T00:00:00Z")
	if p["base_budget"] != float64(500) || f.period(silent, "2027-02-15T00:00:00Z")["base_budget"] != float64(1000) {
		t.Fatalf("报销算入网关或重复发放 %v", p)
	}
	h.ok("POST", "/budget-cycles/periods/"+strField(p, "id")+"/adjustments", f.admin, map[string]any{"organization_id": f.org, "amount": 100, "reason": "Temporary", "idempotency_key": "test-benefit-extra", "revision": p["revision"]})
	h.recordSpendFor(iam.UsageRecord{RequestID: "benefit-before-change", UserID: worker, TeamID: f.team, OrganizationID: f.org, TS: f.now(), Cost: 300})
	rows = benefitRows(f, path, f.worker.session)
	if rows[worker]["state"] != "applied" || rows[worker]["balance"] != float64(300) {
		t.Fatalf("生效或余额错误 %v", rows)
	}
	h.ok("POST", api, f.worker.session, benefitCommand(rows, "request", "reimbursement", worker))
	rows = benefitRows(f, path, f.admin)
	if rows[worker]["state"] != "exception" || rows[worker]["balance"] != float64(-200) {
		t.Fatalf("降额应提示例外 %v", rows)
	}
	monthlyAssertError(t, h.do("POST", api, f.admin, benefitCommand(rows, "confirm", "", worker)), 400, "budget_cycle_allocation")
	h.ok("POST", api, f.admin, benefitCommand(rows, "reject", "", worker))
	h.ok("POST", api, f.worker.session, benefitCommand(benefitRows(f, path, f.worker.session), "request", "gateway", worker))
	cmd := benefitCommand(benefitRows(f, path, f.admin), "confirm", "", worker)
	h.ok("POST", api, f.admin, cmd)
	monthlyAssertError(t, h.do("POST", api, f.admin, cmd), 409, "monthly_conflict")
	u, err := h.db.GetUser(t.Context(), worker)
	if err != nil || u.Spend != 300 || u.MaxBudget == nil || *u.MaxBudget != 1100 {
		t.Fatalf("换档后消费或临时额丢失 %+v %v", u, err)
	}
	h.ok("PUT", path+"/entries/"+worker, f.admin, map[string]any{"option_id": "mixed", "revision": 2, "reason": "Correction only"})
	for _, kind := range []string{"choices", "usage"} {
		text := monthlyWorkbookText(t, h.ok("GET", path+"/export?kind="+kind+"&locale=en", f.admin, nil).body)
		for _, want := range []string{"Applied plan", "Mixed", "Company gateway", "20"} {
			if !strings.Contains(text, want) {
				t.Fatalf("导出缺少实际或申报字段 %s: %s", want, text)
			}
		}
	}
	f.setTime("2027-03-15T00:00:00Z")
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	if f.period(worker, "2027-03-15T00:00:00Z")["base_budget"] != float64(100) {
		t.Fatal("上月福利污染下期")
	}
	monthlyAssertError(t, h.do("POST", api, f.admin, benefitCommand(benefitRows(f, path, f.admin), "confirm", "", worker)), 409, "monthly_conflict")
}

// TestBudgetCycleBridgeStartsOnlySelected 验证首次过渡只写选定且无消费的账号，重试、越权与下月衔接均基于真实数据库；夹具自动清理。
func TestBudgetCycleBridgeStartsOnlySelected(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	h.ok("PUT", "/budget-cycles", f.admin, f.input())
	path := "/budget-cycles/bridge"
	b := map[string]any{"organization_id": f.org, "revision": 1, "user_ids": []string{f.worker.id}}
	if h.do("POST", path, f.worker.session, b).status == 200 {
		t.Fatal("员工可提前发额")
	}
	preview := h.ok("POST", path, f.admin, b).json()
	if len(listField(preview, "periods")) != 1 || len(f.periods(f.admin)) != 0 || len(listField(preview, "capacity")) != 2 {
		t.Fatalf("预览越界 %v", preview)
	}
	b["token"] = preview["token"]
	b["reason"] = "First cycle"
	h.ok("POST", path, f.admin, b)
	if len(f.periods(f.admin)) != 1 || f.period(f.worker.id, "2027-01-20T12:00:00Z")["total_budget"] != float64(100) {
		t.Fatal("过渡期发放错误")
	}
	monthlyAssertError(t, h.do("POST", path, f.admin, b), 409, "budget_cycle_conflict")
	f.setTime("2027-02-15T00:00:00Z")
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	if len(f.periods(f.admin)) != 3 {
		t.Fatal("次月应建立完整两人周期")
	}
}

// TestMonthlyFormsLifecycleChanges 验证发布后撤回、重新发布、作废、提前截止和留痕原因；真实路由写入，由测试库清理。
func TestMonthlyFormsLifecycleChanges(t *testing.T) {
	f := newMonthlyFixture(t)
	h := f.h
	b := monthlyFormBody(f.org, false)
	b["opens_at"] = time.Now().UTC().Add(time.Minute)
	id, p := monthlyCreatePublished(t, f, b)
	path := "/monthly-forms/" + id
	cmd := map[string]any{"action": "withdraw", "revision": p["revision"], "reason": ""}
	monthlyAssertError(t, h.do("POST", path+"/lifecycle", f.admin, cmd), 400, "monthly_invalid")
	cmd["reason"] = "Wrong scope"
	draft := h.ok("POST", path+"/lifecycle", f.admin, cmd).json()["form"].(map[string]any)
	if draft["status"] != "draft" {
		t.Fatalf("撤回未还原草稿 %v", draft)
	}
	p = h.ok("POST", path+"/publish", f.admin, map[string]any{"revision": draft["revision"]}).json()["form"].(map[string]any)
	cmd["action"] = "void"
	cmd["revision"] = p["revision"]
	h.ok("POST", path+"/lifecycle", f.admin, cmd)
	monthlyAssertError(t, h.do("GET", path+"/export?kind=choices", f.admin, nil), 409, "monthly_not_open")
	id, p = monthlyCreatePublished(t, f, monthlyFormBody(f.org, false))
	path = "/monthly-forms/" + id
	h.ok("PUT", path+"/response", f.worker.session, map[string]any{"option_id": "gateway", "revision": 0})
	cmd["action"] = "close"
	cmd["revision"] = p["revision"]
	h.ok("POST", path+"/lifecycle", f.admin, cmd)
	monthlyAssertError(t, h.do("PUT", path+"/response", f.worker.session, map[string]any{"option_id": "reimbursement", "revision": 1}), 409, "monthly_closed")
}

// TestBudgetCycleTeamLimitRequiresParent 验证团队管理员只能申请、所属组织管理员单独决策，只有一次生效，测试后回收整个租户。
func TestBudgetCycleTeamLimitRequiresParent(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	if err := h.db.SetMemberRole(t.Context(), iam.Actor{Kind: "session", ID: f.worker.id}, f.team, f.worker.id, iam.TeamAdmin); err != nil {
		t.Fatal(err)
	}
	h.ok("POST", "/team/update", f.admin, map[string]any{"team_id": f.team, "max_budget": 800})
	path := "/budget-cycles/team-limits"
	b := map[string]any{"organization_id": f.org, "team_id": f.team, "action": "request", "target": 1000, "reason": "One extra member"}
	monthlyAssertError(t, h.do("POST", path, f.silent.session, b), 403, "monthly_forbidden")
	response := h.ok("POST", path, f.worker.session, b).json()
	monthlyAssertError(t, h.do("POST", path, f.worker.session, b), 409, "monthly_conflict")
	b["action"] = "approve"
	b["id"] = response["id"]
	if h.do("POST", path, f.worker.session, b).status == 200 {
		t.Fatal("团队申请人可自批")
	}
	h.ok("POST", path, f.admin, b)
	monthlyAssertError(t, h.do("POST", path, f.admin, b), 409, "monthly_conflict")
	team, err := h.db.GetTeam(t.Context(), f.team)
	if err != nil || team.MaxBudget == nil || *team.MaxBudget != 1000 {
		t.Fatalf("上限不正确 %+v %v", team, err)
	}
}
