package iam

import (
	"math"
	"testing"
	"time"
)

// TestCreditCalendar 用固定的北京元旦与闰月验证到账、到期和填报截止的半开区间。
// 不改进程时钟，无需清理；错误年份、格式与已过期日期必须拒绝。
func TestCreditCalendar(t *testing.T) {
	now := time.Date(2027, 12, 31, 16, 0, 0, 0, time.UTC)
	month, start, end := creditMonth(now)
	if month != "2028-01" || !start.Equal(now) || !end.Equal(now.AddDate(0, 0, 31)) {
		t.Fatalf("北京跨年边界有误 %s %s %s", month, start, end)
	}
	next, expiry, err := creditWindow("2028-02", now, now)
	if err != nil || !next.Equal(end) || expiry.Sub(next) != 29*24*time.Hour {
		t.Fatalf("闰月应从月初开始且持续二十九天，实际 %v %v %v", next, expiry, err)
	}
	mid := start.Add(15 * time.Hour)
	from, until, err := creditWindow(month, mid, now)
	if err != nil || !from.Equal(mid) || !until.Equal(end) {
		t.Fatalf("本月填报截止后应立即生效并在月末过期，实际 %v %v %v", from, until, err)
	}
	for _, bad := range []string{"", "2027-12", "2028-1", "2028-13", "9999-12"} {
		if _, _, err := creditWindow(bad, now, now); err == nil {
			t.Errorf("误接收无效月份 %q", bad)
		}
	}
	if _, _, err := creditWindow(month, end, mid); err == nil {
		t.Error("误接收超出额度月份的截止日")
	}
	if _, _, err := creditWindow(month, start, mid); err == nil {
		t.Error("误接收已过去的发放时刻")
	}
}

// TestCreditDraftAndOptions 验证同一份表单中手填日期不能覆盖额度月份、两类选项组以及默认值的失败边界。
// 仅构造内存草稿，不产生模板、用户或调度记录。
func TestCreditDraftAndOptions(t *testing.T) {
	now := time.Date(2027, 1, 1, 10, 0, 0, 0, time.UTC)
	zero, one, two, nan := 0.0, 1.0, 2.0, math.NaN()
	options := []MonthlyOption{{ID: "a", Label: "Plan A", AmountUSD: &one, PoolUSD: &two}, {ID: "c", Label: "No credits", AmountUSD: &zero, PoolUSD: &zero}}
	in := MonthlyFormInput{Title: "Test", Studio: true, Timezone: "Asia/Shanghai", QuotaMonth: "2027-02", OpensAt: now, ClosesAt: now.Add(time.Hour), PeriodStart: now, PeriodEnd: now, Options: options, DefaultOptionID: "c"}
	f, err := monthlyDraft(in, now)
	if err != nil || f.QuotaMonth != "2027-02" || f.PeriodStart.In(quotaZone).Day() != 1 || f.PeriodEnd.Sub(f.PeriodStart) != 28*24*time.Hour {
		t.Fatalf("草稿未使用服务端生成的自然月 %v %v", f, err)
	}
	if creditOptions(f.Options, "c") != nil || creditOptions(options, "") == nil || creditOptions(options, "bad") == nil {
		t.Fatal("零额默认项或缺少默认项处理错误")
	}
	for _, bad := range []MonthlyOption{{ID: "a"}, {ID: "a", AmountUSD: &two, PoolUSD: &one}, {ID: "a", AmountUSD: &zero, PoolUSD: &nan}} {
		if creditOptions([]MonthlyOption{bad}, "a") == nil {
			t.Errorf("非法金额未拦截 %v", bad)
		}
	}
	in.Linked = true
	if _, err := monthlyDraft(in, now); err == nil {
		t.Fatal("绕过发放模式校验")
	}
	in.Linked = false
	in.Timezone = "UTC"
	if _, err := monthlyDraft(in, now); err == nil {
		t.Fatal("自然月不允许自行切换时区")
	}
	cmd := StudioCommand{Kind: "plan", Name: "Reusable"}
	cmd.Spec.Options = []MonthlyOption{{ID: "a", Label: "A"}, {ID: "b", Label: "B"}}
	cmd.Spec.Default = "b"
	if err := validStudioSpec(cmd, now); err != nil {
		t.Fatalf("无金额的问卷组应可复用 %v", err)
	}
	cmd.Spec.Options[0].AmountUSD = &zero
	if validStudioSpec(cmd, now) == nil {
		t.Fatal("发放组不能把缺失金额当作零")
	}
	cmd.Spec.Options[1].AmountUSD = &one
	if err := validStudioSpec(cmd, now); err != nil {
		t.Fatalf("完整的发放组应允许零 %v", err)
	}
}

// TestCreditAdjustmentBoundaries 以个人一千、团队一千五的选项核算净缺口和组织提醒边界。
// 所有金额为内存输入，校验仅返回提示且不改变账本，不需要清理。
func TestCreditAdjustmentBoundaries(t *testing.T) {
	one, full, zero := 1000.0, 1500.0, 0.0
	a, c := MonthlyOption{AmountUSD: &one, PoolUSD: &full}, MonthlyOption{AmountUSD: &zero}
	if changeShortfall(300, a, c) != 200 || changeShortfall(500, a, c) != 0 || changeShortfall(0, c, a) != 0 || !math.IsInf(changeShortfall(999, a, MonthlyOption{}), 1) {
		t.Fatal("改选只应按团队净变化核算短缺，空金额须拒绝")
	}
	if contribution(MonthlyOption{AmountUSD: &one}) != one || contribution(c) != 0 || contribution(a) != full {
		t.Fatal("未单列团队计入额时个人额度必须全额抵消")
	}
	if monthlyNotice(0, 500, 1) != nil || monthlyNotice(500, 500, 0) != nil || monthlyNotice(500, 499, 0.1) != nil {
		t.Fatal("关闭、内部转账或阈值以下不应触发预警")
	}
	if n := monthlyNotice(500, 500, 1); n == nil || n.Delta != 1 || n.Added != 500 || n.Threshold != 500 || monthlyNotice(500, 499, 1) == nil {
		t.Fatal("达到阈值或后续分配均应提醒")
	}
}

// TestCreditApprovalRoleChoice 在不连接数据库的条件下验证组织管理员、团队负责人和指定人员互斥。
// 不创建任何真实权限，验证无角色、重复配置和人数不足的节点不可保存。
func TestCreditApprovalRoleChoice(t *testing.T) {
	for i, step := range []StudioStep{{Name: "Org", Mode: "single", OrgAdmin: true}, {Name: "Team", Mode: "all", Lead: true}, {Name: "Org", Mode: "any", OrgAdmin: true, Lead: true}, {Name: "Org", Mode: "single", OrgAdmin: true, Reviewers: []string{"a"}}, {Name: "Team", Mode: "single"}, {Name: "Group", Mode: "all", Reviewers: []string{"a"}}} {
		if (validStudioSteps([]StudioStep{step}) == nil) != (i < 2) {
			t.Errorf("审批人来源校验有误 %v", step)
		}
	}
}

// TestCreditUsageExportSnapshot 使用两个成员的冻结名册和拆账明细验证实际金额、零用量和迟到入账版本差异。
// 不接数据库；错误的团队、未知成员、重复名册均应拒绝，只操作内存副本，无须清理。
func TestCreditUsageExportSnapshot(t *testing.T) {
	entry := MonthlyExportRow{MonthlyEntry: MonthlyEntry{UserID: "a", TeamID: "r", TeamName: "Research"}}
	second := MonthlyExportRow{MonthlyEntry: MonthlyEntry{UserID: "b", TeamID: "r", TeamName: "Research"}}
	rows := []MonthlyExportRow{entry, second}
	usage := []BudgetCycleUsage{{UserID: "a", TeamID: "r", Requests: 1, CostUSD: 7, PromptTokens: 8, CompletionTokens: 4}, {UserID: "a", TeamID: "r", CostUSD: 1}}
	if err := fillCreditUsage(rows, usage); err != nil || rows[0].Requests != 1 || rows[0].CostUSD != 8 || rows[0].PromptTokens != 8 || rows[0].CompletionTokens != 4 || rows[1].Requests != 0 || rows[1].UsageTeamName != "Research" {
		t.Fatalf("未按扣款来源保留实际消费和零用量成员 %v %v", rows, err)
	}
	if monthlyExportChanged(rows[1], second) || !monthlyExportChanged(rows[0], entry) || !monthlyExportChanged(MonthlyExportRow{Requests: 1}, entry) {
		t.Fatal("用量或请求数变化应更新报表标记")
	}
	at := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	local := at.In(time.FixedZone("CST", 8*3600))
	entry.AppliedAt = &at
	second.AppliedAt = &local
	if monthlyExportChanged(entry, second) || !monthlyExportChanged(second, rows[1]) {
		t.Fatal("同一时刻应视作未变，首次执行要标记变动")
	}
	for _, bad := range []BudgetCycleUsage{{UserID: "a", TeamID: "other"}, {UserID: "missing", TeamID: "r"}} {
		if err := fillCreditUsage([]MonthlyExportRow{entry}, []BudgetCycleUsage{bad}); err == nil {
			t.Fatal("越权扣款行不能混入财务导出")
		}
	}
	if err := fillCreditUsage([]MonthlyExportRow{entry, entry}, nil); err == nil {
		t.Fatal("重复名册不应生成快照")
	}
}
