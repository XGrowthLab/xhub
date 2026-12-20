package iam

import (
	"math"
	"testing"
	"time"
)

// TestBenefitOptionAndTime 验证报销和网关分别验值、明确零与缺失不同以及截止和撤回边界，使用内存副本无需清理。
func TestBenefitOptionAndTime(t *testing.T) {
	now := time.Now().UTC()
	in := monthlyTestInput(now)
	in.Linked = true
	_, err := validateMonthlyForm(in)
	monthlyAssertError(t, err, "monthly_invalid", "amount_usd")
	in.Options[1].AmountUSD = quotaLimit(0)
	for _, bad := range []float64{-1, math.NaN(), math.Inf(1), 1e13} {
		in.Options[1].Reimbursement = quotaLimit(bad)
		_, err = validateMonthlyForm(in)
		monthlyAssertError(t, err, "monthly_invalid", "reimbursement_usd")
	}
	in.Options[1].Reimbursement = quotaLimit(25)
	f, err := validateMonthlyForm(in)
	if err != nil {
		t.Fatal(err)
	}
	*in.Options[1].Reimbursement = 4
	if *f.Options[1].Reimbursement != 25 || *f.Options[1].AmountUSD != 0 || f.Options[0].Reimbursement != nil {
		t.Fatal("支出和报销未独立冻结")
	}
	f.Status = "published"
	if !lifecycleAllowed(f, "withdraw", f.OpensAt.Add(-time.Second)) || lifecycleAllowed(f, "withdraw", f.OpensAt) || !lifecycleAllowed(f, "close", now) || lifecycleAllowed(f, "close", f.ClosesAt) || lifecycleAllowed(f, "void", f.PeriodStart) || lifecycleAllowed(f, "other", now) {
		t.Fatal("表单时点边界校验错误")
	}
	f.Voided = true
	if lifecycleAllowed(f, "close", now) {
		t.Fatal("作废表单不能再提前截止")
	}
}

// TestBenefitRowPreview 从已发方案、当前账单和在途投影检查改选差额、异常、自审和跨期；不写数据库。
func TestBenefitRowPreview(t *testing.T) {
	now := time.Now().UTC()
	f, err := validateMonthlyForm(monthlyTestInput(now))
	if err != nil {
		t.Fatal(err)
	}
	f.Options = append(f.Options, MonthlyOption{ID: "mixed", AmountUSD: quotaLimit(500), Reimbursement: quotaLimit(20)})
	e := MonthlyEntry{UserID: "u", TeamID: "t", Revision: 2}
	a := monthlyAward{OptionID: "gateway", AppliedAt: &now, EntryRevision: 2, RequestedOption: "mixed", RequestedBy: "u"}
	n := &quotaNode{Parent: "team:t", Spend: 350}
	v := benefitSnapshot{form: f, now: f.PeriodStart, actor: "u", admin: true, awards: map[string]monthlyAward{"u": a}, periods: map[string]BudgetCyclePeriod{"u": {ID: "p", TeamID: "t", Status: "active", BaseBudget: 1000, Adjustment: 100}}, nodes: map[string]*quotaNode{"user:u": n}, spend: map[string]float64{"u": 300}}
	r := v.row(e)
	if r.State != "requested" || r.Base != 1000 || r.Extra != 100 || r.Held != 50 || r.Total != 600 || r.Balance != 250 || r.CanDecide || r.Choice != "gateway" {
		t.Fatalf("本人申请及在途核对错误 %+v", r)
	}
	n.Spend = 601
	if r = v.row(e); r.State != "exception" || r.Balance != -1 {
		t.Fatal("超额未拦截")
	}
	n.Spend = 600
	if v.row(e).State != "requested" {
		t.Fatal("已用等于上限应可审批")
	}
	n.Parent = "team:other"
	if v.row(e).State != "blocked" {
		t.Fatal("转岗后不能按旧团队发放")
	}
	v.now = f.PeriodEnd
	if v.row(e).State != "ended" {
		t.Fatal("到期仍可改选")
	}
}

// TestBenefitCapacity 测试固定上级、共享团队及已用部分分别扣减，非法跨组织条目不展示，测试无副作用。
func TestBenefitCapacity(t *testing.T) {
	nodes := linkQuotaNodes(map[string]*quotaNode{
		"org:o":  {Kind: "org", ID: "o", Limit: quotaLimit(120), Spend: 25},
		"team:t": {Kind: "team", ID: "t", Parent: "org:o", Limit: quotaLimit(110), Spend: 10},
		"team:x": {Kind: "team", ID: "x", Parent: "org:x"},
		"user:u": {Kind: "user", ID: "u", Parent: "team:t", Limit: quotaLimit(120), Spend: 7},
	})
	out := cycleCapacity(nodes, "o", map[string]string{"t": "alpha", "x": "foreign"})
	if len(out) != 2 || out[0].Gap != 5 || out[1].Gap != 13 || *out[1].Available != 100 {
		t.Fatalf("缺口或跨组织范围错误 %+v", out)
	}
}

// TestBenefitUpgradeLegacy 仅在夹具独享 schema 模拟升级前的表、旧选择与授权；重复迁移后不能自动发放或扩大授权，清理由 testDB 负责。
func TestBenefitUpgradeLegacy(t *testing.T) {
	f := newMonthlyFixture(t)
	form := monthlyPublishFixture(t, f)
	monthlyGrantFixture(t, f, []MonthlyGrant{{Action: "entry.read", TeamIDs: []string{f.team.ID}}})
	ctx := t.Context()
	if _, err := f.db.SubmitMonthlyEntry(ctx, Actor{ID: f.alice.ID, Kind: "session"}, form.ID, "reimburse", 0); err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.Engine.Exec("DROP TABLE monthly_awards, team_limit_requests; ALTER TABLE monthly_forms DROP COLUMN linked,DROP COLUMN voided"); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := f.db.Migrate(ctx); err != nil {
			t.Fatal(err)
		}
	}
	old, err := f.db.GetMonthlyForm(ctx, f.admin, form.ID)
	if err != nil || old.Linked || old.Voided {
		t.Fatalf("历史表单状态变化 %+v %v", old, err)
	}
	actor := Actor{ID: f.finance.ID, Kind: "session"}
	entries, err := f.db.ListMonthlyEntries(ctx, actor, form.ID)
	if err != nil || len(entries) != 2 {
		t.Fatalf("原有授权发生变化 %+v %v", entries, err)
	}
	found := false
	for _, entry := range entries {
		if entry.TeamID != f.team.ID {
			t.Fatal("升级后泄露其他团队")
		}
		if entry.UserID == f.alice.ID && entry.OptionID == "reimburse" {
			found = true
		}
	}
	if !found {
		t.Fatal("原答卷丢失")
	}
	_, err = f.db.MonthlyBenefits(ctx, f.admin, form.ID)
	monthlyAssertError(t, err, "monthly_not_open", "form_id")
}

// TestMonthlyDefaultWindow 验证只有未截止、未作废、未绑定额度且没有默认项的已发布工作台问卷能补设一次。
// 使用内存快照检查截止边界、重复设置及额度方案，测试后无需清理。
func TestMonthlyDefaultWindow(t *testing.T) {
	now := time.Now()
	f := MonthlyForm{Status: "published", Studio: true, ClosesAt: now.Add(time.Hour)}
	if !lifecycleAllowed(&f, "set_default", now) || lifecycleAllowed(&f, "set_default", f.ClosesAt) {
		t.Fatal("未按截止边界判断旧问卷默认项")
	}
	for _, modify := range []func(*MonthlyForm){
		func(x *MonthlyForm) { x.Linked = true }, func(x *MonthlyForm) { x.Studio = false }, func(x *MonthlyForm) { x.Status = "draft" }, func(x *MonthlyForm) { x.Voided = true }, func(x *MonthlyForm) { x.DefaultOptionID = "a" },
	} {
		copy := f
		modify(&copy)
		if lifecycleAllowed(&copy, "set_default", now) {
			t.Fatal("不应允许重设默认项")
		}
	}
}
