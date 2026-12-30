package regression

import (
	"testing"
	"time"
)

// TestPlanDirectWindow 以无排期的组织从真实接口创建方案，检查未授权、倒序、事务回滚及同日起点独立发布。
// 仅使用夹具内可控时钟、两名员工和测试选项，结束后由 harness 销毁隔离数据库。
func TestPlanDirectWindow(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	plan := strField(h.ok("POST", "/cycle-studio", f.admin, map[string]any{"organization_id": f.org, "action": "template", "kind": "plan", "receipt": "plan-direct-template", "name": "Allowance", "spec": map[string]any{"default": "A", "options": []any{map[string]any{"id": "A", "label": "Default", "amount_usd": 500, "pool_usd": 1500}, map[string]any{"id": "B", "label": "None", "amount_usd": 0, "pool_usd": 0}}}}).json(), "id")
	b := monthlyFormBody(f.org, false)
	b["studio"], b["direct_window"], b["plan_id"] = true, true, plan
	b["team_ids"], b["user_ids"] = []string{f.team}, []string{f.worker.id}
	b["opens_at"], b["closes_at"] = "2027-01-20T00:00:00Z", "2027-02-01T04:00:00Z"
	b["month"], b["period_start"], b["period_end"] = "2027-02", b["closes_at"], b["closes_at"]
	if code := h.do("POST", "/monthly-forms", f.admin, b).status; code != 400 {
		t.Fatalf("空区间应被拒绝，得到 %d", code)
	}
	b["period_end"] = "2027-02-14T04:00:00Z"
	if code := h.do("POST", "/monthly-forms", f.worker.session, b).status; code != 403 {
		t.Fatalf("普通员工不应能创建排期，得到 %d", code)
	}
	b["approvals"] = map[string]any{"increase": map[string]any{"template": "missing"}}
	if code := h.do("POST", "/monthly-forms", f.admin, b).status; code < 400 || code >= 500 {
		t.Fatalf("失效审批模板未拒绝，得到 %d", code)
	}
	delete(b, "approvals")
	for _, table := range []string{"budget_cycle_windows", "budget_cycle_policies", "monthly_forms"} {
		n, err := h.db.Engine.Table(table).Where("organization_id=?", f.org).Count()
		if err != nil || n != 0 {
			t.Fatalf("失败时 %s 未回滚 %d %v", table, n, err)
		}
	}
	for _, end := range []string{"2027-02-14T04:00:00Z", "2027-02-28T04:00:00Z"} {
		b["period_end"] = end
		draft := h.ok("POST", "/monthly-forms", f.admin, b).json()["form"].(map[string]any)
		actual, err := time.Parse(time.RFC3339, strField(draft, "period_end"))
		if err != nil || draft["linked"] != true || draft["status"] != "draft" || actual.UTC().Format(time.RFC3339) != end {
			t.Fatalf("保存后草稿状态或到期时间错误 %v", draft)
		}
		id := strField(draft, "id")
		h.ok("POST", "/monthly-forms/"+id+"/publish", f.admin, map[string]any{"revision": draft["revision"]})
	}
	n, err := h.db.Engine.Table("budget_cycle_windows").Where("organization_id=? AND NOT is_preset", f.org).Count()
	if err != nil || n != 2 {
		t.Fatalf("两个直接指定的日期应独立保存为非模板记录 %d %v", n, err)
	}
}
