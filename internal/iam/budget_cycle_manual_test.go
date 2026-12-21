package iam

import (
	"slices"
	"testing"
	"time"
)

// TestBudgetCycleSingleWindow 使用内存时钟检查单次周期的输入、开闭边界和关账行为，不写数据库。
func TestBudgetCycleSingleWindow(t *testing.T) {
	start := time.Date(2027, 1, 31, 8, 0, 0, 0, time.FixedZone("CST", 28800))
	end := start.Add(62 * 24 * time.Hour)
	in := BudgetCycleInput{ManualStart: &start, ManualEnd: &end, FromForms: true, Enabled: true, Schedule: BudgetCycleSchedule{Timezone: "Asia/Shanghai"}}
	if err := normalizeManualCycle(&in); err != nil || in.ManualStart.Location() != time.UTC {
		t.Fatalf("北京时间转换失败 %v", err)
	}
	if _, err := plannedCycleEnd(BudgetCyclePolicy{NextRunAt: start, EffectiveAt: start, ManualEnd: &end}); err != nil {
		t.Fatal(err)
	}
	p := BudgetCyclePolicy{NextRunAt: end, EffectiveAt: start, ManualEnd: &end}
	if _, err := plannedCycleEnd(p); err == nil {
		t.Fatal("关账任务被识别为下一期")
	}
	if a, b, err := runningCycleWindow(start, p); err != nil || !start.Equal(a) || !end.Equal(b) {
		t.Fatal("生效日没有采用自定义时间")
	}
	for _, ts := range []time.Time{start.Add(-time.Second), end, end.Add(24 * time.Hour)} {
		if _, _, err := runningCycleWindow(ts, p); err == nil {
			t.Fatalf("不应在周期外生成续期 %v", ts)
		}
	}
	for _, ts := range []time.Time{start, start.Add(-time.Second), end.Add(time.Second)} {
		in.ManualEnd = &ts
		if normalizeManualCycle(&in) == nil {
			t.Fatalf("非法截止时间被接受 %v", ts)
		}
	}
	in.ManualEnd = &end
	in.Schedule.Day = 15
	if normalizeManualCycle(&in) == nil {
		t.Fatal("单次周期不应接受续期日")
	}
	in.Schedule.Day = 0
	in.UserIDs = []string{"legacy"}
	if normalizeManualCycle(&in) == nil {
		t.Fatal("单次周期混入固定名单")
	}
}

// TestCycleStudioAudienceAndFlow 以独立内存身份验证模板范围、跨用途审批限制和姓名过滤，断言不会返回未知标识，无需清理。
func TestCycleStudioAudienceAndFlow(t *testing.T) {
	a := &monthlyAccess{Admin: true, OrganizationID: "org"}
	spec := TemplateSpec{Teams: []string{"ops"}, Users: []string{"person"}}
	f, err := audienceScope(a, spec)
	if err != nil || f.OrganizationID != "org" || !slices.Equal(f.UserIDs, spec.Users) {
		t.Fatalf("人员模板没有保留选人范围 %v", err)
	}
	spec.Default = "opt"
	if _, err = audienceScope(a, spec); err == nil {
		t.Fatal("人员模板接受了方案字段")
	}
	if _, err = audienceScope(&monthlyAccess{}, TemplateSpec{}); err == nil {
		t.Fatal("无权设置全组织")
	}
	if draftApprovalMatches("archive", false) || draftApprovalMatches("batch", true) || !draftApprovalMatches("increase", true) || draftApprovalMatches("archive", true) || draftApprovalMatches("batch", false) || !draftApprovalMatches("change", true) || draftApprovalMatches("pool", true) {
		t.Fatal("审批场景匹配错误")
	}
	if names := pathNames([]string{"one", "missing", "two"}, map[string]string{"two": "B", "one": "A", "third": "X"}); !slices.Equal(names, []string{"A", "B"}) {
		t.Fatal("姓名泄漏或顺序变化")
	}
}

// TestBudgetCycleWindowQueue 用内存区间验证相邻及重叠均可建、未知编辑目标和版本隔离，无持久化副作用。
func TestBudgetCycleWindowQueue(t *testing.T) {
	a := time.Date(2027, 1, 1, 0, 0, 0, 0, time.UTC)
	b := a.Add(time.Hour)
	c := b.Add(time.Hour)
	d := c.Add(time.Hour)
	windows := []CycleWindow{{"org", a, b, 1}, {"org", b, c, 2}}
	input := BudgetCycleInput{ManualStart: &c, ManualEnd: &d, AddWindow: true}
	if target, err := validateWindowEdit(windows, input); err != nil || !target.IsZero() {
		t.Fatalf("相邻周期冲突 %v", err)
	}
	input.ManualStart = &b
	if _, err := validateWindowEdit(windows, input); err != nil {
		t.Fatal("不应阻止重叠")
	}
	input.AddWindow = false
	input.ReplaceStart = &b
	if target, err := validateWindowEdit(windows, input); err != nil || !target.Equal(b) {
		t.Fatal("无法单独编辑第二期")
	}
	same := append(windows, CycleWindow{"org", b, d, 3})
	if _, err := validateWindowEdit(same, input); err == nil {
		t.Fatal("起点不唯一时不能盲改")
	}
	input.ReplaceEnd = &d
	if _, err := validateWindowEdit(same, input); err != nil {
		t.Fatal("应按起止时间精确定位")
	}
	input.ReplaceStart = &c
	if _, err := validateWindowEdit(windows, input); err == nil {
		t.Fatal("更新不存在的期次")
	}
	p := BudgetCyclePolicy{Enabled: true, Revision: 7, ManualEnd: &d}
	if projectWindow(p, same, b).Enabled || projectWindow(p, same, b, d).Revision != 3 {
		t.Fatal("同起点的期次被错误关联")
	}
	if q := projectWindow(p, windows, a); q.Revision != 1 || !q.ManualEnd.Equal(b) || p.Revision != 7 {
		t.Fatal("投影污染其他期次")
	}
	if projectWindow(p, windows, d).Enabled {
		t.Fatal("错误沿用最近一期")
	}
}

// TestCycleStudioWholeAndReviewers 校验整表授权及多人审批的边界，纯函数没有外部依赖或清理工作。
func TestCycleStudioWholeAndReviewers(t *testing.T) {
	rows := []DispatchRow{{Whole: true, Form: "f", Confirm: true, User: "a"}, {Whole: true, Form: "f", Confirm: true, User: "b"}}
	if checkFormConfirmation(rows, rows) != nil || checkFormConfirmation(rows, rows[:1]) == nil || checkFormConfirmation(rows, nil) == nil {
		t.Fatal("整表确认范围异常")
	}
	rows[0].Partial = true
	if checkFormConfirmation(rows, rows) == nil {
		t.Fatal("部分团队权限可确认整张表")
	}
	if validReviewerCount("any", 1) || validReviewerCount("all", 1) || !validReviewerCount("single", 1) || !validReviewerCount("all", 2) || validReviewerCount("other", 2) {
		t.Fatal("会签或签人数条件异常")
	}
}

// TestBudgetCyclePersonalBalance 以本人、其他人、待发和已到期的内存台账验证叠加摘要、同日到期合计、超额和空结果；不写数据库。
func TestBudgetCyclePersonalBalance(t *testing.T) {
	now := time.Now()
	first := now.Add(time.Hour)
	p := BudgetCyclePeriod{UserID: "u", Status: "active", StartAt: now, EndAt: first, BaseBudget: 100, Spend: 25}
	list := []BudgetCyclePeriod{p, p, p, p, p, p}
	list[1].UserID = "v"
	list[2].Status = "blocked"
	list[3].EndAt = now
	list[4].EndAt = first.Add(time.Hour)
	if personalBalance(list[:4], "u", now) != nil || personalBalance(list, "", now) != nil {
		t.Fatal("单期或匿名不应返回汇总")
	}
	result := personalBalance(list, "u", now)
	if result == nil || result.Count != 3 || result.Available != 225 || result.FirstAmount != 150 || result.FirstEnd == nil || !first.Equal(*result.FirstEnd) {
		t.Fatalf("最早到期余额计算错误 %+v", result)
	}
	list[0].Spend = 400
	if personalBalance(list, "u", now).Available != 0 {
		t.Fatal("超额时不应出现负余额")
	}
}
