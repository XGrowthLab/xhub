package iam

import (
	"testing"
	"time"
)

// TestBudgetCycleCalendar 验证自然月、短月、闰年、跨年、时区及DST边界；纯函数输入固定日期，无需数据库或清理。
func TestBudgetCycleCalendar(t *testing.T) {
	for _, tc := range []struct {
		name     string
		year     int
		month    time.Month
		schedule BudgetCycleSchedule
		want     string
	}{
		{"上海每月一日", 2027, 1, BudgetCycleSchedule{1, 0, 0, "Asia/Shanghai"}, "2026-12-31T16:00:00Z"},
		{"三十一日短月", 2027, 2, BudgetCycleSchedule{31, 0, 0, "UTC"}, "2027-02-28T00:00:00Z"},
		{"三月恢复三十一", 2027, 3, BudgetCycleSchedule{31, 0, 0, "UTC"}, "2027-03-31T00:00:00Z"},
		{"闰年月底", 2028, 2, BudgetCycleSchedule{0, 23, 59, "UTC"}, "2028-02-29T23:59:00Z"},
		{"跨年归一化", 2026, 13, BudgetCycleSchedule{5, 10, 15, "UTC"}, "2027-01-05T10:15:00Z"},
		{"半小时时区", 2026, 12, BudgetCycleSchedule{5, 10, 15, "Asia/Kolkata"}, "2026-12-05T04:45:00Z"},
		{"夏令时缺失顺延", 2026, 3, BudgetCycleSchedule{8, 2, 30, "America/New_York"}, "2026-03-08T07:00:00Z"},
		{"夏令时重复取首次", 2026, 11, BudgetCycleSchedule{1, 1, 30, "America/New_York"}, "2026-11-01T05:30:00Z"},
		{"整日跳过顺延", 2011, 12, BudgetCycleSchedule{30, 0, 0, "Pacific/Apia"}, "2011-12-30T10:00:00Z"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := budgetCycleBoundary(tc.year, tc.month, tc.schedule)
			if err != nil || got.Format(time.RFC3339) != tc.want {
				t.Fatalf("周期边界错误: got=%s err=%v want=%s", got, err, tc.want)
			}
			start, end, err := budgetCycleWindow(got, tc.schedule)
			if err != nil || !start.Equal(got) || !end.After(start) {
				t.Fatalf("边界时刻必须属于新周期: start=%s end=%s err=%v", start, end, err)
			}
			before, until, err := budgetCycleWindow(got.Add(-time.Nanosecond), tc.schedule)
			if err != nil || !until.Equal(got) || !before.Before(until) {
				t.Fatalf("边界前必须属于旧周期: start=%s end=%s err=%v", before, until, err)
			}
			next, err := budgetCycleNext(got, tc.schedule)
			if err != nil || !next.Equal(end) {
				t.Fatalf("首次保存不能立刻充值: next=%s end=%s err=%v", next, end, err)
			}
		})
	}
}

// TestBudgetCycleCalendarInvalid 验证非法日期、时间与时区明确失败，不以服务器时区兜底；纯计算，无清理。
func TestBudgetCycleCalendarInvalid(t *testing.T) {
	for _, s := range []BudgetCycleSchedule{{-1, 0, 0, "UTC"}, {32, 0, 0, "UTC"}, {1, 24, 0, "UTC"}, {1, 0, 60, "UTC"}, {1, -1, 0, "UTC"}, {1, 0, -1, "UTC"}, {1, 0, 0, ""}, {1, 0, 0, "Local"}, {1, 0, 0, "Not/AZone"}} {
		if _, err := budgetCycleBoundary(2027, 1, s); err == nil {
			t.Fatalf("无效周期未拒绝: %+v", s)
		}
		if _, _, err := budgetCycleWindow(time.Now(), s); err == nil {
			t.Fatalf("无效窗口未拒绝: %+v", s)
		}
	}
	s := BudgetCycleSchedule{1, 0, 0, "UTC"}
	if _, err := budgetCycleBoundary(10000, 1, s); err == nil {
		t.Fatal("RFC3339之外的年份未拒绝")
	}
	if _, err := budgetCycleNext(time.Time{}, s); err == nil {
		t.Fatal("零检查时间未拒绝")
	}
}
