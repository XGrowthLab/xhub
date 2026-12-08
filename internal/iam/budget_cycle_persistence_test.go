package iam

import (
	"context"
	"errors"
	"math"
	"sync"
	"testing"
	"time"
)

// cycleTestInput 创建固定未来UTC自然月配置，避免依赖机器日期；金额及名单显式输入，隔离夹具自动清理数据。
func cycleTestInput(ids ...string) BudgetCycleInput {
	return BudgetCycleInput{Schedule: BudgetCycleSchedule{Day: 1, Timezone: "UTC"}, DefaultBudget: 100, UserIDs: ids, Overrides: []BudgetCycleOverride{}, Enabled: true}
}

// cycleTestError 断言稳定业务错误码而非含糊的非空错误；供权限、冲突、失败路径共用，无数据副作用。
func cycleTestError(t *testing.T, err error, code string) {
	t.Helper()
	var e *MonthlyError
	if !errors.As(err, &e) || e.Code != code {
		t.Fatalf("业务错误应为 %s，实际 %v", code, err)
	}
}

// cycleTestActivate 通过正式配置及执行方法生成首个当前周期；返回台账和边界，隔离schema清理全部数据。
func cycleTestActivate(t *testing.T, f *monthlyFixture, ids ...string) (BudgetCyclePeriod, time.Time) {
	t.Helper()
	now := time.Date(2035, 1, 15, 12, 0, 0, 0, time.UTC)
	view, err := f.db.SaveBudgetCycle(t.Context(), f.admin, f.org.ID, cycleTestInput(ids...), now)
	if err != nil {
		t.Fatal(err)
	}
	at := view.Policy.EffectiveAt
	if err = f.db.ReconcileManagedBudgetCycles(t.Context(), at); err != nil {
		t.Fatal(err)
	}
	rows, err := f.db.ListBudgetCyclePeriods(t.Context(), f.admin, f.org.ID, at)
	if err != nil || len(rows) != len(ids) {
		t.Fatalf("首周期未执行: %+v %v", rows, err)
	}
	return rows[0], at
}

// cycleTestUsage 以真实计费入口提交冻结身份、原始开始时间的合成账单；用于跨期与去重，不调用外部模型。
func cycleTestUsage(t *testing.T, f *monthlyFixture, id string, at time.Time, cost float64) {
	t.Helper()
	r := UsageRecord{RequestID: id, TS: at, UserID: f.alice.ID, TeamID: f.team.ID, OrganizationID: f.org.ID, OwnerType: OwnerSession, Model: "cycle-test", Cost: cost, PromptTokens: 3, CompletionTokens: 2}
	if err := f.db.RecordUsageExact(t.Context(), []UsageRecord{r}); err != nil {
		t.Fatalf("真实账单持久化失败: %v", err)
	}
}

// TestBudgetCycleInputValidation 覆盖金额、名单、覆盖项及日期正常/边界/失败；纯函数不使用数据库、不改变原始输入。
func TestBudgetCycleInputValidation(t *testing.T) {
	in := cycleTestInput("b", "a")
	in.Overrides = []BudgetCycleOverride{{UserID: "b", Budget: 0}}
	got, err := normalizeBudgetCycleInput(in)
	if err != nil || got.UserIDs[0] != "a" || budgetCycleBase(got, "b") != 0 || budgetCycleBase(got, "a") != 100 {
		t.Fatalf("规范化失败: %+v %v", got, err)
	}
	if in.UserIDs[0] != "b" {
		t.Fatal("规范化修改了调用方切片")
	}
	cases := []struct {
		name   string
		change func(*BudgetCycleInput)
	}{
		{"负额度", func(i *BudgetCycleInput) { i.DefaultBudget = -1 }}, {"无限额度", func(i *BudgetCycleInput) { i.DefaultBudget = math.Inf(1) }}, {"无数值", func(i *BudgetCycleInput) { i.DefaultBudget = math.NaN() }}, {"无成员", func(i *BudgetCycleInput) { i.UserIDs = nil }}, {"重复成员", func(i *BudgetCycleInput) { i.UserIDs = []string{"a", "a"} }}, {"空成员", func(i *BudgetCycleInput) { i.UserIDs = []string{" "} }}, {"跨名单覆盖", func(i *BudgetCycleInput) { i.Overrides = []BudgetCycleOverride{{UserID: "other", Budget: 1}} }}, {"重复覆盖", func(i *BudgetCycleInput) {
			i.Overrides = []BudgetCycleOverride{{UserID: "a", Budget: 1}, {UserID: "a", Budget: 2}}
		}}, {"非法日期", func(i *BudgetCycleInput) { i.Schedule.Day = 32 }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			i := cycleTestInput("a")
			tc.change(&i)
			if _, err := normalizeBudgetCycleInput(i); err == nil {
				t.Fatal("非法配置未拒绝")
			}
		})
	}
	adjust := BudgetCycleAdjustmentInput{Amount: 1, Reason: "Monthly allowance case", IdempotencyKey: "test", Revision: 1}
	if err = validateBudgetCycleAdjustment(adjust); err != nil {
		t.Fatal(err)
	}
	for _, amount := range []float64{0, math.NaN(), math.Inf(1), 1e13} {
		i := adjust
		i.Amount = amount
		if validateBudgetCycleAdjustment(i) == nil {
			t.Fatal("非法调整金额未拒绝")
		}
	}
	adjust.Reason = " "
	if validateBudgetCycleAdjustment(adjust) == nil {
		t.Fatal("空理由未拒绝")
	}
	adjust.Reason = "valid"
	adjust.IdempotencyKey = " "
	if validateBudgetCycleAdjustment(adjust) == nil {
		t.Fatal("空幂等键未拒绝")
	}
}

// TestBudgetCycleLifecycleAndLateUsage 验证未来排期、真实消费、并发幂等提额、自动续期及迟到旧账单不扣新周期。
// 前置真实隔离PostgreSQL；所有用户/账单由夹具清理，父级累计消费及原软预算语义保持不变。
func TestBudgetCycleLifecycleAndLateUsage(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	now := time.Date(2035, 1, 15, 12, 0, 0, 0, time.UTC)
	view, err := f.db.SaveBudgetCycle(ctx, f.admin, f.org.ID, cycleTestInput(f.alice.ID), now)
	if err != nil {
		t.Fatal(err)
	}
	if len(view.Periods) != 0 || !view.Policy.EffectiveAt.Equal(time.Date(2035, 2, 1, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("首次未排到完整未来周期: %+v", view)
	}
	u, _ := f.db.GetUser(ctx, f.alice.ID)
	if *u.MaxBudget != 1000 {
		t.Fatal("保存规则立即改变旧额度")
	}
	if err = f.db.CheckBudgetCycleReady(ctx, f.alice.ID, now); err != nil {
		t.Fatal("首次生效前误阻断", err)
	}
	cycleTestUsage(t, f, "pre-cycle", view.Policy.EffectiveAt.Add(-time.Hour), 20)
	at := view.Policy.EffectiveAt
	if err = f.db.CheckBudgetCycleReady(ctx, f.alice.ID, at); err != nil {
		t.Fatal("准入未惰性执行", err)
	}
	cycleTestUsage(t, f, "first-cycle", at.Add(time.Minute), 30)
	rows, err := f.db.ListBudgetCyclePeriods(ctx, f.admin, f.org.ID, at.Add(time.Hour))
	if err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
	p := rows[0]
	if p.BaseBudget != 100 || p.Spend != 30 || p.Requests != 1 || p.PromptTokens != 3 || p.Timezone != "UTC" {
		t.Fatalf("原始账单统计错误: %+v", p)
	}
	in := BudgetCycleAdjustmentInput{Amount: 50, Reason: "One-month increase", IdempotencyKey: "same-retry", Revision: p.Revision}
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, err := f.db.AdjustBudgetCycle(context.Background(), f.admin, f.org.ID, p.ID, in, at.Add(time.Hour))
			results <- err
		}()
	}
	wg.Wait()
	close(results)
	for err := range results {
		if err != nil {
			t.Fatal("幂等并发调整失败", err)
		}
	}
	changed, err := f.db.AdjustBudgetCycle(ctx, f.admin, f.org.ID, p.ID, in, at.Add(time.Hour))
	if err != nil || changed.Adjustment != 50 || changed.TotalBudget != 150 {
		t.Fatalf("重复调整错误: %+v %v", changed, err)
	}
	conflict := in
	conflict.Amount = 51
	_, err = f.db.AdjustBudgetCycle(ctx, f.admin, f.org.ID, p.ID, conflict, at)
	cycleTestError(t, err, "budget_cycle_conflict")
	decrease := BudgetCycleAdjustmentInput{Amount: -140, Reason: "Too low", IdempotencyKey: "decrease", Revision: changed.Revision}
	_, err = f.db.AdjustBudgetCycle(ctx, f.admin, f.org.ID, p.ID, decrease, at)
	cycleTestError(t, err, "budget_cycle_allocation")
	if err = f.db.ReconcileManagedBudgetCycles(ctx, p.EndAt); err != nil {
		t.Fatal(err)
	}
	cycleTestUsage(t, f, "late-old", at.Add(2*time.Hour), 7)
	cycleTestUsage(t, f, "late-old", at.Add(2*time.Hour), 7)
	cycleTestUsage(t, f, "next-cycle", p.EndAt.Add(time.Minute), 5)
	u, err = f.db.GetUser(ctx, f.alice.ID)
	if err != nil || *u.MaxBudget != 100 || u.Spend != 5 || !u.BudgetPeriodStart.Equal(p.EndAt) {
		t.Fatalf("跨期投影错误 %+v %v", u, err)
	}
	rows, err = f.db.ListBudgetCyclePeriods(ctx, f.admin, f.org.ID, p.EndAt.Add(time.Hour))
	if err != nil || len(rows) != 2 || rows[0].Spend != 5 || rows[1].Spend != 37 || rows[1].Adjustment != 50 || rows[1].Status != "closed" {
		t.Fatalf("历史台账被覆写或重复扣费: %+v %v", rows, err)
	}
	_, err = f.db.AdjustBudgetCycle(ctx, f.admin, f.org.ID, p.ID, BudgetCycleAdjustmentInput{Amount: 1, Reason: "Expired", IdempotencyKey: "expired", Revision: changed.Revision}, p.EndAt)
	cycleTestError(t, err, "budget_cycle_not_ready")
	var team Team
	_, _ = f.db.Engine.ID(f.team.ID).Get(&team)
	if team.Spend != 62 {
		t.Fatalf("父级累计消费被重置 %v", team.Spend)
	}
}

// TestBudgetCycleAllocationFailureIsolation 验证执行前容量变化导致完整blocked、旧临时额度不能续用、账单和其他组织继续处理。
// 管理员修复父级容量后同周期幂等恢复，消费统计不丢失；全部数据在隔离schema自动删除。
func TestBudgetCycleAllocationFailureIsolation(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	now := time.Date(2035, 1, 15, 0, 0, 0, 0, time.UTC)
	view, err := f.db.SaveBudgetCycle(ctx, f.admin, f.org.ID, cycleTestInput(f.alice.ID, f.bob.ID), now)
	if err != nil {
		t.Fatal(err)
	}
	// 模拟保存配置后父级容量被其他消费占用，不能把预览当作永久预留。
	if _, err = f.db.Engine.Exec("UPDATE teams SET max_budget=1000,spend=950 WHERE id=?", f.team.ID); err != nil {
		t.Fatal(err)
	}
	other, err := f.db.SaveBudgetCycle(ctx, f.admin, f.otherOrg.ID, cycleTestInput(f.outsider.ID), now)
	if err != nil {
		t.Fatal(err)
	}
	at := view.Policy.EffectiveAt
	if err = f.db.ReconcileManagedBudgetCycles(ctx, at); err != nil {
		t.Fatal("业务blocked污染后台全局错误", err)
	}
	rows, err := f.db.ListBudgetCyclePeriods(ctx, f.admin, f.org.ID, at)
	if err != nil || len(rows) != 2 || rows[0].Status != "blocked" || rows[1].Status != "blocked" {
		t.Fatalf("未原子阻断: %+v %v", rows, err)
	}
	u, _ := f.db.GetUser(ctx, f.bob.ID)
	if *u.MaxBudget != 1000 || u.BudgetPeriodStart != nil {
		t.Fatal("执行失败保留了部分用户投影")
	}
	cycleTestError(t, f.db.CheckBudgetCycleReady(ctx, f.alice.ID, at), "budget_cycle_allocation")
	if err = f.db.CheckBudgetCycleReady(ctx, f.outsider.ID, other.Policy.EffectiveAt); err != nil {
		t.Fatal("无关组织受阻", err)
	}
	cycleTestUsage(t, f, "late-blocked", at.Add(-time.Minute), 2)
	if _, err = f.db.Engine.Exec("UPDATE teams SET max_budget=NULL WHERE id=?", f.team.ID); err != nil {
		t.Fatal(err)
	}
	if err = f.db.CheckBudgetCycleReady(ctx, f.alice.ID, at.Add(time.Minute)); err != nil {
		t.Fatal("容量恢复后未重试", err)
	}
	rows, _ = f.db.ListBudgetCyclePeriods(ctx, f.admin, f.org.ID, at.Add(time.Minute))
	for _, p := range rows {
		if p.Status != "active" || p.Spend != 0 {
			t.Fatalf("失败周期恢复错误: %+v", p)
		}
	}
}

// TestBudgetCyclePermissionsAndLegacyGuards 验证本人/团队/组织边界，旧单人批量团队编辑不能越过周期流水。
// 只赋予旧团队管理员角色，不依赖新财务角色；失败更新应完整回滚并由夹具清理。
func TestBudgetCyclePermissionsAndLegacyGuards(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	p, at := cycleTestActivate(t, f, f.alice.ID, f.bob.ID)
	actor := Actor{ID: f.alice.ID, Kind: "session"}
	view, err := f.db.GetBudgetCycle(ctx, actor, f.org.ID, at)
	if err != nil || view.Policy != nil || len(view.Members) != 0 || len(view.Periods) != 1 || view.CanManage {
		t.Fatalf("本人读取泄漏配置: %+v %v", view, err)
	}
	_, err = f.db.GetBudgetCycle(ctx, Actor{ID: f.outsider.ID, Kind: "session"}, f.org.ID, at)
	cycleTestError(t, err, "monthly_forbidden")
	_, err = f.db.SaveBudgetCycle(ctx, actor, f.org.ID, cycleTestInput(f.alice.ID), at)
	cycleTestError(t, err, "monthly_forbidden")
	rows, _ := f.db.ListBudgetCyclePeriods(ctx, f.admin, f.org.ID, at)
	for _, row := range rows {
		if row.UserID == f.alice.ID {
			p = row
		}
	}
	adjustment := BudgetCycleAdjustmentInput{Amount: 5, Reason: "Permission test", IdempotencyKey: "permission", Revision: p.Revision}
	_, err = f.db.AdjustBudgetCycle(ctx, actor, f.org.ID, p.ID, adjustment, at)
	cycleTestError(t, err, "monthly_forbidden")
	amount := quotaLimit(120)
	day := 1
	_, err = f.db.AdminUpdateUser(ctx, f.admin, f.alice.ID, UserUpdate{MaxBudget: &amount})
	cycleTestError(t, err, "budget_cycle_managed")
	_, err = f.db.AdminUpdateUser(ctx, f.admin, f.alice.ID, UserUpdate{BudgetResetDay: &day})
	cycleTestError(t, err, "budget_cycle_managed")
	_, err = f.db.AdminBulkUserBudgets(ctx, f.admin, BulkUserBudgetInput{Users: []UserBudgetUpdate{{UserID: f.bob.ID, MaxBudget: amount}, {UserID: f.alice.ID, MaxBudget: amount}}})
	cycleTestError(t, err, "budget_cycle_managed")
	err = f.db.SetMemberRoleBudget(ctx, f.admin, f.team.ID, f.alice.ID, TeamMember, &amount)
	cycleTestError(t, err, "budget_cycle_managed")
	name := "New display name"
	if _, err = f.db.AdminUpdateUser(ctx, f.admin, f.alice.ID, UserUpdate{Name: &name}); err != nil {
		t.Fatal("非额度编辑误阻断", err)
	}
	if _, err = f.db.Engine.Exec("UPDATE team_members SET role=? WHERE user_id=?", TeamAdmin, f.finance.ID); err != nil {
		t.Fatal(err)
	}
	finance := Actor{ID: f.finance.ID, Kind: "session"}
	visible, err := f.db.ListBudgetCyclePeriods(ctx, finance, f.org.ID, at)
	if err != nil || len(visible) != 1 || visible[0].UserID != f.alice.ID || !visible[0].CanAdjust {
		t.Fatalf("团队管理范围错误: %+v %v", visible, err)
	}
	if _, err = f.db.AdjustBudgetCycle(ctx, finance, f.org.ID, p.ID, adjustment, at); err != nil {
		t.Fatal("既有团队预算权限未保留", err)
	}
	if err = f.db.RemoveMember(ctx, f.admin, f.team.ID, f.alice.ID); err != nil {
		t.Fatal(err)
	}
	cycleTestError(t, f.db.CheckBudgetCycleReady(ctx, f.alice.ID, at), "budget_cycle_ownership")
	_, err = f.db.AdminUpdateUser(ctx, f.admin, f.alice.ID, UserUpdate{MaxBudget: &amount})
	cycleTestError(t, err, "budget_cycle_managed")
}

// TestBudgetCycleScheduleChangeStopAndDowntime 验证规则编辑保持当前end、短过渡窗口、停续期与停机多月不累积额度。
// 使用传入时钟跳转，无实际等待；历史账单不改写，所有行由隔离schema自动清理。
func TestBudgetCycleScheduleChangeStopAndDowntime(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	p, at := cycleTestActivate(t, f, f.alice.ID)
	in := cycleTestInput(f.alice.ID)
	in.Schedule.Day = 15
	in.Revision = 1
	in.DefaultBudget = 200
	view, err := f.db.SaveBudgetCycle(ctx, f.admin, f.org.ID, in, at.Add(time.Hour))
	if err != nil || !view.Policy.EffectiveAt.Equal(p.EndAt) {
		t.Fatalf("编辑缩短当前周期: %+v %v", view, err)
	}
	if err = f.db.ReconcileManagedBudgetCycles(ctx, p.EndAt); err != nil {
		t.Fatal(err)
	}
	rows, _ := f.db.ListBudgetCyclePeriods(ctx, f.admin, f.org.ID, p.EndAt)
	if len(rows) != 2 || !rows[0].StartAt.Equal(p.EndAt) || rows[0].EndAt.Day() != 15 || rows[0].BaseBudget != 200 {
		t.Fatalf("过渡窗口错误: %+v", rows)
	}
	stop := in
	stop.Revision = 2
	stop.Enabled = false
	view, err = f.db.SaveBudgetCycle(ctx, f.admin, f.org.ID, stop, p.EndAt.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if err = f.db.CheckBudgetCycleReady(ctx, f.alice.ID, p.EndAt.Add(2*time.Hour)); err != nil {
		t.Fatal("禁用提前截断当前周期", err)
	}
	cycleTestError(t, f.db.CheckBudgetCycleReady(ctx, f.alice.ID, view.Policy.EffectiveAt), "budget_cycle_not_ready")
	resume := stop
	resume.Enabled = true
	resume.Revision = 3
	later := time.Date(2035, 8, 20, 0, 0, 0, 0, time.UTC)
	view, err = f.db.SaveBudgetCycle(ctx, f.admin, f.org.ID, resume, later)
	if err != nil {
		t.Fatal(err)
	}
	cycleTestError(t, f.db.CheckBudgetCycleReady(ctx, f.alice.ID, later), "budget_cycle_not_ready")
	far := time.Date(2036, 2, 20, 0, 0, 0, 0, time.UTC)
	if err = f.db.ReconcileManagedBudgetCycles(ctx, far); err != nil {
		t.Fatal(err)
	}
	rows, _ = f.db.ListBudgetCyclePeriods(ctx, f.admin, f.org.ID, far)
	if len(rows) != 3 || rows[0].StartAt.Month() != time.February || rows[0].StartAt.Day() != 15 {
		t.Fatalf("停机补发历史多期额度: %+v", rows)
	}
	u, _ := f.db.GetUser(ctx, f.alice.ID)
	if *u.MaxBudget != 200 || u.Spend != 0 {
		t.Fatal("停机金额累计错误")
	}
}

// TestBudgetCyclePreviewConflicts 验证预览识别独立个人刷新、跨组织及父级不足，保存拒绝且不默默接管旧规则。
// 使用真实旧入口创建刷新配置，取消不清消费；测试完成清理整个隔离schema。
func TestBudgetCyclePreviewConflicts(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	now := time.Date(2035, 1, 15, 0, 0, 0, 0, time.UTC)
	day := 1
	if _, err := f.db.AdminUpdateUser(ctx, f.admin, f.alice.ID, UserUpdate{BudgetResetDay: &day}); err != nil {
		t.Fatal(err)
	}
	in := cycleTestInput(f.alice.ID)
	preview, err := f.db.PreviewBudgetCycle(ctx, f.admin, f.org.ID, in, now)
	if err != nil || preview.CanApply || len(preview.Issues) != 1 || preview.Issues[0].Code != "budget_cycle_personal_reset" {
		t.Fatalf("个人刷新冲突未明确: %+v %v", preview, err)
	}
	_, err = f.db.SaveBudgetCycle(ctx, f.admin, f.org.ID, in, now)
	cycleTestError(t, err, "budget_cycle_personal_reset")
	in = cycleTestInput(f.outsider.ID)
	preview, err = f.db.PreviewBudgetCycle(ctx, f.admin, f.org.ID, in, now)
	if err != nil || preview.CanApply || preview.Issues[0].Code != "budget_cycle_ownership" {
		t.Fatalf("跨组织未拒绝: %+v %v", preview, err)
	}
	in = cycleTestInput(f.bob.ID)
	if _, err = f.db.Engine.Exec("UPDATE teams SET max_budget=1000,spend=950 WHERE id=?", f.second.ID); err != nil {
		t.Fatal(err)
	}
	preview, err = f.db.PreviewBudgetCycle(ctx, f.admin, f.org.ID, in, now)
	if err != nil || preview.CanApply || preview.Issues[0].Code != "budget_cycle_allocation" {
		t.Fatalf("父级容量未预警: %+v %v", preview, err)
	}
	in.Revision = 9
	_, err = f.db.PreviewBudgetCycle(ctx, f.admin, f.org.ID, in, now)
	cycleTestError(t, err, "budget_cycle_conflict")
}

// TestBudgetCyclePreviewReadOnlyAndReschedule 验证预览不触发旧到期刷新，首次执行前改日历时门禁跟随新排期，取消可安全撤销。
// 使用真实旧预算行模拟到期，不执行外部调用；隔离schema自动清理全部测试数据。
func TestBudgetCyclePreviewReadOnlyAndReschedule(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	now := time.Date(2035, 1, 15, 0, 0, 0, 0, time.UTC)
	if _, err := f.db.Engine.Exec("UPDATE users SET spend=12,budget_reset_day=1,budget_reset_at=? WHERE id=?", time.Now().Add(-time.Hour), f.finance.ID); err != nil {
		t.Fatal(err)
	}
	in := cycleTestInput(f.alice.ID)
	if _, err := f.db.PreviewBudgetCycle(ctx, f.admin, f.org.ID, in, now); err != nil {
		t.Fatal(err)
	}
	var finance User
	if _, err := f.db.Engine.ID(f.finance.ID).Get(&finance); err != nil || finance.Spend != 12 {
		t.Fatalf("只读预览执行了旧刷新: %+v %v", finance, err)
	}
	view, err := f.db.SaveBudgetCycle(ctx, f.admin, f.org.ID, in, now)
	if err != nil {
		t.Fatal(err)
	}
	first := view.Policy.EffectiveAt
	in.Schedule.Day = 15
	in.Revision = 1
	view, err = f.db.SaveBudgetCycle(ctx, f.admin, f.org.ID, in, now.Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if !view.Policy.EffectiveAt.After(first) {
		t.Fatal("新排期未晚于旧排期")
	}
	if err = f.db.CheckBudgetCycleReady(ctx, f.alice.ID, first.Add(time.Hour)); err != nil {
		t.Fatal("首次改期仍在旧边界误阻断", err)
	}
	in.Enabled = false
	in.Revision = 2
	if _, err = f.db.SaveBudgetCycle(ctx, f.admin, f.org.ID, in, first.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	amount := quotaLimit(1000)
	if _, err = f.db.AdminUpdateUser(ctx, f.admin, f.alice.ID, UserUpdate{MaxBudget: &amount}); err != nil {
		t.Fatal("未执行配置取消仍锁定旧编辑", err)
	}
}

// TestBudgetCycleTransferRejectsBeforeWrite 验证新团队管理员不能修改自己无权读取的历史团队周期，拒绝发生在写入之前。
// 成员移动通过真实删除/添加入口，权限和消费保留；隔离schema清理全部测试数据。
func TestBudgetCycleTransferRejectsBeforeWrite(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	p, at := cycleTestActivate(t, f, f.alice.ID)
	if err := f.db.RemoveMember(ctx, f.admin, f.team.ID, f.alice.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.AddMember(ctx, f.admin, f.second.ID, f.alice.Email, TeamMember); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Engine.Exec("UPDATE team_members SET role=? WHERE user_id=?", TeamAdmin, f.bob.ID); err != nil {
		t.Fatal(err)
	}
	bob := Actor{ID: f.bob.ID, Kind: "session"}
	rows, err := f.db.ListBudgetCyclePeriods(ctx, bob, f.org.ID, at)
	if err != nil || len(rows) != 0 {
		t.Fatalf("新团队泄漏历史周期 %+v %v", rows, err)
	}
	_, err = f.db.AdjustBudgetCycle(ctx, bob, f.org.ID, p.ID, BudgetCycleAdjustmentInput{Amount: 100, Reason: "Moved team", IdempotencyKey: "moved", Revision: p.Revision}, at)
	cycleTestError(t, err, "monthly_forbidden")
	u, _ := f.db.GetUser(ctx, f.alice.ID)
	if *u.MaxBudget != 100 {
		t.Fatal("返回权限失败之前已提交额度")
	}
	if err = f.db.CheckBudgetCycleReady(ctx, f.alice.ID, at); err != nil {
		t.Fatal("同组织转团队错误阻止正常额度", err)
	}
}

// TestBudgetCycleExecutionFailureRestartAndDuplicateWorkers 验证执行中真实SQL异常完整回滚，新DB实例重试与两个worker不会重复刷新消费。
// 故障只注入测试schema触发器；移除触发器并关闭额外连接，夹具删除所有测试对象。
func TestBudgetCycleExecutionFailureRestartAndDuplicateWorkers(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	now := time.Date(2035, 1, 15, 0, 0, 0, 0, time.UTC)
	view, err := f.db.SaveBudgetCycle(ctx, f.admin, f.org.ID, cycleTestInput(f.alice.ID), now)
	if err != nil {
		t.Fatal(err)
	}
	at := view.Policy.EffectiveAt
	if _, err = f.db.Engine.Exec(`CREATE FUNCTION fail_cycle_projection() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.budget_period_start IS DISTINCT FROM OLD.budget_period_start THEN RAISE EXCEPTION 'synthetic cycle interruption'; END IF; RETURN NEW; END $$; CREATE TRIGGER fail_cycle_projection BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION fail_cycle_projection()`); err != nil {
		t.Fatal(err)
	}
	if err = f.db.ReconcileManagedBudgetCycles(ctx, at); err == nil {
		t.Fatal("真实投影存储失败未返回")
	}
	var count int64
	_, _ = f.db.Engine.SQL("SELECT count(*) FROM budget_cycle_periods").Get(&count)
	if count != 0 {
		t.Fatal("失败事务留下部分周期")
	}
	u, _ := f.db.GetUser(ctx, f.alice.ID)
	if u.BudgetPeriodStart != nil || *u.MaxBudget != 1000 {
		t.Fatal("失败事务留下投影")
	}
	if _, err = f.db.Engine.Exec("DROP TRIGGER fail_cycle_projection ON users; DROP FUNCTION fail_cycle_projection()"); err != nil {
		t.Fatal(err)
	}
	reopened, err := Open(ctx, f.db.Engine.DataSourceName())
	if err != nil {
		t.Fatal(err)
	}
	defer reopened.Close()
	var wg sync.WaitGroup
	results := make(chan error, 2)
	for _, db := range []*DB{f.db, reopened} {
		wg.Add(1)
		go func(db *DB) { defer wg.Done(); results <- db.ReconcileManagedBudgetCycles(context.Background(), at) }(db)
	}
	wg.Wait()
	close(results)
	for err := range results {
		if err != nil {
			t.Fatal(err)
		}
	}
	cycleTestUsage(t, f, "after-restart", at.Add(time.Minute), 13)
	if err = reopened.ReconcileManagedBudgetCycles(ctx, at.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	u, _ = f.db.GetUser(ctx, f.alice.ID)
	if u.Spend != 13 {
		t.Fatal("重复worker清空已入账消费")
	}
	_, _ = f.db.Engine.SQL("SELECT count(*) FROM budget_cycle_periods").Get(&count)
	if count != 1 {
		t.Fatal("重启重复生成周期")
	}
}

// TestBudgetCycleHoldAndReconciliationAcrossPeriods 验证旧未决预占不占新个人周期，人工核对追加费用仍归旧期且不重复计请求。
// 使用正式预占/uncertain/核对接口，不假造供应商成功；数据及预占在隔离schema自动清理。
func TestBudgetCycleHoldAndReconciliationAcrossPeriods(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	p, at := cycleTestActivate(t, f, f.alice.ID)
	oldStart := at.Add(time.Hour)
	_, err := f.db.ReserveBudget(ctx, "cycle-hold", "user", f.alice.ID, 10, BudgetReservationOptions{CallID: "cycle-call", StartedAt: oldStart, Snapshot: "synthetic"})
	if err != nil {
		t.Fatal(err)
	}
	if err = f.db.SetBudgetReservationState(ctx, "cycle-hold", "uncertain", "test disconnect"); err != nil {
		t.Fatal(err)
	}
	r := UsageRecord{RequestID: "cycle-call", TS: oldStart, UserID: f.alice.ID, TeamID: f.team.ID, OrganizationID: f.org.ID, OwnerType: OwnerSession, Model: "cycle-test", Cost: 0.5, PromptTokens: 3}
	if err = f.db.RecordUsage(ctx, []UsageRecord{r}); err != nil {
		t.Fatal(err)
	}
	if err = f.db.ReconcileManagedBudgetCycles(ctx, p.EndAt); err != nil {
		t.Fatal(err)
	}
	input := reconciliationInput(t, f.db, "cycle-hold", 8)
	if _, _, err = f.db.ReconcileBudgetReservation(ctx, f.admin, "cycle-hold", input); err != nil {
		t.Fatal(err)
	}
	u, _ := f.db.GetUser(ctx, f.alice.ID)
	if u.Spend != 0 {
		t.Fatal("旧核对费用扣到了新周期")
	}
	rows, err := f.db.ListBudgetCyclePeriods(ctx, f.admin, f.org.ID, p.EndAt)
	if err != nil || rows[1].Spend != 8.5 || rows[1].Requests != 1 || rows[0].Spend != 0 {
		t.Fatalf("人工核对历史聚合错误: %+v %v", rows, err)
	}
}

// TestBudgetCycleReleasePreservesSpendAndScope 验证明确停止后可安全退出托管，当前周期/未停用/未授权/低于消费均拒绝。
// 退出保留真实消费和旧period_start，不恢复独立刷新；隔离schema自动清理测试数据。
func TestBudgetCycleReleasePreservesSpendAndScope(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	p, at := cycleTestActivate(t, f, f.alice.ID)
	cycleTestUsage(t, f, "release-spend", at.Add(time.Minute), 25)
	release := BudgetCycleReleaseInput{MaxBudget: 100, Reason: "Switch to cumulative budget"}
	_, err := f.db.ReleaseBudgetCycle(ctx, f.admin, f.org.ID, f.alice.ID, release, at)
	cycleTestError(t, err, "budget_cycle_not_ready")
	in := cycleTestInput(f.alice.ID)
	in.Enabled = false
	in.Revision = 1
	if _, err = f.db.SaveBudgetCycle(ctx, f.admin, f.org.ID, in, at.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	_, err = f.db.ReleaseBudgetCycle(ctx, f.admin, f.org.ID, f.alice.ID, release, at.Add(time.Hour))
	cycleTestError(t, err, "budget_cycle_not_ready")
	_, err = f.db.ReleaseBudgetCycle(ctx, Actor{ID: f.alice.ID, Kind: "session"}, f.org.ID, f.alice.ID, release, p.EndAt)
	cycleTestError(t, err, "monthly_forbidden")
	if err = f.db.DeleteOrg(ctx, f.admin, f.org.ID); err == nil {
		t.Fatal("仍有托管成员的组织被删除")
	} else {
		cycleTestError(t, err, "budget_cycle_managed")
	}
	view, err := f.db.GetBudgetCycle(ctx, f.admin, f.org.ID, p.EndAt)
	if err != nil || !view.Periods[0].CanRelease || view.Periods[0].Status != "stopped" {
		t.Fatalf("停止后退出入口不可见 %+v %v", view, err)
	}
	employeeView, err := f.db.GetBudgetCycle(ctx, Actor{ID: f.alice.ID, Kind: "session"}, f.org.ID, p.EndAt)
	if err != nil || employeeView.Periods[0].Status != "stopped" || employeeView.Periods[0].CanRelease {
		t.Fatalf("员工状态与管理员不一致或越权退出: %+v %v", employeeView, err)
	}
	bad := release
	bad.MaxBudget = 20
	_, err = f.db.ReleaseBudgetCycle(ctx, f.admin, f.org.ID, f.alice.ID, bad, p.EndAt)
	cycleTestError(t, err, "budget_cycle_allocation")
	u, err := f.db.ReleaseBudgetCycle(ctx, f.admin, f.org.ID, f.alice.ID, release, p.EndAt)
	if err != nil || u.Spend != 25 || u.BudgetPeriodStart == nil || !u.BudgetPeriodStart.Equal(p.StartAt) || u.BudgetResetDay != 0 || u.BudgetResetAt != nil {
		t.Fatalf("退出篡改消费/边界: %+v %v", u, err)
	}
	if err = f.db.CheckBudgetCycleReady(ctx, f.alice.ID, p.EndAt); err != nil {
		t.Fatal("显式退出后仍阻断", err)
	}
	amount := quotaLimit(110)
	if _, err = f.db.AdminUpdateUser(ctx, f.admin, f.alice.ID, UserUpdate{MaxBudget: &amount}); err != nil {
		t.Fatal("退出后旧预算入口未恢复", err)
	}
	view, _ = f.db.GetBudgetCycle(ctx, f.admin, f.org.ID, p.EndAt)
	if view.Periods[0].CanRelease {
		t.Fatal("已退出仍显示退出入口")
	}
}

// TestBudgetCycleSaveAfterDuePreservesMissingPeriod 验证worker尚未执行时编辑旧规则不会跳过当前月，预览只读且保存先补旧周期。
// 使用明确时钟模拟停机，不睡眠；当月沿用旧基础额度，新金额仅下一边界发放，夹具清理全部数据。
func TestBudgetCycleSaveAfterDuePreservesMissingPeriod(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	p, _ := cycleTestActivate(t, f, f.alice.ID)
	now := p.EndAt.Add(time.Hour)
	in := cycleTestInput(f.alice.ID)
	in.Revision = 1
	in.Schedule.Day = 15
	in.DefaultBudget = 200
	preview, err := f.db.PreviewBudgetCycle(ctx, f.admin, f.org.ID, in, now)
	if err != nil || preview.EffectiveAt.Month() != time.April || preview.EffectiveAt.Day() != 1 {
		t.Fatalf("到期旧规则预览边界错误: %+v %v", preview, err)
	}
	view, err := f.db.SaveBudgetCycle(ctx, f.admin, f.org.ID, in, now)
	if err != nil || len(view.Periods) != 1 || view.Periods[0].BaseBudget != 100 || view.Periods[0].Status != "active" || !view.Policy.EffectiveAt.Equal(preview.EffectiveAt) {
		t.Fatalf("编辑跳过/改写当前月: %+v %v", view, err)
	}
	if err = f.db.CheckBudgetCycleReady(ctx, f.alice.ID, now); err != nil {
		t.Fatal("编辑导致当前月空档", err)
	}
}

// TestBudgetCycleBlockedMemberRemovalRecovery 验证离职成员阻断整批后管理员显式移除可立即恢复其他人，而不重启离职账号。
// 取消周期保留原快照和原因，剩余人当期原金额不变；真实停用与配置接口执行，隔离schema清理数据。
func TestBudgetCycleBlockedMemberRemovalRecovery(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	now := time.Date(2035, 1, 15, 0, 0, 0, 0, time.UTC)
	in := cycleTestInput(f.alice.ID, f.bob.ID)
	view, err := f.db.SaveBudgetCycle(ctx, f.admin, f.org.ID, in, now)
	if err != nil {
		t.Fatal(err)
	}
	disabled := StatusDisabled
	if _, err = f.db.AdminUpdateUser(ctx, f.admin, f.bob.ID, UserUpdate{Status: &disabled}); err != nil {
		t.Fatal(err)
	}
	at := view.Policy.EffectiveAt
	if err = f.db.ReconcileManagedBudgetCycles(ctx, at); err != nil {
		t.Fatal(err)
	}
	cycleTestError(t, f.db.CheckBudgetCycleReady(ctx, f.alice.ID, at), "budget_cycle_group_blocked")
	in.UserIDs = []string{f.alice.ID}
	in.Revision = 1
	in.DefaultBudget = 150
	view, err = f.db.SaveBudgetCycle(ctx, f.admin, f.org.ID, in, at.Add(time.Minute))
	if err != nil {
		t.Fatal("无法修复离职阻断", err)
	}
	for _, p := range view.Periods {
		if p.UserID == f.alice.ID && (p.Status != "active" || p.BaseBudget != 100) {
			t.Fatalf("恢复改变了当期基础额度 %+v", p)
		}
		if p.UserID == f.bob.ID && (p.Status != "stopped" || p.Reason != "budget_cycle_scope_removed" || p.TeamID != f.second.ID) {
			t.Fatalf("取消未留痕 %+v", p)
		}
	}
	if err = f.db.CheckBudgetCycleReady(ctx, f.alice.ID, at.Add(time.Minute)); err != nil {
		t.Fatal("移除阻断成员后未恢复", err)
	}
	u, _ := f.db.GetUser(ctx, f.bob.ID)
	if u.Status != StatusDisabled || *u.MaxBudget != 1000 {
		t.Fatal("取消待执行周期篡改离职账号状态或原投影")
	}
	var count int64
	if _, err = f.db.Engine.SQL("SELECT count(*) FROM audit_logs WHERE action='budget_cycle.cancel_pending'").Get(&count); err != nil {
		t.Fatal(err)
	}
	if count != 1 {
		t.Fatal("取消待执行额度缺少唯一审计")
	}
}

// TestBudgetCycleProfileEditSameBudgetAllowed 验证旧编辑表单携带原额度仍可改名、停用和改团队角色，实际改额仍被拒绝。
// 与真实组织托管周期共用用户行，不更改权限矩阵；夹具清理账号、周期和审计。
func TestBudgetCycleProfileEditSameBudgetAllowed(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	_, at := cycleTestActivate(t, f, f.alice.ID)
	amount := quotaLimit(100)
	day := 0
	name := "Offboarded employee"
	disabled := StatusDisabled
	u, err := f.db.AdminUpdateUser(ctx, f.admin, f.alice.ID, UserUpdate{Name: &name, Status: &disabled, MaxBudget: &amount, BudgetResetDay: &day})
	if err != nil || u.Status != StatusDisabled || u.Name != name || *u.MaxBudget != 100 {
		t.Fatalf("同预算资料编辑受阻: %+v %v", u, err)
	}
	active := StatusActive
	if _, err = f.db.AdminUpdateUser(ctx, f.admin, f.alice.ID, UserUpdate{Status: &active, MaxBudget: &amount}); err != nil {
		t.Fatal(err)
	}
	if err = f.db.SetMemberRoleBudget(ctx, f.admin, f.team.ID, f.alice.ID, TeamAdmin, &amount); err != nil {
		t.Fatal("同预算修改角色误阻断", err)
	}
	if err = f.db.CheckBudgetCycleReady(ctx, f.alice.ID, at); err != nil {
		t.Fatal(err)
	}
	unlimited := (*float64)(nil)
	_, err = f.db.AdminUpdateUser(ctx, f.admin, f.alice.ID, UserUpdate{MaxBudget: &unlimited})
	cycleTestError(t, err, "budget_cycle_managed")
	if !budgetCycleBudgetsEqual(nil, nil) || budgetCycleBudgetsEqual(nil, amount) || budgetCycleBudgetsEqual(amount, quotaLimit(0)) {
		t.Fatal("nil/零/相等比较不正确")
	}
}

// TestBudgetCycleReleaseCannotCrossOrganization 验证旧组织管理员不能借退出托管修改已经转入其他组织的用户额度。
// 平台管理员仍能显式处理，姓名和历史部门保持原快照；真实跨团队操作并由隔离schema清理。
func TestBudgetCycleReleaseCannotCrossOrganization(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	p, at := cycleTestActivate(t, f, f.alice.ID)
	in := cycleTestInput(f.alice.ID)
	in.Enabled = false
	in.Revision = 1
	if _, err := f.db.SaveBudgetCycle(ctx, f.admin, f.org.ID, in, at.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.AddOrgAdmin(ctx, f.admin, f.org.ID, f.finance.Email); err != nil {
		t.Fatal(err)
	}
	if err := f.db.RemoveMember(ctx, f.admin, f.team.ID, f.alice.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.AddMember(ctx, f.admin, f.foreign.ID, f.alice.Email, TeamMember); err != nil {
		t.Fatal(err)
	}
	finance := Actor{ID: f.finance.ID, Kind: "session"}
	view, err := f.db.GetBudgetCycle(ctx, finance, f.org.ID, p.EndAt)
	if err != nil || view.Periods[0].CanRelease {
		t.Fatalf("跨组织显示越权退出入口: %+v %v", view, err)
	}
	release := BudgetCycleReleaseInput{MaxBudget: 120, Reason: "Transferred to other company"}
	_, err = f.db.ReleaseBudgetCycle(ctx, finance, f.org.ID, f.alice.ID, release, p.EndAt)
	cycleTestError(t, err, "monthly_forbidden")
	u, err := f.db.ReleaseBudgetCycle(ctx, f.admin, f.org.ID, f.alice.ID, release, p.EndAt)
	if err != nil || *u.MaxBudget != 120 {
		t.Fatalf("平台管理员退出失败: %+v %v", u, err)
	}
}

// TestBudgetCycleOverviewBoundsOnlyCurrentRows 验证超过万条历史与千人组织仍能打开设置，不因历史累计限制锁住管理入口。
// 合成历史与候选只写入隔离schema，真实SQL查询仍裁剪本人及组织范围；实际发放名单保持1000人上限。
func TestBudgetCycleOverviewBoundsOnlyCurrentRows(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	now := time.Date(2035, 1, 15, 0, 0, 0, 0, time.UTC)
	if _, err := f.db.Engine.Exec(`INSERT INTO budget_cycle_periods(id,organization_id,user_id,name,email,team_id,team_name,timezone,start_at,end_at,base_budget,adjustment,policy_revision,revision,status,reason) SELECT 'history-'||n,?,?, 'Alice',?,?,'Research','UTC',timestamptz '2000-01-01 00:00:00+00'+n*interval '1 day',timestamptz '2000-01-01 00:00:00+00'+(n+1)*interval '1 day',100,0,1,1,'closed','' FROM generate_series(1,10001) n`, f.org.ID, f.alice.ID, f.alice.Email, f.team.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Engine.Exec(`INSERT INTO users(id,email,name,password_hash,role,status,max_budget) SELECT 'candidate-'||n,'candidate-'||n||'@example.com','Candidate '||n,'','user','active',0 FROM generate_series(1,1001) n`); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Engine.Exec(`INSERT INTO team_members(team_id,user_id,role) SELECT ?,'candidate-'||n,? FROM generate_series(1,1001) n`, f.team.ID, TeamMember); err != nil {
		t.Fatal(err)
	}
	view, err := f.db.GetBudgetCycle(ctx, f.admin, f.org.ID, now)
	if err != nil {
		t.Fatal("概览查询失败", err)
	}
	if len(view.Periods) != 1 || view.Periods[0].ID != "history-10001" || len(view.Members) != 1004 {
		t.Fatalf("历史/候选规模使设置不可用: periods=%d members=%d err=%v", len(view.Periods), len(view.Members), err)
	}
	self, err := f.db.GetBudgetCycle(ctx, Actor{ID: f.alice.ID, Kind: "session"}, f.org.ID, now)
	if err != nil || len(self.Periods) != 1 || len(self.Members) != 0 || self.Policy != nil {
		t.Fatalf("概览最新筛选泄露权限 %+v %v", self, err)
	}
	other, err := f.db.GetBudgetCycle(ctx, Actor{ID: f.bob.ID, Kind: "session"}, f.org.ID, now)
	if err != nil || len(other.Periods) != 0 {
		t.Fatalf("概览最新筛选泄露他人周期 %+v %v", other, err)
	}
	_, err = f.db.ListBudgetCyclePeriods(ctx, f.admin, f.org.ID, now)
	cycleTestError(t, err, "monthly_participant_limit")
}

// TestBudgetCycleBlockedRetryBackoffAcrossInstances 验证持久5秒退避保护失败批次，跨实例重复调用不反复写整批，也不因退避放行。
// 修复父级后同一时刻仍拒绝、第五秒恢复；新周期边界不受旧退避影响，所有数据库对象由夹具清理。
func TestBudgetCycleBlockedRetryBackoffAcrossInstances(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	now := time.Date(2035, 1, 15, 0, 0, 0, 0, time.UTC)
	view, err := f.db.SaveBudgetCycle(ctx, f.admin, f.org.ID, cycleTestInput(f.alice.ID), now)
	if err != nil {
		t.Fatal(err)
	}
	at := view.Policy.EffectiveAt
	if _, err = f.db.Engine.Exec("UPDATE teams SET max_budget=1000,spend=950 WHERE id=?", f.team.ID); err != nil {
		t.Fatal(err)
	}
	if _, err = f.db.Engine.Exec(`CREATE TABLE cycle_write_count(n integer NOT NULL); INSERT INTO cycle_write_count VALUES(0); CREATE FUNCTION count_cycle_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE cycle_write_count SET n=n+1; RETURN NEW; END $$; CREATE TRIGGER count_cycle_write AFTER UPDATE ON budget_cycle_periods FOR EACH ROW EXECUTE FUNCTION count_cycle_write()`); err != nil {
		t.Fatal(err)
	}
	if err = f.db.ReconcileManagedBudgetCycles(ctx, at); err != nil {
		t.Fatal(err)
	}
	var first int
	_, _ = f.db.Engine.SQL("SELECT n FROM cycle_write_count").Get(&first)
	second, err := Open(ctx, f.db.Engine.DataSourceName())
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	if _, err = f.db.Engine.Exec("UPDATE teams SET max_budget=NULL WHERE id=?", f.team.ID); err != nil {
		t.Fatal(err)
	}
	for i := range 4 {
		checkAt := at.Add(time.Duration(i) * time.Second)
		cycleTestError(t, second.CheckBudgetCycleReady(ctx, f.alice.ID, checkAt), "budget_cycle_allocation")
		if err = second.ReconcileManagedBudgetCycles(ctx, checkAt); err != nil {
			t.Fatal(err)
		}
	}
	var actual int
	_, _ = f.db.Engine.SQL("SELECT n FROM cycle_write_count").Get(&actual)
	if actual != first {
		t.Fatalf("退避期间跨实例仍重复写周期: %d -> %d", first, actual)
	}
	if err = second.CheckBudgetCycleReady(ctx, f.alice.ID, at.Add(5*time.Second)); err != nil {
		t.Fatal("退避结束未恢复", err)
	}
	rows, _ := f.db.ListBudgetCyclePeriods(ctx, f.admin, f.org.ID, at.Add(5*time.Second))
	end := rows[0].EndAt
	attempted := end.Add(-time.Second)
	policy := &BudgetCyclePolicy{NextRunAt: end, LastAttemptAt: &attempted}
	if budgetCycleRetryDeferred(policy, end) {
		t.Fatal("新周期被旧退避挡住")
	}
	if budgetCycleRetryDeferred(&BudgetCyclePolicy{NextRunAt: end}, at) {
		t.Fatal("无历史尝试被退避")
	}
}
