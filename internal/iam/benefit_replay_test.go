package iam

import (
	"testing"
	"time"
)

// benefitSingleForm 为跨表分配测试创建单人单期联动表单，截止时未填默认 500 美元，随隔离 schema 删除。
func benefitSingleForm(t *testing.T, f *monthlyFixture, id string, now, at time.Time) (string, BenefitInput) {
	t.Helper()
	in := monthlyTestInput(now)
	in.Linked = true
	in.UserIDs = []string{id}
	in.ClosesAt = now
	in.Month = at.Format("2006-01")
	in.PeriodStart = at
	in.PeriodEnd = at.AddDate(0, 1, 0)
	in.Options[0].AmountUSD = quotaLimit(500)
	in.Options[1].AmountUSD = quotaLimit(0)
	form, err := f.db.CreateMonthlyForm(t.Context(), f.admin, f.org.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.db.PublishMonthlyForm(t.Context(), f.admin, form.ID, form.Revision); err != nil {
		t.Fatal(err)
	}
	v, err := f.db.MonthlyBenefits(t.Context(), f.admin, form.ID)
	if err != nil || len(v.Rows) != 1 || v.Rows[0].State != "review" {
		t.Fatalf("单人发放预览错误 %+v %v", v, err)
	}
	return form.ID, BenefitInput{Action: "confirm", Versions: map[string]string{id: v.Rows[0].Version}, Reason: "Verified"}
}

// TestBenefitReplayAndCapacity 在两张互不重叠的名单共享上限时检查确认、到账受阻、重启并发补偿和已入账保护。
// 仅修改隔离夹具的团队上限模拟外部消费，结束时关闭第二个连接池，原 schema 由 testDB 自动删除。
func TestBenefitReplayAndCapacity(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	now := time.Date(2035, 1, 12, 10, 0, 0, 0, time.UTC)
	f.db.SetBudgetCycleClock(func() time.Time { return now })
	policy, err := f.db.SaveBudgetCycle(ctx, f.admin, f.org.ID, cycleTestInput(f.alice.ID, f.finance.ID), now)
	if err != nil {
		t.Fatal(err)
	}
	at := policy.Policy.EffectiveAt
	one, a := benefitSingleForm(t, f, f.alice.ID, now, at)
	two, b := benefitSingleForm(t, f, f.finance.ID, now, at)
	if _, err = f.db.Engine.Exec("UPDATE teams SET max_budget=600 WHERE id=?", f.team.ID); err != nil {
		t.Fatal(err)
	}
	if err = f.db.ChangeBenefits(ctx, f.admin, one, a); err != nil {
		t.Fatal(err)
	}
	v, err := f.db.MonthlyBenefits(ctx, f.admin, two)
	if err != nil || len(v.Capacity) != 2 || v.Capacity[1].Gap != 400 {
		t.Fatalf("未计入另一表已确认的额度 %+v %v", v, err)
	}
	cycleTestError(t, f.db.ChangeBenefits(ctx, f.admin, two, b), "budget_cycle_allocation")
	if _, err = f.db.Engine.Exec("UPDATE teams SET max_budget=1000 WHERE id=?", f.team.ID); err != nil {
		t.Fatal(err)
	}
	if err = f.db.ChangeBenefits(ctx, f.admin, two, b); err != nil {
		t.Fatal(err)
	}
	if _, err = f.db.Engine.Exec("UPDATE teams SET spend=1 WHERE id=?", f.team.ID); err != nil {
		t.Fatal(err)
	}
	now = at
	if err = f.db.ReconcileManagedBudgetCycles(ctx, at); err != nil {
		t.Fatal(err)
	}
	v, err = f.db.MonthlyBenefits(ctx, f.admin, one)
	if err != nil || v.Rows[0].AppliedAt != nil || v.Rows[0].State != "blocked" {
		t.Fatalf("受阻却显示已生效 %+v %v", v, err)
	}
	if _, err = f.db.Engine.Exec("UPDATE teams SET max_budget=1500 WHERE id=?", f.team.ID); err != nil {
		t.Fatal(err)
	}
	other, err := Open(ctx, f.db.Engine.DataSourceName())
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	results := make(chan error, 2)
	for _, db := range []*DB{other, f.db} {
		// 同时模拟重启后的新执行者与原网关，不允许重复投影。
		go func(db *DB) { results <- db.ReconcileManagedBudgetCycles(ctx, at.Add(time.Minute)) }(db)
	}
	for range 2 {
		if err = <-results; err != nil {
			t.Fatal(err)
		}
	}
	cycleTestUsage(t, f, "benefit-recovery", at.Add(2*time.Minute), 15)
	if err = other.ReconcileManagedBudgetCycles(ctx, at.Add(3*time.Minute)); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{one, two} {
		v, err = f.db.MonthlyBenefits(ctx, f.admin, id)
		if err != nil || v.Rows[0].State != "applied" || v.Rows[0].Total != 500 {
			t.Fatalf("恢复后发放错误 %+v %v", v, err)
		}
	}
	u, err := f.db.GetUser(ctx, f.alice.ID)
	if err != nil || u.Spend != 15 || *u.MaxBudget != 500 {
		t.Fatalf("重启后消费被清空或重复扣费 %v", err)
	}
	count, err := f.db.Engine.Count(new(BudgetCyclePeriod))
	if err != nil || count != 2 {
		t.Fatalf("跨实例重复发放 %d %v", count, err)
	}
}
