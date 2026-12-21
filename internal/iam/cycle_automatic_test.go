package iam

import (
	"testing"
	"time"
)

// TestMonthlyAutomaticChoice 用内存选项验证员工选择优先、补录和零额默认、越权与截止边界，无外部资源需要清理。
func TestMonthlyAutomaticChoice(t *testing.T) {
	start := time.Now()
	zero, paid := 0., 50.
	f := &MonthlyForm{ID: "f", Studio: true, Linked: true, Status: "published", PeriodStart: start, ClosesAt: start, PeriodEnd: start.Add(time.Hour), DefaultOptionID: "A", Options: []MonthlyOption{{ID: "A", AmountUSD: &zero}, {ID: "B", AmountUSD: &paid}}}
	p := BudgetCyclePeriod{TeamID: "T", StartAt: start, EndAt: f.PeriodEnd}
	for _, v := range []struct {
		source, id, team string
		authorized       bool
		at               time.Time
		amount           float64
		reason           string
	}{
		{"unfilled", "", "T", true, start, 0, ""}, {"self", "B", "T", true, start, 50, ""}, {"supplement", "B", "T", true, start, 50, ""},
		{"self", "other", "T", true, start, 0, "monthly_invalid"}, {"self", "B", "Y", true, start, 50, "monthly_cycle_member"},
		{"self", "B", "T", false, start, 50, "monthly_forbidden"}, {"self", "B", "T", true, f.PeriodEnd, 50, "monthly_cycle_mismatch"},
		{"self", "B", "T", true, start.Add(-time.Nanosecond), 50, "monthly_cycle_mismatch"},
	} {
		part := automaticChoice(f, MonthlyEntry{TeamID: v.team, Source: v.source, OptionID: v.id}, p, &monthlyAccess{Admin: v.authorized}, v.at)
		if part.amount != v.amount || part.problem != v.reason || v.source == "unfilled" && (part.source != "default" || part.award.OptionID != "A") {
			t.Fatalf("自动选项与授权边界不符 %+v %+v", v, part)
		}
	}
	f.AutoPublisher = "admin"
	if supplementWindow(f, start, start) {
		t.Fatal("已生效额度不能直接更正")
	}
}

// TestMonthlyAutomaticStack 在不接触持久层的情况下验证同人叠加、空组合、金额上界和整人阻断，防止超发或少发。
func TestMonthlyAutomaticStack(t *testing.T) {
	for _, v := range []struct {
		items  []automaticPart
		want   float64
		reason string
	}{
		{[]automaticPart{{amount: 50}, {amount: 0}, {amount: 5}}, 55, ""},
		{nil, 0, "monthly_invalid"}, {[]automaticPart{{amount: 1e12}, {amount: 1}}, 0, "budget_cycle_allocation"},
		{[]automaticPart{{amount: 50}, {problem: "monthly_forbidden"}}, 0, "monthly_forbidden"},
	} {
		if sum, why := combinedAutomatic(v.items); sum != v.want || why != v.reason {
			t.Fatalf("同周期汇总错误 %v -> %v %s", v, sum, why)
		}
	}
}
