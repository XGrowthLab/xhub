package regression

import (
	"github.com/sunqirui1987/xhub/internal/iam"
	"testing"
	"time"
)

// TestBudgetCycleStudioPoolPolicy 在隔离组织实际切换累计、固定和按方案汇总三种来源，验证越权、行版本、旧入口保护、迟到消费及恢复；harness 删除测试库。
func TestBudgetCycleStudioPoolPolicy(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	h.ok("POST", "/team/update", f.admin, map[string]any{"team_id": f.team, "max_budget": 1200})
	h.ok("PUT", "/budget-cycles", f.admin, f.input())
	old := f.now()
	h.recordSpendFor(iam.UsageRecord{RequestID: "before-fixed", TeamID: f.team, OrganizationID: f.org, TS: old, Cost: 2.125})
	f.setTime("2027-02-15T00:01:00Z")
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	// pool 只读取管理员当前的授权团队，不用列表顺序代替身份。
	pool := func() map[string]any {
		t.Helper()
		view := h.ok("GET", "/cycle-studio?organization_id="+f.org, f.admin, nil).json()
		for _, k := range []string{"pool_options", "pools"} {
			if view[k] == nil {
				continue
			}
			for _, p := range listField(view, k) {
				if p["team"] == f.team {
					return p
				}
			}
		}
		t.Fatal("缺失管理员可配置的团队")
		return nil
	}
	// body 固定操作版本和快照，供重复提交、篡改与并发检查使用。
	body := func(receipt, mode string, amt int) map[string]any {
		p := pool()
		return map[string]any{"receipt": receipt, "action": "pool_policy", "organization_id": f.org, "team": f.team, "kind": mode, "amount": amt, "version": p["version"], "previous": p["fingerprint"], "reason": "检查上限来源"}
	}
	// deny 验证拒绝为客户端可处理状态，不能被内部错误或意外成功掩盖。
	deny := func(session, url string, b map[string]any) {
		t.Helper()
		if res := h.do("POST", url, session, b); res.status < 400 || res.status >= 500 {
			t.Fatalf("应拒绝 %s %s", url, res.describe())
		}
	}
	if p := pool(); p["mode"] != "cumulative" || p["limit"] != float64(1200) {
		t.Fatalf("旧上限未保留 %#v", p)
	}
	deny(f.worker.session, "/cycle-studio", body("worker-pool", "fixed", 200))
	deny(f.admin, "/cycle-studio", body("small-pool", "fixed", 100))
	deny(f.admin, "/cycle-studio", body("bad-mode", "other", 0))
	b := body("fixed-pool", "fixed", 400)
	h.ok("POST", "/cycle-studio", f.admin, b)
	h.ok("POST", "/cycle-studio", f.admin, b)
	b["receipt"] = "stale-pool"
	deny(f.admin, "/cycle-studio", b)
	deny(f.admin, "/team/update", map[string]any{"team_id": f.team, "max_budget": 500})
	deny(f.admin, "/cycle-studio", body("empty-plan", "plan", 0))
	if p := pool(); p["mode"] != "fixed" || p["limit"] != float64(400) || p["assigned"] != float64(150) || p["team_spent"] != float64(0) {
		t.Fatalf("固定上限错误 %#v", p)
	}
	if err := h.db.RecordUsageExact(t.Context(), []iam.UsageRecord{
		{RequestID: "past-fixed", TeamID: f.team, OrganizationID: f.org, TS: old, Cost: 3.25},
		{RequestID: "now-fixed", TeamID: f.team, OrganizationID: f.org, TS: f.now(), Cost: 1.75},
	}); err != nil {
		t.Fatal(err)
	}
	if p := pool(); p["team_spent"] != 1.75 || p["used"] != 1.75 {
		t.Fatalf("跨期账单归属错误 %#v", p)
	}
	query := map[string]any{"receipt": "history-one", "action": "pool_history", "organization_id": f.org, "team": f.team, "version": 30}
	deny(f.worker.session, "/cycle-studio", query)
	hist := listField(h.ok("POST", "/cycle-studio", f.admin, query).json(), "trend")
	if len(hist) < 1 || hist[len(hist)-1]["used"] != 1.75 {
		t.Fatalf("真实消费趋势缺失 %#v", hist)
	}
	query["version"] = 91
	deny(f.admin, "/cycle-studio", query)
	f.setTime(f.now().AddDate(0, 1, 0).Format(time.RFC3339))
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	if p := pool(); p["team_spent"] != float64(0) || p["limit"] != float64(400) {
		t.Fatalf("固定周期未续期 %#v", p)
	}
	h.ok("POST", "/cycle-studio", f.admin, body("restore-pool", "cumulative", 0))
	if p := pool(); p["team_spent"] != 7.125 || p["limit"] != float64(1200) {
		t.Fatalf("回退累计上限丢失费用 %#v", p)
	}
	// 迁移到累计模式后仍由同一个管理入口写入，确保原团队编辑接口不能绕过额度池的授权、版本和审计。
	deny(f.admin, "/team/update", map[string]any{"team_id": f.team, "max_budget": 1234})
	limit := body("lifetime-change", "cumulative", 0)
	limit["cumulative_limit"] = 1350
	h.ok("POST", "/cycle-studio", f.admin, limit)
	if p := pool(); p["limit"] != float64(1350) || p["team_spent"] != 7.125 {
		t.Fatalf("累计上限修改丢失历史费用 %#v", p)
	}
	clear := body("lifetime-remove", "cumulative", 0)
	clear["clear_limit"] = true
	clear["cumulative_limit"] = 0
	deny(f.admin, "/cycle-studio", clear)
	delete(clear, "cumulative_limit")
	h.ok("POST", "/cycle-studio", f.admin, clear)
	if p := pool(); p["limit"] != nil || p["team_spent"] != 7.125 {
		t.Fatalf("取消累计上限未保留原消费 %#v", p)
	}
}

// TestBudgetCycleStudioCalendarOnly 在真实路由发布仅按表选人的方案，验证停用预览、延后停用、当期按默认发放和下期停止；harness 回收所有记录。
func TestBudgetCycleStudioCalendarOnly(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	input := f.input()
	input["from_forms"] = true
	input["user_ids"] = []string{}
	input["overrides"] = []any{}
	h.ok("PUT", "/budget-cycles", f.admin, input)
	plan := h.ok("POST", "/cycle-studio", f.admin, map[string]any{"organization_id": f.org, "action": "template", "kind": "plan", "receipt": "schedule-test", "name": "月度", "spec": map[string]any{"default": "A", "options": []any{map[string]any{"id": "A", "label": "A", "amount_usd": 100, "pool_usd": 150}, map[string]any{"id": "B", "label": "B", "amount_usd": 0, "pool_usd": 0}}}}).json()
	b := monthlyFormBody(f.org, true)
	b["studio"] = true
	b["team_ids"] = []string{f.team}
	b["user_ids"] = []string{f.worker.id}
	b["opens_at"] = "2026-01-01T00:00:00Z"
	b["closes_at"] = "2026-02-01T00:00:00Z"
	b["period_start"] = "2027-02-15T00:00:00Z"
	b["period_end"] = "2027-03-15T00:00:00Z"
	b["month"] = "2027-02"
	id := strField(h.ok("POST", "/monthly-forms", f.admin, b).json()["form"].(map[string]any), "id")
	h.ok("POST", "/cycle-studio", f.admin, map[string]any{"organization_id": f.org, "action": "bind", "receipt": "calendar-bind", "form": id, "template": plan["id"], "version": 1})
	h.ok("POST", "/monthly-forms/"+id+"/publish", f.admin, map[string]any{"revision": 2})
	input["enabled"] = false
	input["revision"] = 1
	preview := h.ok("POST", "/budget-cycles/preview", f.admin, input).json()
	if preview["can_apply"] != false || preview["published"] == nil {
		t.Fatalf("不应提示可立即停用 %#v", preview)
	}
	if res := h.do("PUT", "/budget-cycles", f.admin, input); res.status < 400 || res.status >= 500 {
		t.Fatalf("冲突规则保存未拦截 %s", res.describe())
	}
	input["finish_published"] = true
	if preview = h.ok("POST", "/budget-cycles/preview", f.admin, input).json(); preview["can_apply"] != true || !sameCycleInstant(strField(preview, "stop_after"), "2027-03-15T00:00:00Z") {
		t.Fatalf("未显示延后停用时刻 %#v", preview)
	}
	h.ok("PUT", "/budget-cycles", f.admin, input)
	f.setTime("2027-02-15T00:01:00Z")
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	if p := f.period(f.worker.id, "2027-02-15T00:00:00Z"); p["status"] != "active" || p["total_budget"] != float64(100) {
		t.Fatalf("未按默认项发放 %#v", p)
	}
	f.setTime("2027-03-15T00:01:00Z")
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	v := h.ok("GET", "/budget-cycles?organization_id="+f.org, f.admin, nil).json()
	if v["policy"].(map[string]any)["enabled"] != false || len(f.periods(f.admin)) != 1 {
		t.Fatal("已发布期完成后仍未停用")
	}
}
