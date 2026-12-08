package regression

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/gateway"
	"github.com/sunqirui1987/xhub/internal/iam"
)

// cycleFixture 组合真实HTTP租户夹具与独立组织周期时钟；时钟不影响登录过期、锁租约或其他测试。
type cycleFixture struct {
	monthlyFixture
	clock atomic.Int64
}

// newCycleFixture 创建本例两组织和普通员工，并注入固定周期时刻；私有schema及连接由原harness清理。
func newCycleFixture(t *testing.T) *cycleFixture {
	t.Helper()
	f := &cycleFixture{monthlyFixture: newMonthlyFixture(t)}
	f.setTime("2027-01-20T12:00:00Z")
	f.h.db.SetBudgetCycleClock(f.now)
	return f
}

// now 返回当前隔离周期时刻；供数据面与管理API共同读取，无存储副作用。
func (f *cycleFixture) now() time.Time { return time.Unix(0, f.clock.Load()).UTC() }

// setTime 推进本例领域时钟；参数为测试内固定RFC3339，解析错误直接终止测试，不接受外部输入。
func (f *cycleFixture) setTime(raw string) {
	now, err := time.Parse(time.RFC3339, raw)
	if err != nil {
		f.h.t.Fatal(err)
	}
	f.clock.Store(now.UnixNano())
}

// input 返回合法独立周期配置；默认100USD，静默员工覆盖为50USD，与月度表单完全分离。
func (f *cycleFixture) input() map[string]any {
	return map[string]any{"organization_id": f.org, "schedule": map[string]any{"day": 15, "hour": 0, "minute": 0, "timezone": "UTC"}, "default_budget": 100, "user_ids": []string{f.worker.id, f.silent.id}, "overrides": []any{map[string]any{"user_id": f.silent.id, "budget": 50}}, "revision": 0, "enabled": true}
}

// periods 通过真实读取接口获得当前授权周期，保证测试不依赖表格实现细节；不修改数据。
func (f *cycleFixture) periods(session string) []map[string]any {
	return listField(f.h.ok(http.MethodGet, "/budget-cycles/periods?organization_id="+f.org, session, nil).json(), "periods")
}

// period 按成员与起点查唯一周期；缺失或重复给出业务定位，原始周期由真实执行器建立。
func (f *cycleFixture) period(userID, start string) map[string]any {
	f.h.t.Helper()
	var found map[string]any
	for _, row := range f.periods(f.admin) {
		if row["user_id"] == userID && sameCycleInstant(strField(row, "start_at"), start) {
			if found != nil {
				f.h.t.Fatal("同一员工周期重复生成")
			}
			found = row
		}
	}
	if found == nil {
		f.h.t.Fatalf("缺少员工 %s 在 %s 的周期", userID, start)
	}
	return found
}

// sameCycleInstant 比较RFC3339绝对时刻，允许PostgreSQL按会话时区返回等价偏移；非法值不相等，无副作用。
func sameCycleInstant(a, b string) bool {
	first, e1 := time.Parse(time.RFC3339, a)
	second, e2 := time.Parse(time.RFC3339, b)
	return e1 == nil && e2 == nil && first.Equal(second)
}

// TestBudgetCycleHTTPContract 验证真实预览、首次下期启用、成员覆盖、会话/API Key隔离与并发版本控制。
// 前置两个隔离组织，无表单配置；HTTP写入后直接核对PG消费不被预览或启用清零，harness清理全部数据。
func TestBudgetCycleHTTPContract(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	h.setUserBudget(t, f.admin, f.worker.id, 30)
	h.recordSpendFor(iam.UsageRecord{RequestID: "cycle-before-enable", UserID: f.worker.id, TeamID: f.team, OrganizationID: f.org, TS: f.now(), Cost: 5})
	input := f.input()
	preview := h.ok(http.MethodPost, "/budget-cycles/preview", f.admin, input).json()
	if preview["can_apply"] != true || preview["effective_at"] != "2027-02-15T00:00:00Z" || len(listField(preview, "members")) != 2 {
		t.Fatalf("迁移预览错误: %#v", preview)
	}
	user, err := h.db.GetUser(t.Context(), f.worker.id)
	if err != nil || user.Spend != 5 || user.MaxBudget == nil || *user.MaxBudget != 30 {
		t.Fatalf("预览改了原额度/消费: %+v %v", user, err)
	}
	for _, field := range []string{"override_missing", "override_null", "schedule.day"} {
		invalid := f.input()
		param := "overrides.budget"
		if field == "schedule.day" {
			delete(invalid["schedule"].(map[string]any), "day")
			param = "schedule.day"
		} else {
			override := map[string]any{"user_id": f.silent.id}
			if field == "override_null" {
				override["budget"] = nil
			}
			invalid["overrides"] = []any{override}
		}
		for _, route := range []struct{ method, path string }{{"PUT", "/budget-cycles"}, {"POST", "/budget-cycles/preview"}} {
			response := h.do(route.method, route.path, f.admin, invalid)
			monthlyAssertError(t, response, 400, "monthly_invalid")
			if got := response.json()["error"].(map[string]any)["param"]; got != param {
				t.Fatalf("残缺周期字段没有明确定位: got=%v want=%s", got, param)
			}
		}
	}
	unchanged, err := h.db.GetUser(t.Context(), f.worker.id)
	if err != nil || unchanged.MaxBudget == nil || *unchanged.MaxBudget != 30 || unchanged.Spend != 5 {
		t.Fatalf("缺失字段改变了预算: %+v %v", unchanged, err)
	}
	if count, err := h.db.Engine.Table("budget_cycle_policies").Count(); err != nil || count != 0 {
		t.Fatalf("缺失字段留下了部分配置: count=%d err=%v", count, err)
	}
	key := h.keyFor(t, f.worker.session, f.team, "cycle-key")
	for _, token := range []string{f.worker.session, f.outsider.session, key} {
		denied := h.do(http.MethodPut, "/budget-cycles", token, input)
		if denied.status != 403 {
			t.Fatalf("非管理员配置周期未拒绝: %s", denied.describe())
		}
	}
	view := h.ok(http.MethodPut, "/budget-cycles", f.admin, input).json()
	policy := view["policy"].(map[string]any)
	if !sameCycleInstant(strField(policy, "effective_at"), strField(preview, "effective_at")) || policy["revision"] != float64(1) {
		t.Fatalf("保存没有保留预览边界: %#v", view)
	}
	if stale := h.do(http.MethodPut, "/budget-cycles", f.admin, input); stale.status != 409 {
		t.Fatalf("过期配置覆盖了新版本: %s", stale.describe())
	}
	user, err = h.db.GetUser(t.Context(), f.worker.id)
	if err != nil || user.Spend != 5 || *user.MaxBudget != 30 || len(f.periods(f.admin)) != 0 {
		t.Fatalf("首次启用提前充值: %+v %v", user, err)
	}
	member := h.ok(http.MethodGet, "/budget-cycles?organization_id="+f.org, f.worker.session, nil).json()
	if member["can_manage"] != false || member["policy"] != nil || len(listField(member, "members")) != 0 {
		t.Fatalf("普通成员看到了管理名单: %#v", member)
	}
	if denied := h.do(http.MethodGet, "/budget-cycles?organization_id="+f.org, f.outsider.session, nil); denied.status != 403 {
		t.Fatalf("跨组织读取未拒绝: %s", denied.describe())
	}
	f.setTime("2027-02-15T00:00:00Z")
	// 不运行维护扫描，真实准入本身必须补执行，不让人工额度一直延续。
	h.ok(http.MethodPost, "/v1/chat/completions", key, chatRequest("monthly-forms-chat", "Check automatic cycle activation."))
	h.flushSpend()
	current := f.period(f.worker.id, "2027-02-15T00:00:00Z")
	if current["base_budget"] != float64(100) || current["requests"] != float64(1) || !nearlyEqual(current["spend"].(float64), expectedCost()) {
		t.Fatalf("真实调用未计入新周期: %#v", current)
	}
	if silent := f.period(f.silent.id, "2027-02-15T00:00:00Z"); silent["base_budget"] != float64(50) || silent["requests"] != float64(0) {
		t.Fatalf("零用量覆盖成员丢失: %#v", silent)
	}
	if rows := f.periods(f.worker.session); len(rows) != 1 || rows[0]["user_id"] != f.worker.id || rows[0]["can_adjust"] != false {
		t.Fatalf("员工周期权限错误: %#v", rows)
	}
	// 组织周期只能更新个人投影，不能绕开API Key自身的零额度和原模型权限。
	zeroKey := h.keyWith(t, f.worker.session, map[string]any{"key_alias": "cycle-zero", "team_id": f.team, "max_budget": 0})
	calls := len(h.upstreamCalls())
	if denied := h.do(http.MethodPost, "/v1/chat/completions", zeroKey, chatRequest("monthly-forms-chat", "This zero-limit key must stay blocked.")); denied.status != 403 {
		t.Fatalf("个人周期绕开了Key限额: %s", denied.describe())
	}
	if len(h.upstreamCalls()) != calls {
		t.Fatal("Key余额拒绝仍调用了上游")
	}

}

// TestBudgetCycleInflightAndExpiry 在真实普通/SSE请求阻塞供应商时跨期，验证历史归属、临时调整到期和重放去重。
// 同一schema另开DB并发扫描，旧账单仍完整记到旧周期；不降低父级或Key预算，所有连接由测试清理。
func TestBudgetCycleInflightAndExpiry(t *testing.T) {
	for _, stream := range []bool{false, true} {
		t.Run(fmt.Sprintf("stream=%v", stream), func(t *testing.T) {
			f := newCycleFixture(t)
			h := f.h
			key := h.keyFor(t, f.worker.session, f.team, "cycle-inflight")
			h.ok(http.MethodPut, "/budget-cycles", f.admin, f.input())
			f.setTime("2027-02-15T00:00:00Z")
			if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
				t.Fatal(err)
			}
			period := f.period(f.worker.id, "2027-02-15T00:00:00Z")
			adjustment := map[string]any{"organization_id": f.org, "amount": 25, "reason": "Approved for this cycle only.", "idempotency_key": "cycle-case-adjust", "revision": period["revision"]}
			adjustPath := "/budget-cycles/periods/" + strField(period, "id") + "/adjustments"
			for range 2 {
				h.ok(http.MethodPost, adjustPath, f.admin, adjustment)
			}
			if got := f.period(f.worker.id, "2027-02-15T00:00:00Z"); got["total_budget"] != float64(125) {
				t.Fatalf("调整幂等性错误: %#v", got)
			}
			if denied := h.do(http.MethodPost, adjustPath, f.worker.session, adjustment); denied.status != 403 {
				t.Fatalf("普通员工能自行增额: %s", denied.describe())
			}
			release := h.holdUpstream("monthly-forms-chat")
			defer release()
			request := chatRequest("monthly-forms-chat", "Finish this request in the original budget cycle.")
			request["stream"] = stream
			finished := make(chan reply, 1)
			go func() { finished <- h.do(http.MethodPost, "/v1/chat/completions", key, request) }()
			deadline := time.Now().Add(5 * time.Second)
			for len(h.upstreamCalls()) != 1 {
				if time.Now().After(deadline) {
					t.Fatal("旧周期请求未进入真实供应商")
				}
				time.Sleep(10 * time.Millisecond)
			}
			f.setTime("2027-03-15T00:00:00Z")
			second, err := iam.Open(t.Context(), h.db.Engine.DataSourceName())
			if err != nil {
				t.Fatal(err)
			}
			defer second.Close()
			second.SetBudgetCycleClock(f.now)
			var scans sync.WaitGroup
			for _, db := range []*iam.DB{h.db, second, h.db, second} {
				scans.Add(1)
				go func() {
					defer scans.Done()
					if err := db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
						t.Error(err)
					}
				}()
			}
			scans.Wait()
			release()
			var response reply
			select {
			case response = <-finished:
			case <-time.After(10 * time.Second):
				t.Fatal("跨期请求未完成")
			}
			if response.status != 200 || stream && !strings.Contains(response.text(), "[DONE]") {
				t.Fatalf("跨期响应不完整: %s", response.describe())
			}
			h.flushSpend()
			old := f.period(f.worker.id, "2027-02-15T00:00:00Z")
			current := f.period(f.worker.id, "2027-03-15T00:00:00Z")
			if old["requests"] != float64(1) || !nearlyEqual(old["spend"].(float64), expectedCost()) || old["total_budget"] != float64(125) || current["total_budget"] != float64(100) || current["spend"] != float64(0) {
				t.Fatalf("跨期费用或临调到期错误: old=%#v current=%#v", old, current)
			}
			if rows := f.periods(f.admin); len(rows) != 4 {
				t.Fatalf("多实例重复生成周期: %d", len(rows))
			}
			user, err := h.db.GetUser(t.Context(), f.worker.id)
			if err != nil || user.Spend != 0 || *user.MaxBudget != 100 {
				t.Fatalf("迟到账污染新周期个人余额: %+v %v", user, err)
			}
			h.ok(http.MethodPost, "/v1/chat/completions", key, chatRequest("monthly-forms-chat", "Charge the next request to the new cycle."))
			h.flushSpend()
			if current = f.period(f.worker.id, "2027-03-15T00:00:00Z"); current["requests"] != float64(1) || !nearlyEqual(current["spend"].(float64), expectedCost()) {
				t.Fatalf("新周期费用错误: %#v", current)
			}
		})
	}
}

// TestBudgetCycleSpoolRestart 在真实请求返回期间断开PG，跨月重建网关并重放同一磁盘快照。
// 验证旧周期归属保留且费用恰好一次，已完成请求不会因新周期补执行失败漏扣；临时spool和schema自动回收。
func TestBudgetCycleSpoolRestart(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "spool")
	t.Setenv("XHUB_USAGE_SPOOL_DIR", dir)
	t.Setenv("XHUB_REGRESSION_REDIS_URL", "")
	f := newCycleFixture(t)
	h := f.h
	key := h.keyFor(t, f.worker.session, f.team, "cycle-spool")
	h.ok(http.MethodPut, "/budget-cycles", f.admin, f.input())
	f.setTime("2027-02-15T00:00:00Z")
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	h.onUpstream("monthly-forms-chat", func() { _ = h.db.Engine.Close() })
	response := h.ok(http.MethodPost, "/v1/chat/completions", key, chatRequest("monthly-forms-chat", "Recover this request into its original cycle."))
	h.server.Close()
	_ = h.gw.CloseUsageSpool()
	files, err := filepath.Glob(filepath.Join(dir, "*.json"))
	if err != nil || len(files) != 1 {
		t.Fatalf("断库未保存唯一终态: files=%d err=%v", len(files), err)
	}
	snapshot, err := os.ReadFile(files[0])
	if err != nil {
		t.Fatal(err)
	}
	f.setTime("2027-03-15T00:00:00Z")
	reopened, err := iam.Open(t.Context(), h.gw.Cfg.GeneralSettings.DatabaseURL)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = reopened.Close() })
	reopened.SetBudgetCycleClock(f.now)
	if err = reopened.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	fresh := gateway.New(h.gw.Cfg, h.store, reopened)
	t.Cleanup(func() {
		_ = fresh.CloseUsageSpool()
		if fresh.Live != nil {
			_ = fresh.Live.Close()
		}
	})
	if err = os.WriteFile(files[0], snapshot, 0600); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		fresh.FlushSpend()
	}
	h.db.Engine = reopened.Engine
	count, err := reopened.Engine.Table("usage_events").Where("request_id=?", response.header("x-litellm-call-id")).Count()
	if err != nil || count != 1 {
		t.Fatalf("恢复后账单非唯一: %d %v", count, err)
	}
	admin, err := reopened.UserByEmail(t.Context(), "regression-admin@example.com")
	if err != nil {
		t.Fatal(err)
	}
	rows, err := reopened.ListBudgetCyclePeriods(t.Context(), iam.Actor{ID: admin.ID, Kind: "session"}, f.org, f.now())
	if err != nil {
		t.Fatal(err)
	}
	var old, new *iam.BudgetCyclePeriod
	for i := range rows {
		if rows[i].UserID != f.worker.id {
			continue
		}
		if sameCycleInstant(rows[i].StartAt.Format(time.RFC3339), "2027-02-15T00:00:00Z") {
			old = &rows[i]
		} else {
			new = &rows[i]
		}
	}
	if old == nil || new == nil || old.Requests != 1 || !nearlyEqual(old.Spend, expectedCost()) || new.Spend != 0 {
		raw, _ := json.Marshal(rows)
		t.Fatalf("重启跨期落账错误: %s", raw)
	}
	remaining, _ := filepath.Glob(filepath.Join(dir, "*.json"))
	if len(remaining) != 0 || len(h.upstreamCalls()) != 1 {
		t.Fatalf("恢复遗留文件或重调供应商: files=%d calls=%d", len(remaining), len(h.upstreamCalls()))
	}
}

// TestBudgetCycleStoppedRelease 验证停止续期不会恢复旧额度，到期真实普通与SSE请求均拒绝，显式转回累计预算后才恢复调用。
// 真实HTTP配置、结算、授权和旧模型白名单贯穿流程；保留既有消费，不调整组织/团队/Key限制，私有schema自动清理。
func TestBudgetCycleStoppedRelease(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	key := h.modelKey(t, f.worker.session, f.team, "cycle-release", "monthly-forms-chat")
	input := f.input()
	h.ok(http.MethodPut, "/budget-cycles", f.admin, input)
	f.setTime("2027-02-15T00:00:00Z")
	h.ok(http.MethodPost, "/v1/chat/completions", key, chatRequest("monthly-forms-chat", "Consume before stopping cycle renewals."))
	h.flushSpend()
	input["revision"], input["enabled"] = 1, false
	h.ok(http.MethodPut, "/budget-cycles", f.admin, input)
	if user, err := h.db.GetUser(t.Context(), f.worker.id); err != nil || !nearlyEqual(user.Spend, expectedCost()) || *user.MaxBudget != 100 {
		t.Fatalf("停止未来续期提前改了当前余额: %+v %v", user, err)
	}
	f.setTime("2027-03-15T00:00:00Z")
	calls := len(h.upstreamCalls())
	for _, stream := range []bool{false, true} {
		request := chatRequest("monthly-forms-chat", "Stopped cycles cannot spend expired allowances.")
		request["stream"] = stream
		response := h.do(http.MethodPost, "/v1/chat/completions", key, request)
		monthlyAssertError(t, response, 429, "budget_cycle_not_ready")
	}
	if len(h.upstreamCalls()) != calls {
		t.Fatal("停止周期后的拒绝仍访问了供应商")
	}
	before, err := h.db.GetUser(t.Context(), f.worker.id)
	if err != nil {
		t.Fatal(err)
	}
	path := "/budget-cycles/members/" + f.worker.id + "/release"
	body := map[string]any{"organization_id": f.org, "max_budget": 30, "reason": "Use a cumulative allowance after the period ends."}
	if rejected := h.do(http.MethodPost, path, f.worker.session, body); rejected.status != 403 {
		t.Fatalf("员工自行退出托管: %s", rejected.describe())
	}
	released := h.ok(http.MethodPost, path, f.admin, body).json()
	if released["max_budget"] != float64(30) || !nearlyEqual(released["spend"].(float64), before.Spend) {
		t.Fatalf("转回累计预算清零了已用金额: %#v", released)
	}
	h.ok(http.MethodPost, "/v1/chat/completions", key, chatRequest("monthly-forms-chat", "Use only the remaining cumulative allowance."))
	h.flushSpend()
	user, err := h.db.GetUser(t.Context(), f.worker.id)
	if err != nil || *user.MaxBudget != 30 || !nearlyEqual(user.Spend, before.Spend+expectedCost()) {
		t.Fatalf("累计预算恢复后的扣费错误: %+v %v", user, err)
	}
	if denied := h.do(http.MethodPost, "/v1/chat/completions", key, chatRequest("not-whitelisted", "Keep the existing model permissions.")); denied.status != 401 {
		t.Fatalf("释放周期放大了模型白名单: %s", denied.describe())
	}
}

// TestBudgetCycleRetryKeepsAcceptedPeriod 让首部署503同时关闭旧期，真实回退部署仍完成并按受理时旧期结算。
// 真实路由模板、两次供应商HTTP、当前软余额与账单均参与，不把旧期active放宽；隔离资源由harness清理。
func TestBudgetCycleRetryKeepsAcceptedPeriod(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	const model = "cycle-retry"
	h.addDBModel(t, f.admin, model, "cycle-fail", "dep-cycle-fail", map[string]any{"input_cost_per_token": testInputRate / 2})
	h.addDBModel(t, f.admin, model, "cycle-success", "dep-cycle-success", nil)
	key := h.keyFor(t, f.worker.session, f.team, "cycle-retry")
	template := routeTemplate(t, h, f.admin, "cycle retry order", routeTemplateBody([]any{map[string]any{"model": model, "strategy": "cost-based-routing"}}, 1, 60, 0, 0))
	h.ok(http.MethodPost, "/key/update", f.admin, map[string]any{"key": key, "route_template_id": template})
	h.ok(http.MethodPut, "/budget-cycles", f.admin, f.input())
	f.setTime("2027-02-15T00:00:00Z")
	h.scriptStatus("cycle-fail", http.StatusServiceUnavailable)
	transition := make(chan error, 1)
	h.onUpstream("cycle-fail", func() {
		f.setTime("2027-03-15T00:00:00Z")
		transition <- h.db.ReconcileManagedBudgetCycles(t.Context(), f.now())
	})
	response := h.ok(http.MethodPost, "/v1/chat/completions", key, chatRequest(model, "Retry after the boundary without changing the accepted period."))
	h.flushSpend()
	if err := <-transition; err != nil {
		t.Fatal(err)
	}
	if got := h.upstreamSince(0); strings.Join(got, ",") != "cycle-fail,cycle-success" {
		t.Fatalf("跨期重试未到备用部署: %v", got)
	}
	old := f.period(f.worker.id, "2027-02-15T00:00:00Z")
	current := f.period(f.worker.id, "2027-03-15T00:00:00Z")
	if old["requests"] != float64(1) || !nearlyEqual(old["spend"].(float64), expectedCost()) || current["requests"] != float64(0) || current["spend"] != float64(0) {
		t.Fatalf("重试改变周期归属: old=%#v current=%#v", old, current)
	}
	event, err := h.db.GetUsageEvent(t.Context(), iam.UsageQuery{}, response.header("x-litellm-call-id"))
	if err != nil || event.DurationMS < 0 || event.DurationMS > 10000 {
		t.Fatalf("虚拟跨月破坏真实耗时: event=%+v err=%v", event, err)
	}
}
