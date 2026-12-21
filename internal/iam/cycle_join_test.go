package iam

import (
	"testing"
	"time"
)

// TestMonthlyTeamAudience 用独立时钟覆盖入组范围、截止瞬间、旧人工方案和作废状态；纯值测试无须清理。
func TestMonthlyTeamAudience(t *testing.T) {
	start := time.Date(2028, 1, 1, 0, 0, 0, 0, time.UTC)
	f := MonthlyForm{Studio: true, Status: "published", TeamIDs: []string{"one"}, ClosesAt: start, PeriodStart: start, PeriodEnd: start.Add(time.Hour)}
	before := start.Add(-time.Nanosecond)
	if !acceptsNewMember(&f, "one", before, start) || acceptsNewMember(&f, "other", before, before) || acceptsNewMember(&f, "one", start, before) {
		t.Fatal("整团队问卷应仅在截止前跟随指定团队")
	}
	f.Linked = true
	if acceptsNewMember(&f, "one", before, before) {
		t.Fatal("旧确认方案不能扩展名单")
	}
	f.AutoPublisher = "admin"
	f.TeamIDs = nil
	if !acceptsNewMember(&f, "two", start, start) || !acceptsNewMember(&f, "two", start, before) || acceptsNewMember(&f, "two", before, f.PeriodEnd) {
		t.Fatal("自动发放方案应按原到期日停止追加")
	}
	f.UserIDs = []string{"someone"}
	if acceptsNewMember(&f, "two", before, start) {
		t.Fatal("指定成员不随团队扩展")
	}
	f.UserIDs = nil
	f.Voided = true
	if acceptsNewMember(&f, "one", before, start) {
		t.Fatal("已作废方案不能补发")
	}
}
