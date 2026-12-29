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

// TestCreditPlanEligibility 使用冻结的期次和选项区分零配置与耗尽，且审批人只能在本团队处理个人提额。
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
	a := monthlyAccess{Monthly: true, Grants: []MonthlyGrant{{Action: "quota.increase.review", TeamIDs: []string{"x"}}}}
	ticket := CycleTicket{Team: "x", Kind: "increase", Payload: TicketBody{Monthly: true}}
	if !creditReviewAllowed(&a, &ticket) {
		t.Fatal("本团队负责人不能审批个人提额")
	}
	for _, tc := range []struct {
		kind, team string
		monthly    bool
	}{{"department", "x", true}, {"change", "x", true}, {"increase", "y", true}, {"increase", "x", false}} {
		ticket.Kind, ticket.Team, ticket.Payload.Monthly = tc.kind, tc.team, tc.monthly
		if creditReviewAllowed(&a, &ticket) {
			t.Fatalf("团队管理员越权 %+v", tc)
		}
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
