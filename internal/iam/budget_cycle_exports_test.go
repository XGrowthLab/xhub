package iam

import (
	"encoding/json"
	"math"
	"sync"
	"testing"
	"time"
)

// budgetCycleExportFixture 通过真实配置、执行和调整入口建立两期两人账本；testDB的独立schema负责完整清理。
// 返回夹具和第一期开始时间，账单通过RecordUsageExact持久化，测试不直接伪造消费汇总。
func budgetCycleExportFixture(t *testing.T) (*monthlyFixture, time.Time) {
	t.Helper()
	f := newMonthlyFixture(t)
	now := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	in := BudgetCycleInput{Enabled: true, Schedule: BudgetCycleSchedule{Day: 5, Timezone: "UTC"}, DefaultBudget: 100, UserIDs: []string{f.alice.ID, f.bob.ID}}
	view, err := f.db.SaveBudgetCycle(t.Context(), f.admin, f.org.ID, in, now)
	if err != nil {
		t.Fatal(err)
	}
	start := view.Policy.EffectiveAt
	if err = f.db.ReconcileManagedBudgetCycles(t.Context(), start); err != nil {
		t.Fatal(err)
	}
	periods, err := f.db.ListBudgetCyclePeriods(t.Context(), f.admin, f.org.ID, start)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range periods {
		if p.UserID == f.alice.ID {
			if _, err = f.db.AdjustBudgetCycle(t.Context(), f.admin, f.org.ID, p.ID, BudgetCycleAdjustmentInput{Amount: 25, Reason: "Original 原因", IdempotencyKey: "export-adjust", Revision: p.Revision}, start.Add(time.Hour)); err != nil {
				t.Fatal(err)
			}
		}
	}
	if err = f.db.ReconcileManagedBudgetCycles(t.Context(), start.AddDate(0, 1, 0)); err != nil {
		t.Fatal(err)
	}
	records := []UsageRecord{
		{RequestID: "cycle-export-before", TS: time.Date(2027, 1, 31, 0, 0, 0, 0, time.UTC), UserID: f.alice.ID, TeamID: f.team.ID, OrganizationID: f.org.ID, OwnerType: "personal", Cost: 1.25, PromptTokens: 10, CompletionTokens: 20, TeamAlias: "Research"},
		{RequestID: "cycle-export-old", TS: time.Date(2027, 2, 1, 0, 0, 0, 0, time.UTC), UserID: f.alice.ID, TeamID: f.second.ID, OrganizationID: f.org.ID, OwnerType: "personal", Cost: 2.5, PromptTokens: 10, CompletionTokens: 20, TeamAlias: "Historical Sales"},
		{RequestID: "cycle-export-new", TS: time.Date(2027, 2, 6, 0, 0, 0, 0, time.UTC), UserID: f.alice.ID, TeamID: f.team.ID, OrganizationID: f.org.ID, OwnerType: "personal", Cost: 3, PromptTokens: 11, CompletionTokens: 21, TeamAlias: "Research"},
	}
	if err = f.db.RecordUsageExact(t.Context(), records); err != nil {
		t.Fatal(err)
	}
	return f, start
}

// budgetCycleExportCost 汇总独立用量行用于验证选定范围；不累计Periods额度，避免测试沿用错误的跨期相加口径。
func budgetCycleExportCost(report *BudgetCycleReport) float64 {
	var cost float64
	for _, row := range report.Usage {
		cost += row.CostUSD
	}
	return cost
}

// TestBudgetCycleExportSnapshots 验证自然月跨两周期时额度分列、零用量保留、旧部门与迟到入账不改旧版；隔离schema自动清理。
func TestBudgetCycleExportSnapshots(t *testing.T) {
	f, _ := budgetCycleExportFixture(t)
	start := time.Date(2027, 2, 1, 0, 0, 0, 0, time.UTC)
	end := start.AddDate(0, 1, 0)
	report, err := f.db.CreateBudgetCycleExport(t.Context(), f.admin, f.org.ID, start, end)
	if err != nil {
		t.Fatal(err)
	}
	if len(report.Periods) != 4 || len(report.Adjustments) != 1 || budgetCycleExportCost(&report.BudgetCycleReport) != 5.5 {
		t.Fatalf("跨期导出统计错误: %+v", report)
	}
	seenOld, seenNew := false, false
	for _, p := range report.Periods {
		if p.UserID == f.alice.ID {
			if p.StartAt.Before(start) {
				seenOld = p.TotalBudget == 125
			} else {
				seenNew = p.TotalBudget == 100
			}
		}
	}
	if !seenOld || !seenNew {
		t.Fatal("临时额度未按周期分别列出")
	}
	if report.Adjustments[0].Reason != "Original 原因" || report.Adjustments[0].ActorName != "Administrator" {
		t.Fatal("调整原因或操作人姓名未保留")
	}
	late := UsageRecord{RequestID: "cycle-export-late", TS: start.Add(2 * time.Hour), UserID: f.alice.ID, TeamID: f.team.ID, OrganizationID: f.org.ID, OwnerType: "personal", Cost: 4}
	if err = f.db.RecordUsageExact(t.Context(), []UsageRecord{late}); err != nil {
		t.Fatal(err)
	}
	next, err := f.db.CreateBudgetCycleExport(t.Context(), f.admin, f.org.ID, start, end)
	if err != nil || next.Version != 2 || budgetCycleExportCost(&next.BudgetCycleReport) != 9.5 {
		t.Fatalf("新版未包含迟到账单: %+v %v", next, err)
	}
	old, err := f.db.GetBudgetCycleExport(t.Context(), f.admin, report.ID)
	if err != nil || budgetCycleExportCost(&old.BudgetCycleReport) != 5.5 {
		t.Fatalf("旧版报表发生变化: %+v %v", old, err)
	}
	// 第一阶段月度用量导出必须沿用同一个日期与人员范围附带周期台账。
	in := monthlyTestInput(start)
	in.Month = "2027-02"
	in.Timezone = "UTC"
	in.PeriodStart = start
	in.PeriodEnd = end
	in.OpensAt = start.Add(-48 * time.Hour)
	in.ClosesAt = start
	in.UserIDs = []string{f.alice.ID}
	in.TeamIDs = nil
	form, err := f.db.CreateMonthlyForm(t.Context(), f.admin, f.org.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	form, err = f.db.PublishMonthlyForm(t.Context(), f.admin, form.ID, form.Revision)
	if err != nil {
		t.Fatal(err)
	}
	monthly, err := f.db.CreateMonthlyExport(t.Context(), f.admin, form.ID, "usage")
	if err != nil || monthly.CycleReport == nil {
		t.Fatalf("月度表未附周期报表: %v", err)
	}
	if len(monthly.CycleReport.Periods) != 2 || budgetCycleExportCost(monthly.CycleReport) != 9.5 {
		t.Fatal("月度导出泄露非参与者或错用周期时间")
	}
	if _, err = f.db.GetMonthlyExport(t.Context(), f.admin, monthly.ID); err != nil {
		t.Fatalf("周期附表历史下载失败: %v", err)
	}
}

// TestBudgetCycleExportPermissions 验证财务团队范围同时约束周期快照部门和消费部门，撤权/跨组织/API Key全部拒绝；schema清理。
func TestBudgetCycleExportPermissions(t *testing.T) {
	f, _ := budgetCycleExportFixture(t)
	start := time.Date(2027, 2, 1, 0, 0, 0, 0, time.UTC)
	end := start.AddDate(0, 1, 0)
	role := monthlyGrantFixture(t, f, []MonthlyGrant{{Action: "usage.export", TeamIDs: []string{f.team.ID}}})
	actor := Actor{ID: f.finance.ID, Kind: "session"}
	report, err := f.db.CreateBudgetCycleExport(t.Context(), actor, f.org.ID, start, end)
	if err != nil || len(report.Periods) != 2 || budgetCycleExportCost(&report.BudgetCycleReport) != 3 {
		t.Fatalf("财务部门导出越权或遗漏: %+v %v", report, err)
	}
	for _, row := range report.Usage {
		if row.TeamID != f.team.ID {
			t.Fatal("消费部门越权")
		}
	}
	for _, by := range []Actor{{ID: f.outsider.ID, Kind: "session"}, {ID: f.finance.ID, Kind: "key"}, {ID: f.alice.ID, Kind: "session"}} {
		if _, err = f.db.GetBudgetCycleExport(t.Context(), by, report.ID); err == nil {
			t.Fatal("无导出权限仍能按编号下载")
		}
	}
	if err = f.db.DeleteMonthlyRole(t.Context(), f.admin, f.org.ID, role.ID, role.Revision); err != nil {
		t.Fatal(err)
	}
	if _, err = f.db.GetBudgetCycleExport(t.Context(), actor, report.ID); err == nil {
		t.Fatal("撤权后的旧版下载未拒绝")
	}
}

// TestBudgetCycleExportTransferredScope 验证仅授权新部门时不能静默遗漏跨部门真实消费；完整授权可导出，失败不残留版本，schema清理。
func TestBudgetCycleExportTransferredScope(t *testing.T) {
	f, _ := budgetCycleExportFixture(t)
	start := time.Date(2027, 2, 1, 0, 0, 0, 0, time.UTC)
	end := start.AddDate(0, 1, 0)
	role := monthlyGrantFixture(t, f, []MonthlyGrant{{Action: "usage.export", TeamIDs: []string{f.second.ID}}})
	actor := Actor{ID: f.finance.ID, Kind: "session"}
	_, err := f.db.CreateBudgetCycleExport(t.Context(), actor, f.org.ID, start, end)
	monthlyAssertError(t, err, "budget_cycle_report_scope_conflict", "usage.export")
	count, err := f.db.Engine.Count(new(budgetCycleExportRecord))
	if err != nil || count != 0 {
		t.Fatalf("不完整报表留下快照: %d %v", count, err)
	}
	_, err = f.db.SaveMonthlyRole(t.Context(), f.admin, f.org.ID, role.ID, MonthlyRoleInput{Name: role.Name, Revision: role.Revision, Grants: []MonthlyGrant{{Action: "usage.export", TeamIDs: []string{f.team.ID, f.second.ID}}}})
	if err != nil {
		t.Fatal(err)
	}
	report, err := f.db.CreateBudgetCycleExport(t.Context(), actor, f.org.ID, start, end)
	if err != nil || budgetCycleExportCost(&report.BudgetCycleReport) != 5.5 {
		t.Fatalf("完整授权遗漏跨部门消费: %+v %v", report, err)
	}
}

// TestBudgetCycleExportAtomicVersions 验证两个并发快照版本唯一且审计失败不会留下新版本；独立schema和连接由fixture回收。
func TestBudgetCycleExportAtomicVersions(t *testing.T) {
	f, _ := budgetCycleExportFixture(t)
	start := time.Date(2027, 2, 1, 0, 0, 0, 0, time.UTC)
	end := start.AddDate(0, 1, 0)
	var wg sync.WaitGroup
	versions := make(chan int64, 2)
	errs := make(chan error, 2)
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			out, err := f.db.CreateBudgetCycleExport(t.Context(), f.admin, f.org.ID, start, end)
			errs <- err
			if err == nil {
				versions <- out.Version
			}
		}()
	}
	wg.Wait()
	close(errs)
	close(versions)
	seen := map[int64]bool{}
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	for version := range versions {
		if seen[version] {
			t.Fatal("并发快照版本重复")
		}
		seen[version] = true
	}
	if len(seen) != 2 {
		t.Fatal("并发导出丢失")
	}
	if _, err := f.db.Engine.Exec("ALTER TABLE audit_logs ADD CONSTRAINT cycle_export_audit_fail CHECK(action <> 'budget_cycle.export') NOT VALID"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.CreateBudgetCycleExport(t.Context(), f.admin, f.org.ID, start, end); err == nil {
		t.Fatal("审计失败仍返回成功")
	}
	count, err := f.db.Engine.Count(new(budgetCycleExportRecord))
	if err != nil || count != 2 {
		t.Fatalf("审计失败留下快照: %d %v", count, err)
	}
}

// TestBudgetCycleExportValidation 验证非法时间、金额和跨组织/孤立引用快照在编码前拒绝，合法空报表可导出；无需外部服务或清理。
func TestBudgetCycleExportValidation(t *testing.T) {
	start := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	end := start.AddDate(0, 1, 0)
	for _, v := range []struct{ a, b time.Time }{{time.Time{}, end}, {start, start}, {end, start}, {start, start.Add(367 * 24 * time.Hour)}} {
		if validateBudgetCycleExportRange(v.a, v.b) == nil {
			t.Fatal("非法区间未拒绝")
		}
	}
	valid := BudgetCycleReport{OrganizationID: "org", RangeStart: start, RangeEnd: end, Periods: []BudgetCyclePeriod{{ID: "p", OrganizationID: "org", UserID: "u", TeamID: "t", StartAt: start, EndAt: end, BaseBudget: 100, TotalBudget: 100}}, Usage: []BudgetCycleUsage{{PeriodID: "p", UserID: "u", TeamID: "t", CostUSD: 1}}, Adjustments: []BudgetCycleExportAdjustment{{ID: "a", PeriodID: "p", Amount: 1}}}
	if err := validateBudgetCycleReport(&valid); err != nil {
		t.Fatal(err)
	}
	for _, mutate := range []func(*BudgetCycleReport){
		func(r *BudgetCycleReport) { r.Periods[0].OrganizationID = "other" }, func(r *BudgetCycleReport) { r.Periods = append(r.Periods, r.Periods[0]) },
		func(r *BudgetCycleReport) { r.Periods[0].BaseBudget = math.NaN() }, func(r *BudgetCycleReport) { r.Usage[0].PeriodID = "missing" },
		func(r *BudgetCycleReport) { r.Usage[0].CostUSD = math.Inf(1) }, func(r *BudgetCycleReport) { r.Adjustments[0].PeriodID = "missing" },
	} {
		data, _ := json.Marshal(valid)
		var copy BudgetCycleReport
		_ = json.Unmarshal(data, &copy)
		mutate(&copy)
		if validateBudgetCycleReport(&copy) == nil {
			t.Fatal("损坏快照未拒绝")
		}
	}
	access := &monthlyAccess{OrganizationID: "org", Grants: []MonthlyGrant{{Action: "usage.export", TeamIDs: []string{"other"}}}}
	if budgetCycleReportAccess(access, &valid) == nil {
		t.Fatal("快照权限未检查部门")
	}
}
