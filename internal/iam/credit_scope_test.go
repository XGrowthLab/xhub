package iam

import (
	"testing"
	"time"
)

// TestCreditScopeBoundary 用内存模拟同一团队的通用和两个定向余额，覆盖提额和改选。
// 预期未识别来源不回退、空编号不使用方案余额、旧表保持原来源。无持久数据，无须清理。
func TestCreditScopeBoundary(t *testing.T) {
	at := time.Date(2027, 1, 30, 10, 0, 0, 0, quotaZone)
	p := CyclePool{Mode: "monthly", Available: 350, Unscoped: 50, Plans: []PlanBalance{
		{Form: "a", Available: 100, Start: at, End: at.Add(time.Hour)},
		{Form: "b", Available: 200, Start: at.Add(-time.Hour), End: at.Add(2 * time.Hour)},
	}}
	for _, tc := range []struct {
		id    string
		value float64
	}{{"", 50}, {"a", 100}, {"b", 200}} {
		q, e := selectCreditPool(p, tc.id)
		if e != nil || q.Available != tc.value || tc.id == "a" && !q.End.Equal(at.Add(time.Hour)) {
			t.Fatalf("申请来源 %q 的金额或到期时间错误 %+v %v", tc.id, q, e)
		}
	}
	if _, e := selectCreditPool(p, "missing"); e == nil {
		t.Fatal("不存在的专项不应占用通用额")
	}
	if _, e := selectCreditPool(CyclePool{}, ""); e == nil {
		t.Fatal("未启用月度工作台不能调用定向提额")
	}
	if q, e := changePool(p, &MonthlyForm{ID: "b", PlanScoped: true}); e != nil || q.Available != 200 {
		t.Fatal("新方案改选没有使用本方案")
	}
	if q, e := changePool(p, &MonthlyForm{ID: "b"}); e != nil || q.Available != 50 || p.Available != 350 {
		t.Fatal("旧表改选范围错误或读取时污染了汇总")
	}
}

// TestCreditChangeEnabled 验证新方案默认禁用，显式开启后可关联审批，存量方案不受新开关影响。仅内存断言，无需清理。
func TestCreditChangeEnabled(t *testing.T) {
	f := MonthlyForm{}
	if !f.changeEnabled() {
		t.Fatal("已发布的历史方案不应失去原改选入口")
	}
	f.PlanScoped, f.AllowZeroIncrease = true, true
	if f.changeEnabled() {
		t.Fatal("仅开启零额度提额不应打开改选")
	}
	f.AllowChange = true
	if !f.changeEnabled() {
		t.Fatal("已开启改选的定向方案应允许关联审批")
	}
}

// TestCreditPlanEligibility 使用冻结的期次和选项区分零配置与耗尽，检查不同方案的提额资格。
// 本例不连接数据库，所有权限均是测试副本；检查切换状态、失配和越权，不改持久数据。
func TestCreditPlanEligibility(t *testing.T) {
	now := time.Now()
	f := MonthlyForm{ID: "source", PlanScoped: true, PeriodStart: now, PeriodEnd: now.Add(time.Hour)}
	p := BudgetCyclePeriod{CreditRef: f.ID, StartAt: now, EndAt: f.PeriodEnd, Spend: 500}
	amount := 500.0
	option := MonthlyOption{AmountUSD: &amount}
	if !planRaiseAllowed(&f, option, &p) {
		t.Fatal("余额用尽的非零选项仍然可申请")
	}
	amount = 0
	if planRaiseAllowed(&f, option, &p) {
		t.Fatal("零网关开关应默认关闭")
	}
	f.AllowZeroIncrease = true
	if !planRaiseAllowed(&f, option, &p) || planRaiseAllowed(&f, MonthlyOption{}, &p) {
		t.Fatal("只允许有明确金额的有效选项申请")
	}
	p.EndAt = p.EndAt.Add(time.Second)
	if planRaiseAllowed(&f, option, &p) {
		t.Fatal("不可跨期借用方案")
	}
}

// TestCreditTeamSeat 验证月度团队管理员的两项内置权限与显式授权边界。
// 仅使用内存中的授权和申请，覆盖跨组织、跨团队、旧模式及不匹配的事项，无持久数据需要清理。
func TestCreditTeamSeat(t *testing.T) {
	a := monthlyAccess{OrganizationID: "org", Monthly: true, Grants: []MonthlyGrant{
		{Action: "quota.increase.review", TeamIDs: []string{"x"}},
		{Action: "quota.change.review", TeamIDs: []string{"x"}},
	}}
	for _, grant := range a.Grants {
		if _, err := validateMonthlyRole(MonthlyRoleInput{Name: "Custom", Grants: []MonthlyGrant{grant}}); err == nil {
			t.Fatalf("内置审批动作不应允许通过自定义角色分配 %s", grant.Action)
		}
	}
	for _, tc := range []struct {
		kind, team, org string
		monthly, want   bool
	}{
		{"increase", "x", "org", true, true}, {"change", "x", "org", true, true},
		{"department", "x", "org", true, false}, {"batch", "x", "org", true, false},
		{"increase", "y", "org", true, false}, {"change", "y", "org", true, false},
		{"increase", "x", "org", false, false}, {"change", "x", "org", false, false},
		{"change", "x", "other", true, false}, {"change", "", "org", true, false},
	} {
		ticket := CycleTicket{Org: tc.org, Team: tc.team, Kind: tc.kind, Payload: TicketBody{Monthly: tc.monthly}}
		if creditReviewAllowed(&a, &ticket) != tc.want {
			t.Fatalf("审批资格与事项或范围不符 %+v", tc)
		}
	}
	ticket := CycleTicket{Org: "org", Team: "x", Kind: "change", Payload: TicketBody{Monthly: true}}
	a.Monthly = false
	if creditReviewAllowed(&a, &ticket) {
		t.Fatal("未启用月度额度时不应自动取得改选审批权")
	}
	a.Monthly, a.Grants = true, a.Grants[:1]
	if creditReviewAllowed(&a, &ticket) {
		t.Fatal("仅有提额动作不能用于改选")
	}
	a.Grants = []MonthlyGrant{{Action: "quota.review", TeamIDs: []string{"x"}}}
	if teamSeatAllowed(&a, &ticket) || !creditReviewAllowed(&a, &ticket) {
		t.Fatal("显式审批授权应保留独立的校验路径")
	}
}

// TestCreditCustomGrantWindow 校验北京时间任意起止、归档月、填报边界与收集模式。
// 构造跨月且超过两个月的方案，验证纯收集不接受额度开关。所有输入为局部值，无须清理。
func TestCreditCustomGrantWindow(t *testing.T) {
	now := time.Date(2026, 12, 31, 18, 0, 0, 0, quotaZone)
	start := time.Date(2027, 1, 4, 12, 0, 0, 0, quotaZone)
	end := time.Date(2027, 4, 1, 0, 0, 0, 0, quotaZone)
	amount := 500.0
	in := MonthlyFormInput{Studio: true, Title: "Grant", Timezone: "Asia/Shanghai", QuotaMonth: "2027-01", OpensAt: now, ClosesAt: start, PeriodStart: start, PeriodEnd: end, CustomWindow: true, Options: []MonthlyOption{{ID: "a", Label: "A", AmountUSD: &amount}}, DefaultOptionID: "a"}
	f, e := monthlyDraft(in, now)
	if e != nil || !f.PlanScoped || !f.CustomWindow || f.AllowChange || f.AllowZeroIncrease || !f.PeriodEnd.Equal(end) {
		t.Fatalf("自定义起止时间或默认权限错误 %+v %v", f, e)
	}
	in.AllowZeroIncrease = true
	if f, e = monthlyDraft(in, now); e != nil || !f.AllowZeroIncrease || f.AllowChange {
		t.Fatal("开关不应联动")
	}
	bad := in
	bad.ClosesAt = start.Add(time.Second)
	duplicate := in
	duplicate.PeriodEnd = start
	wrong := in
	wrong.QuotaMonth = "2027-02"
	survey := in
	survey.QuotaMonth = ""
	survey.CustomWindow = false
	for i, v := range []MonthlyFormInput{bad, duplicate, wrong, survey} {
		if _, err := monthlyDraft(v, now); err == nil {
			t.Errorf("无效自定义日期或独立收集开关未拒绝，序号 %d", i)
		}
	}
}

// TestRequestRoutes 以本人与其他成员的发放行模拟三种关联范围，验证缺失时关闭、仅匹配本人、
// 新版提额忽略旧表关联且不越过团队授权。使用纯内存快照，测试结束自动回收。
func TestRequestRoutes(t *testing.T) {
	a := &monthlyAccess{UserID: "me", Monthly: true, Grants: []MonthlyGrant{{Action: "pool.request", TeamIDs: []string{"x"}}, {Action: "quota.request", TeamIDs: []string{"x"}}}}
	v := &CycleStudioView{Wallet: &CreditView{Team: "x"}, Rows: []DispatchRow{{User: "me", Team: "x", State: "applied", Linked: true, Form: "a", Amount: 1}, {User: "other", Team: "x", State: "applied", Linked: true, Form: "b"}}, Pools: []CyclePool{{Team: "y"}}, PoolRequests: []poolRequestTarget{{Team: "x"}}}
	empty := availableRoutes(a, v, nil)
	if empty.Personal || len(empty.Department)+len(empty.Change)+len(empty.Increase) != 0 {
		t.Fatal("无关联时泄露入口")
	}
	links := []CycleLink{{TriggerName: "department", Scope: "org"}, {TriggerName: "change", Scope: "team:x"}, {TriggerName: "increase", Scope: "form:a"}}
	r := availableRoutes(a, v, links)
	if r.Personal || len(r.Change) != 1 || r.Change[0] != "a" || len(r.Department) != 1 || r.Department[0] != "x" {
		t.Fatalf("错用其他团队或表单关联 %+v", r)
	}
	if !availableRoutes(a, v, append(links, CycleLink{TriggerName: "increase", Scope: "org"})).Personal {
		t.Fatal("缺少组织默认个人提额入口")
	}
	a.Monthly = false
	v.Wallet = nil
	if len(availableRoutes(a, v, links).Increase) != 1 {
		t.Fatal("旧版表单提额关联未显示")
	}
}

// TestCreditCarriedOptions 用带调整的旧 A 与纯报销 C 比较迁移前后的团队差额。
// 覆盖零额、缺行、额外贡献、金额失配及新方案误入旧分支，断言模板不变。只用局部值，无持久化。
func TestCreditCarriedOptions(t *testing.T) {
	thousand, total, zero := 1000., 1500., 0.
	a, c := MonthlyOption{AmountUSD: &thousand, PoolUSD: &total}, MonthlyOption{AmountUSD: &zero, PoolUSD: &zero}
	p := BudgetCyclePeriod{BaseBudget: 900, Adjustment: 100}
	issue := creditIssue{Kind: "carried", TeamAmount: 1000, Personal: 1000}
	from, to, err := carriedOptions(&p, issue, a, c)
	if err != nil || changeShortfall(0, from, to) != 0 || changeShortfall(0, a, c) != 500 {
		t.Fatalf("结转 A 改 C 应无缺口且不应改写原模板 %v", err)
	}
	if _, _, err = carriedOptions(&BudgetCyclePeriod{}, creditIssue{Kind: "carried"}, c, a); err != nil {
		t.Fatalf("零额结转应允许核对 %v", err)
	}
	for i, bad := range []creditIssue{{}, {Kind: "carried", Personal: 1000, TeamAmount: 1500}, {Kind: "carried", Personal: 900, TeamAmount: 900}} {
		if _, _, err = carriedOptions(&p, bad, a, c); err == nil {
			t.Errorf("错误结转未拒绝，序号 %d", i)
		}
	}
	p.CreditRef = "new"
	if _, _, err = carriedOptions(&p, issue, a, c); err == nil {
		t.Fatal("新方案不得套用结转规则")
	}
}
