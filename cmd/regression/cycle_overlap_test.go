package regression

import (
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/iam"
)

// TestBudgetCycleOverlappingGrants 用隔离组织和真实接口交错发布同人多表，检查到期顺序、跨期拆账、迟到账单、重复执行与回收边界。
// 注入时钟使断言落在精确秒，失败显示原始期间。夹具结束销毁独立 schema 和所有账单。
func TestBudgetCycleOverlappingGrants(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	const a = "2027-02-15T00:00:00Z"
	const b = "2027-02-16T00:00:00Z"
	const c = "2027-02-17T00:00:00Z"
	const d = "2027-02-18T00:00:00Z"
	const end = "2027-02-19T00:00:00Z"
	const last = "2027-02-20T00:00:00Z"
	in := map[string]any{"organization_id": f.org, "revision": 0, "from_forms": true, "enabled": true, "add_window": true, "schedule": map[string]any{"day": 0, "hour": 0, "minute": 0, "timezone": "Asia/Shanghai"}, "default_budget": 0, "user_ids": []string{}, "overrides": []any{}}
	body := manualDraftBody(f, end)
	for i, window := range [][2]string{{a, end}, {b, c}, {d, last}, {d, end}, {d, end}} {
		in["revision"], in["manual_start"], in["manual_end"] = i, window[0], window[1]
		h.ok("PUT", "/budget-cycles", f.admin, in)
		body["period_start"], body["period_end"] = window[0], window[1]
		form := h.ok("POST", "/monthly-forms", f.admin, body).json()["form"].(map[string]any)
		h.ok("POST", "/monthly-forms/"+strField(form, "id")+"/publish", f.admin, map[string]any{"revision": form["revision"]})
	}
	// advance 推进业务时间并重复执行两次模拟后台与网关同时触达，任何调度失败立即中止。
	advance := func(at string) {
		t.Helper()
		f.setTime(at)
		for range 2 {
			if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
				t.Fatalf("%s 调度失败 %v", at, err)
			}
		}
	}
	// balance 读取网关真实成员投影，必须只包括仍可用的期次，旧消费不能挤占新额度。
	balance := func(limit, spent float64) {
		t.Helper()
		u, err := h.db.GetUser(t.Context(), f.worker.id)
		if err != nil || u.MaxBudget == nil {
			t.Fatalf("网关未生成个人额度 %v", err)
		}
		if *u.MaxBudget != limit || u.Spend != spent {
			t.Fatalf("%s 实际额度 %v 已用 %v，期望 %v 已用 %v", f.now(), *u.MaxBudget, u.Spend, limit, spent)
		}
	}
	// event 为指定起算时刻和费用构造真实结算事件，重用编号验证持久化幂等。
	event := func(id string, at time.Time, cost float64) iam.UsageRecord {
		return iam.UsageRecord{RequestID: id, TS: at, UserID: f.worker.id, TeamID: f.team, OrganizationID: f.org, OwnerType: iam.OwnerSession, Model: "cycle-test", Cost: cost, PromptTokens: 2}
	}
	// charge 通过正常批量入账路径落库，异常指出首个请求，账单交由夹具清理。
	charge := func(rows ...iam.UsageRecord) {
		t.Helper()
		if err := h.db.RecordUsageExact(t.Context(), rows); err != nil {
			t.Fatalf("扣费 %s %v", rows[0].RequestID, err)
		}
	}
	advance(a)
	balance(100, 0)
	// pool 只读取本测试团队的真实发放与消费，错误时显示团队编号，测试结束随组织回收。
	pool := func() map[string]any {
		t.Helper()
		v := h.ok("GET", "/cycle-studio?organization_id="+f.org, f.admin, nil).json()
		for _, item := range listField(v, "pools") {
			if item["team"] == f.team {
				return item
			}
		}
		t.Fatalf("缺失部门池 %s", f.team)
		return nil
	}
	initial := pool()
	h.ok("POST", "/cycle-studio", f.admin, map[string]any{"receipt": "overlap-plan", "action": "pool_policy", "organization_id": f.org, "team": f.team, "kind": "plan", "version": initial["version"], "previous": initial["fingerprint"], "reason": "核对重叠期次"})

	charge(event("first", f.now(), 10))
	advance(b)
	balance(200, 10)
	before := f.now()
	charge(event("short", before, 60))
	balance(200, 70)
	if p := pool(); p["derived"] != float64(300) || p["assigned"] != float64(200) || p["used"] != float64(70) {
		t.Fatalf("叠加期间部门上限或用量不符 %v", p)
	}
	// 不等后台任务，首个网关请求也必须精确回收短期。
	f.setTime(c)
	if err := h.db.CheckBudgetCycleReady(t.Context(), f.worker.id, f.now()); err != nil {
		t.Fatalf("短期到期错误中断长期 %v", err)
	}
	balance(100, 10)
	charge(event("late", before, 5))
	balance(100, 10)
	if p := pool(); p["derived"] != float64(150) || p["used"] != float64(10) || p["team_spent"] != float64(10) {
		t.Fatalf("部门消费未随短期切出 %v", p)
	}
	hist := listField(h.ok("POST", "/cycle-studio", f.admin, map[string]any{"receipt": "nested-history", "action": "pool_history", "organization_id": f.org, "team": f.team, "version": 30}).json(), "trend")
	if len(hist) == 0 || hist[len(hist)-1]["used"] != float64(10) {
		t.Fatalf("部门趋势重复统计已到期期间 %v", hist)
	}
	if p := f.period(f.worker.id, b); p["spend"] != float64(65) || p["status"] != "closed" {
		t.Fatalf("迟到扣费未归还短期 %v", p)
	}
	advance(d)
	balance(400, 10)
	split := event("split", f.now(), 320)
	charge(split, event("fraction", f.now(), 0.25))
	charge(split)
	balance(400, 330.25)
	advance(end)
	balance(100, 30.25)
	rows := f.periods(f.admin)
	var cost, calls float64
	for _, p := range rows {
		cost += p["spend"].(float64)
		calls += p["requests"].(float64)
		if sameCycleInstant(strField(p, "end_at"), end) && p["spend"] != p["base_budget"] {
			t.Fatalf("先到期额度未优先用尽 %v", p)
		}
	}
	if len(rows) != 4 || cost != 395.25 || calls != 5 {
		t.Fatalf("跨期账单重复或遗漏 费用 %v 次数 %v 区间 %v", cost, calls, rows)
	}
	advance(last)
	balance(0, 0)
}

// TestBudgetCycleOverlapUpgradeAndRetry 在独立数据库夹具中模拟旧版单期、已有消费和旧唯一键，验证重复迁移和期中插入。
// 新期受团队上限阻断时老期仍能使用，扩容重试一次后保留原消费。只操作本例的私有 schema，由夹具统一销毁。
func TestBudgetCycleOverlapUpgradeAndRetry(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	const first = "2027-02-15T00:00:00Z"
	const second = "2027-02-16T00:00:00Z"
	const end = "2027-03-01T00:00:00Z"
	body := manualDraftBody(f, end)
	// publish 通过管理员接口新增起止和表单，版本不匹配或发布失败由请求断言报告。
	publish := func(start, until string, revision int) {
		t.Helper()
		h.ok("PUT", "/budget-cycles", f.admin, map[string]any{
			"organization_id": f.org, "revision": revision, "from_forms": true, "enabled": true, "add_window": true,
			"manual_start": start, "manual_end": until, "schedule": map[string]any{"day": 0, "hour": 0, "minute": 0, "timezone": "Asia/Shanghai"},
			"default_budget": 0, "user_ids": []string{}, "overrides": []any{},
		})
		body["period_start"], body["period_end"] = start, until
		form := h.ok("POST", "/monthly-forms", f.admin, body).json()["form"].(map[string]any)
		h.ok("POST", "/monthly-forms/"+strField(form, "id")+"/publish", f.admin, map[string]any{"revision": form["revision"]})
	}
	// tick 推进到指定秒并执行真实调度，失败记录时间，便于定位重试边界。
	tick := func(instant string) {
		t.Helper()
		f.setTime(instant)
		if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
			t.Fatalf("执行 %s 失败 %v", instant, err)
		}
	}
	publish(first, end, 0)
	tick(first)
	if err := h.db.RecordUsageExact(t.Context(), []iam.UsageRecord{{RequestID: "old-charge", TS: f.now(), UserID: f.worker.id, TeamID: f.team, OrganizationID: f.org, OwnerType: iam.OwnerSession, Model: "cycle-test", Cost: 9.75}}); err != nil {
		t.Fatal(err)
	}
	// 在夹具内恢复旧表结构，保留已发权益和实际账单。禁用级联，任何额外依赖都应使测试失败。
	for _, stmt := range []string{
		"DROP VIEW budget_cycle_usage", "DROP TABLE budget_cycle_charges", "DROP INDEX cycle_credit_term",
		"ALTER TABLE budget_cycle_periods DROP COLUMN consumed, DROP COLUMN automatic, DROP COLUMN credit_ref, ADD UNIQUE(organization_id,user_id,start_at)",
		"DELETE FROM budget_cycle_windows", "ALTER TABLE budget_cycle_windows DROP CONSTRAINT budget_cycle_windows_pkey, ADD PRIMARY KEY(organization_id,start_at)",
	} {
		if _, err := h.db.Engine.Exec(stmt); err != nil {
			t.Fatalf("旧版结构准备失败 %v", err)
		}
	}
	for range 2 {
		if err := h.db.Migrate(t.Context()); err != nil {
			t.Fatalf("已有额度升级失败 %v", err)
		}
	}
	publish(second, "2027-02-17T00:00:00Z", 1)
	h.ok("POST", "/team/update", f.admin, map[string]any{"team_id": f.team, "max_budget": 150})
	tick(second)
	if p := f.period(f.worker.id, second); p["status"] != "blocked" {
		t.Fatalf("新一期应单独暂停 %v", p)
	}
	if err := h.db.CheckBudgetCycleReady(t.Context(), f.worker.id, f.now()); err != nil {
		t.Fatalf("新期阻断不应冻结旧额度 %v", err)
	}
	h.ok("POST", "/team/update", f.admin, map[string]any{"team_id": f.team, "max_budget": 250})
	tick("2027-02-16T00:00:06Z")
	tick("2027-02-16T00:00:12Z")
	u, err := h.db.GetUser(t.Context(), f.worker.id)
	if err != nil || u.MaxBudget == nil || *u.MaxBudget != 200 || u.Spend != 9.75 || len(f.periods(f.admin)) != 2 {
		t.Fatalf("迁移和重试后应为两期共 200、消费 9.75，读取异常 %v", err)
	}
	// 模拟一份原团队已删除的短期快照，仍应按时关账，不向已删除团队写趋势。
	if _, err = h.db.Engine.Exec("UPDATE budget_cycle_periods SET team_id='removed-test-team' WHERE organization_id=? AND start_at=?", f.org, second); err != nil {
		t.Fatal(err)
	}
	tick("2027-02-17T00:00:00Z")
	if p := f.period(f.worker.id, first); p["spend"] != 9.75 || p["status"] != "active" {
		t.Fatalf("旧账被改写 %v", p)
	}
}

// TestBudgetCyclePoolWindowIsolation 在同一隔离组织只给研发发布有效方案，财务团队另有累计上限。
// 调用真实额度池读写接口，确认财务可预设固定额度但不会借用研发的生效时间。用例结束由夹具删除独立 schema。
func TestBudgetCyclePoolWindowIsolation(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	h.ok("POST", "/team/update", f.admin, map[string]any{"team_id": f.peerTeam, "max_budget": 75})
	const end = "2027-02-19T00:00:00Z"
	body := manualDraftBody(f, end)
	h.ok("PUT", "/budget-cycles", f.admin, map[string]any{
		"organization_id": f.org, "revision": 0, "from_forms": true, "enabled": true, "add_window": true,
		"schedule":       map[string]any{"day": 0, "hour": 0, "minute": 0, "timezone": "Asia/Shanghai"},
		"default_budget": 0, "user_ids": []string{}, "overrides": []any{},
		"manual_start": body["period_start"], "manual_end": end,
	})
	form := h.ok("POST", "/monthly-forms", f.admin, body).json()["form"].(map[string]any)
	h.ok("POST", "/monthly-forms/"+strField(form, "id")+"/publish", f.admin, map[string]any{"revision": form["revision"]})
	f.setTime("2027-02-16T00:00:00Z")
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	if p := f.period(f.worker.id, "2027-02-15T00:00:00Z"); p["status"] != "active" {
		t.Fatalf("研发方案未按期发放 %v", p)
	}
	view := h.ok("GET", "/cycle-studio?organization_id="+f.org, f.admin, nil).json()
	for _, p := range listField(view, "pool_options") {
		if p["team"] != f.peerTeam {
			continue
		}
		h.ok("POST", "/cycle-studio", f.admin, map[string]any{
			"receipt": "peer-fixed", "action": "pool_policy", "organization_id": f.org, "team": f.peerTeam, "kind": "fixed",
			"amount": 400, "version": p["version"], "previous": p["fingerprint"], "reason": "财务首次发放前配置",
		})
		team, err := h.db.GetTeam(t.Context(), f.peerTeam)
		if err != nil {
			t.Fatal(err)
		}
		if p["active"] != false || team.BudgetPeriodStart != nil || team.CycleFixed != 400 || team.MaxBudget == nil || *team.MaxBudget != 75 {
			t.Fatalf("财务团队未领额度，不应沿用研发团队的生效期或覆盖原上限，active=%v，启动时间=%v，固定配置=%v，原上限保留=%v", p["active"], team.BudgetPeriodStart, team.CycleFixed, team.MaxBudget != nil && *team.MaxBudget == 75)
		}
		return
	}
	t.Fatal("未找到待配置的财务团队")
}

// TestBudgetCycleMixedConfirmation 在独立库模拟升级前保留的一份人工表，给同一人再发布同起止时间的自动表。
// 真实路由补确认只能写入人工周期，重复调度后两笔仍各发一次。业务时间与旧版数据由夹具自动清理。
func TestBudgetCycleMixedConfirmation(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	const end = "2027-02-19T00:00:00Z"
	body := manualDraftBody(f, end)
	h.ok("PUT", "/budget-cycles", f.admin, map[string]any{
		"organization_id": f.org, "revision": 0, "from_forms": true, "enabled": true, "add_window": true,
		"schedule":       map[string]any{"day": 0, "hour": 0, "minute": 0, "timezone": "Asia/Shanghai"},
		"default_budget": 0, "user_ids": []string{}, "overrides": []any{}, "manual_start": body["period_start"], "manual_end": end,
	})
	var oldID string
	for _, title := range []string{"Legacy", "Automatic"} {
		body["title"] = title
		form := h.ok("POST", "/monthly-forms", f.admin, body).json()["form"].(map[string]any)
		id := strField(form, "id")
		h.ok("POST", "/monthly-forms/"+id+"/publish", f.admin, map[string]any{"revision": form["revision"]})
		if title == "Legacy" {
			oldID = id
			// 新版不允许发布人工表。只对本测试新建的表还原升级前的发布方式。
			if _, err := h.db.Engine.Exec("UPDATE monthly_forms SET auto_publisher='' WHERE id=?", id); err != nil {
				t.Fatal(err)
			}
		}
	}
	f.setTime("2027-02-16T00:00:00Z")
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	v := h.ok("GET", "/cycle-studio?organization_id="+f.org, f.admin, nil).json()
	var token string
	for _, row := range listField(v, "rows") {
		if row["form"] == oldID && row["state"] == "waiting" {
			token = strField(row, "token")
		}
	}
	if token == "" {
		t.Fatalf("找不到人工待确认的行 %v", v["rows"])
	}
	in := map[string]any{"organization_id": f.org, "tokens": []string{token}, "action": "preflight", "receipt": "legacy-preview", "reason": "补发旧表"}
	h.ok("POST", "/cycle-studio", f.admin, in)
	in["action"], in["receipt"], in["previous"] = "confirm", "legacy-pay", "legacy-preview"
	h.ok("POST", "/cycle-studio", f.admin, in)
	if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
		t.Fatal(err)
	}
	rows := f.periods(f.admin)
	if len(rows) != 2 {
		t.Fatalf("补发后周期数量错误 %v", rows)
	}
	for _, p := range rows {
		if p["status"] != "active" || p["total_budget"] != float64(100) {
			t.Fatalf("旧人工表不能覆盖同一时段的自动发放 %v", p)
		}
	}
}
