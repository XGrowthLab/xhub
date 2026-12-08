package iam

import (
	"errors"
	"math"
	"slices"
	"testing"
	"time"
)

// monthlyTestInput 构造可发布的合成单选表单；参数 now 决定开放窗口，返回独立输入，不写数据。
func monthlyTestInput(now time.Time) MonthlyFormInput {
	start := now.UTC().Add(2 * time.Hour)
	return MonthlyFormInput{Title: "AI allowance selection", Description: "Choose the plan for the next period.", Month: start.Format("2006-01"), Timezone: "UTC", OpensAt: now.Add(-time.Hour), ClosesAt: now.Add(time.Hour), PeriodStart: start, PeriodEnd: start.Add(30 * 24 * time.Hour), Options: []MonthlyOption{{ID: "gateway", Label: "Company gateway", AmountUSD: quotaLimit(1000)}, {ID: "reimburse", Label: "Reimbursement"}}, DefaultOptionID: "gateway", TeamIDs: []string{}, UserIDs: []string{}}
}

// monthlyAssertError 验证领域错误包含稳定代码和字段；仅断言内存结果，无外部资源需清理。
func monthlyAssertError(t *testing.T, err error, code, field string) {
	t.Helper()
	var e *MonthlyError
	if !errors.As(err, &e) || e.Code != code || (field != "" && e.Field != field) {
		t.Fatalf("业务错误不匹配: got=%v want=%s/%s", err, code, field)
	}
}

// TestMonthlyValidation 覆盖草稿正常配置、边界日期和字段失败；纯函数测试，不产生数据库数据。
func TestMonthlyValidation(t *testing.T) {
	now := time.Date(2026, 12, 7, 9, 0, 0, 0, time.UTC)
	f, err := validateMonthlyForm(monthlyTestInput(now))
	if err != nil || f.DefaultOptionID != "gateway" {
		t.Fatalf("正常表单被拒绝: %+v %v", f, err)
	}
	cases := []struct {
		name, field string
		change      func(*MonthlyFormInput)
	}{
		{"空标题", "title", func(i *MonthlyFormInput) { i.Title = " " }},
		{"超长说明", "description", func(i *MonthlyFormInput) { i.Description = string(make([]rune, 4001)) }},
		{"未知时区", "timezone", func(i *MonthlyFormInput) { i.Timezone = "not/a-zone" }},
		{"服务器本地时区", "timezone", func(i *MonthlyFormInput) { i.Timezone = "Local" }},
		{"错误月份", "month", func(i *MonthlyFormInput) { i.Month = "2026-13" }},
		{"相同开闭时间", "closes_at", func(i *MonthlyFormInput) { i.ClosesAt = i.OpensAt }},
		{"截止晚于生效", "period_start", func(i *MonthlyFormInput) { i.ClosesAt = i.PeriodStart.Add(time.Second) }},
		{"结束早于生效", "period_start", func(i *MonthlyFormInput) { i.PeriodEnd = i.PeriodStart }},
		{"展示月份不符", "period_start", func(i *MonthlyFormInput) { i.Month = "2027-01" }},
		{"过长周期", "period_start", func(i *MonthlyFormInput) { i.PeriodEnd = i.PeriodStart.Add(63 * 24 * time.Hour) }},
		{"没有选项", "options", func(i *MonthlyFormInput) { i.Options = nil }},
		{"选项重复", "options", func(i *MonthlyFormInput) { i.Options[1].ID = "gateway" }},
		{"非法选项ID", "options", func(i *MonthlyFormInput) { i.Options[0].ID = "../bad" }},
		{"没有选项名称", "options", func(i *MonthlyFormInput) { i.Options[0].Label = "" }},
		{"负金额", "amount_usd", func(i *MonthlyFormInput) { i.Options[0].AmountUSD = quotaLimit(-1) }},
		{"非法金额", "amount_usd", func(i *MonthlyFormInput) { i.Options[0].AmountUSD = quotaLimit(math.NaN()) }},
		{"不存在默认值", "default_option_id", func(i *MonthlyFormInput) { i.DefaultOptionID = "missing" }},
		{"重复团队", "team_ids", func(i *MonthlyFormInput) { i.TeamIDs = []string{"a", "a"} }},
		{"空用户ID", "user_ids", func(i *MonthlyFormInput) { i.UserIDs = []string{""} }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			in := monthlyTestInput(now)
			tc.change(&in)
			_, err := validateMonthlyForm(in)
			monthlyAssertError(t, err, "monthly_invalid", tc.field)
		})
	}
	in := monthlyTestInput(now)
	got, err := validateMonthlyForm(in)
	if err != nil {
		t.Fatal(err)
	}
	*in.Options[0].AmountUSD = 25
	if *got.Options[0].AmountUSD != 1000 {
		t.Fatal("规范化结果共享输入金额指针")
	}
}

// TestMonthlyAccessAndWindow 验证授权动作与范围绑定、全范围写权限和半开时间边界；纯内存，无需清理。
func TestMonthlyAccessAndWindow(t *testing.T) {
	a := &monthlyAccess{Grants: []MonthlyGrant{{Action: "entry.read", TeamIDs: []string{"a"}}, {Action: "entry.export", TeamIDs: []string{"b"}}, {Action: "form.write", TeamIDs: []string{"a"}}}}
	if a.allows("entry.export", "a") || a.allows("entry.read", "b") || a.allows("entry.read", "") {
		t.Fatal("权限和不同范围被交叉组合")
	}
	if !a.allows("entry.export", "b") || !a.covers("form.write", &MonthlyForm{TeamIDs: []string{"a"}}) || a.covers("form.write", &MonthlyForm{}) || a.covers("form.write", &MonthlyForm{TeamIDs: []string{"a", "b"}}) {
		t.Fatal("表单全部范围授权边界错误")
	}
	all, ids := a.scope("entry.read")
	if all || !slices.Equal(ids, []string{"a"}) {
		t.Fatal("动作范围错误")
	}
	start := time.Date(2026, 12, 7, 0, 0, 0, 0, time.UTC)
	f := MonthlyForm{Status: "published", OpensAt: start, ClosesAt: start.Add(time.Hour), Options: []MonthlyOption{{ID: "default", Label: "Default"}}, DefaultOptionID: "default"}
	for _, tc := range []struct {
		at   time.Time
		want string
	}{{start.Add(-time.Nanosecond), "upcoming"}, {start, "open"}, {f.ClosesAt.Add(-time.Nanosecond), "open"}, {f.ClosesAt, "closed"}} {
		if got := monthlyFormState(&f, tc.at); got != tc.want {
			t.Fatalf("窗口边界错误: %s %s", got, tc.want)
		}
	}
	f.Status = "draft"
	if monthlyFormState(&f, start) != "draft" {
		t.Fatal("草稿被当作开放表单")
	}
	e := MonthlyEntry{Source: "unfilled"}
	monthlyEffectiveEntry(&f, &e)
	if e.OptionID != "" || e.Source != "unfilled" || e.EffectiveOptionID != "default" {
		t.Fatal("默认值覆盖了原始填写状态")
	}
}

// TestMonthlyRoleValidation 验证角色名称、动作目录、团队范围和报表种类；纯内存，无外部副作用。
func TestMonthlyRoleValidation(t *testing.T) {
	for _, in := range []MonthlyRoleInput{{Name: "", Grants: []MonthlyGrant{{Action: "entry.read"}}}, {Name: "Finance"}, {Name: "Finance", Grants: []MonthlyGrant{{Action: "org.admin"}}}, {Name: "Finance", Grants: []MonthlyGrant{{Action: "entry.read", TeamIDs: []string{""}}}}} {
		if _, err := validateMonthlyRole(in); err == nil {
			t.Fatal("非法角色被接受")
		}
	}
	r, err := validateMonthlyRole(MonthlyRoleInput{Name: "Finance", Grants: []MonthlyGrant{{Action: "entry.read"}}})
	if err != nil || len(r.Grants) != 1 || r.Grants[0].TeamIDs == nil {
		t.Fatalf("正常角色失败: %+v %v", r, err)
	}
	if _, err = monthlyExportAction("unknown"); err == nil {
		t.Fatal("未知报表未拒绝")
	}
	if action, err := monthlyExportAction("choices"); err != nil || action != "entry.export" {
		t.Fatal("选择表权限错误")
	}
	if action, err := monthlyExportAction("usage"); err != nil || action != "usage.export" {
		t.Fatal("用量表权限错误")
	}
}
