package iam

import "time"

// BudgetCycleSchedule 描述组织自然月周期；Day=0表示月底，1至31在短月取末日，Hour/Minute按指定IANA时区解释。
// 策略配置与预览共用，不包含启停或金额；夏令时缺失时刻顺延，重复时刻取第一次发生，均返回UTC边界。
type BudgetCycleSchedule struct {
	Day      int    `json:"day"`
	Hour     int    `json:"hour"`
	Minute   int    `json:"minute"`
	Timezone string `json:"timezone"`
}

// validateBudgetCycleSchedule 检查组织周期的日期、时分和IANA时区；配置及纯日历计算调用，无存储副作用。
// 不使用服务器Local时区，非法参数返回稳定字段错误，不静默回退到UTC或另一日期。
func validateBudgetCycleSchedule(s BudgetCycleSchedule) error {
	if s.Day < 0 || s.Day > 31 {
		return monthlyError("monthly_invalid", "schedule.day")
	}
	if s.Hour < 0 || s.Hour > 23 || s.Minute < 0 || s.Minute > 59 {
		return monthlyError("monthly_invalid", "schedule.time")
	}
	if s.Timezone == "" || s.Timezone == "Local" {
		return monthlyError("monthly_invalid", "schedule.timezone")
	}
	if _, err := time.LoadLocation(s.Timezone); err != nil {
		return monthlyError("monthly_invalid", "schedule.timezone")
	}
	return nil
}

// budgetCycleBoundary 返回指定月份的周期边界；month允许跨年归一化，实际年份须可在RFC3339中表示。
// 策略预览和执行使用相同规则，DST重叠取最早时刻，缺失墙上时间顺延到首个有效分钟，不逐月漂移。
func budgetCycleBoundary(year int, month time.Month, s BudgetCycleSchedule) (time.Time, error) {
	if err := validateBudgetCycleSchedule(s); err != nil {
		return time.Time{}, err
	}
	first := time.Date(year, month, 1, 0, 0, 0, 0, time.UTC)
	if first.Year() < 1 || first.Year() > 9999 {
		return time.Time{}, monthlyError("monthly_invalid", "schedule.year")
	}
	last := first.AddDate(0, 1, -1).Day()
	day := s.Day
	if day == 0 || day > last {
		day = last
	}
	wall := time.Date(first.Year(), first.Month(), day, s.Hour, s.Minute, 0, 0, time.UTC)
	loc, _ := time.LoadLocation(s.Timezone)
	// 从邻近日获取可能偏移，再反算UTC候选；不能依赖time.Date对重复时刻的不保证选择。
	var earliest time.Time
	seen := map[int]bool{}
	for delta := -48; delta <= 48; delta += 6 {
		_, offset := wall.Add(time.Duration(delta) * time.Hour).In(loc).Zone()
		if seen[offset] {
			continue
		}
		seen[offset] = true
		candidate := wall.Add(-time.Duration(offset) * time.Second)
		local := candidate.In(loc)
		if local.Year() == wall.Year() && local.Month() == wall.Month() && local.Day() == day && local.Hour() == s.Hour && local.Minute() == s.Minute && local.Second() == 0 {
			if earliest.IsZero() || candidate.Before(earliest) {
				earliest = candidate
			}
		}
	}
	if !earliest.IsZero() {
		return earliest, nil
	}
	// 仅缺失时刻走分钟扫描，也覆盖整日跳过；选择首个不早于目标本地日期/时分的实际时刻。
	for candidate := wall.Add(-48 * time.Hour); !candidate.After(wall.Add(48 * time.Hour)); candidate = candidate.Add(time.Minute) {
		local := candidate.In(loc)
		localWall := time.Date(local.Year(), local.Month(), local.Day(), local.Hour(), local.Minute(), 0, 0, time.UTC)
		if !localWall.Before(wall) {
			return candidate.UTC(), nil
		}
	}
	return time.Time{}, monthlyError("monthly_invalid", "schedule.timezone")
}

// budgetCycleWindow 按服务端时刻定位左闭右开的自然月周期；跨月仍按原Day计算，短月不会改变后续刷新日。
// 预览、补执行与测试共用；返回UTC起止或校验错误，不生成周期记录，也不修改消费。
func budgetCycleWindow(now time.Time, s BudgetCycleSchedule) (time.Time, time.Time, error) {
	if err := validateBudgetCycleSchedule(s); err != nil {
		return time.Time{}, time.Time{}, err
	}
	if now.IsZero() {
		return time.Time{}, time.Time{}, monthlyError("monthly_invalid", "now")
	}
	loc, _ := time.LoadLocation(s.Timezone)
	local := now.In(loc)
	start, err := budgetCycleBoundary(local.Year(), local.Month(), s)
	if err != nil {
		return time.Time{}, time.Time{}, err
	}
	if now.Before(start) {
		previous, err := budgetCycleBoundary(local.Year(), local.Month()-1, s)
		return previous, start, err
	}
	next, err := budgetCycleBoundary(local.Year(), local.Month()+1, s)
	return start, next, err
}

// budgetCycleNext 返回严格晚于now的下一个刷新边界；首次启用/规则变更用它避免保存即充值或重复执行。
// 参数为绝对时刻及已选配置，返回UTC时刻或字段错误，无存储副作用。
func budgetCycleNext(now time.Time, s BudgetCycleSchedule) (time.Time, error) {
	_, next, err := budgetCycleWindow(now, s)
	return next, err
}
