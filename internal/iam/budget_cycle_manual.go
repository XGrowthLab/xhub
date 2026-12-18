package iam

import (
	"time"

	"xorm.io/xorm"
)

// normalizeManualCycle 校验管理员的单次起止，按数据库精度统一成 UTC。仅在预览及保存请求中调用，拒绝混入固定发放或旧续期指令。
func normalizeManualCycle(in *BudgetCycleInput) error {
	if (in.AddWindow && in.ReplaceStart != nil) || in.ManualStart == nil || in.ManualEnd == nil || !in.FromForms || !in.Enabled || in.FinishPublished || len(in.UserIDs) > 0 || len(in.Overrides) > 0 || in.DefaultBudget != 0 || in.Schedule != (BudgetCycleSchedule{Timezone: "Asia/Shanghai"}) {
		return monthlyError("monthly_invalid", "schedule")
	}
	start, end := in.ManualStart.UTC().Truncate(time.Microsecond), in.ManualEnd.UTC().Truncate(time.Microsecond)
	// 与月度表单相同的跨度约束，防止创建无法关联的时间段。
	if start.IsZero() || !end.After(start) || end.Sub(start) > 62*24*time.Hour {
		return monthlyError("monthly_invalid", "period_end")
	}
	in.ManualStart, in.ManualEnd = &start, &end
	in.Schedule = BudgetCycleSchedule{Timezone: "Asia/Shanghai"}
	in.UserIDs = []string{}
	return nil
}

// manualCyclePreview 在保存及只读预览的同一事务中检查一次性窗口。正在使用的额度不能截短，已发布日期锁定，未发布草稿改期后须重新绑定。
func manualCyclePreview(s *xorm.Session, org string, old BudgetCyclePolicy, in BudgetCycleInput, out *BudgetCyclePreview, now time.Time) (*BudgetCyclePreview, error) {
	start, end := out.EffectiveAt, out.NextEnd
	if !start.After(now) {
		return nil, monthlyError("monthly_invalid", "period_start")
	}
	overlap, err := s.Where("organization_id=? AND start_at<? AND end_at>?", org, end, start).Exist(new(BudgetCyclePeriod))
	if err != nil {
		return nil, err
	}
	if overlap || (old.ManualEnd != nil && old.Enabled && !old.EffectiveAt.After(now) && start.Before(*old.ManualEnd)) {
		return nil, monthlyError("budget_cycle_conflict", "period_start")
	}
	windows, err := upcomingWindows(s, org, old, now)
	if err != nil {
		return nil, err
	}
	replaced, err := validateWindowEdit(windows, in)
	if err != nil {
		return nil, err
	}
	var published []MonthlyForm
	if err = s.Where("organization_id=? AND linked AND NOT voided AND status='published' AND period_start>?", org, now).Asc("id").Find(&published); err != nil {
		return nil, err
	}
	for _, f := range published {
		// 已发布只锁对应期次。旧自动续期首次转手动仍须原样承接已发布承诺。
		if old.ManualEnd != nil && !f.PeriodStart.Equal(replaced) {
			continue
		}
		out.Published = append(out.Published, f.Title)
		if !f.Studio || !f.PeriodStart.Equal(start) || !f.PeriodEnd.Equal(end) {
			out.Issues = append(out.Issues, BudgetCycleIssue{Code: "monthly_cycle_mismatch"})
		}
	}
	out.CanApply = len(out.Issues) == 0
	return out, nil
}

// plannedCycleEnd 给关联、预检和发布返回待执行的真实截止时间。单次窗口生效后只剩关账任务，禁止将其用作下一期。
func plannedCycleEnd(p BudgetCyclePolicy) (time.Time, error) {
	if p.ManualEnd != nil {
		if !p.NextRunAt.Equal(p.EffectiveAt) || !p.ManualEnd.After(p.NextRunAt) {
			return time.Time{}, monthlyError("monthly_cycle_mismatch", "period_start")
		}
		return *p.ManualEnd, nil
	}
	return budgetCycleNext(p.NextRunAt, p.Schedule)
}

// runningCycleWindow 供到期任务定位正在执行的窗口。一次性排期使用原始边界，即使网关延迟重启也不会顺延或生成后续月份。
func runningCycleWindow(now time.Time, p BudgetCyclePolicy) (time.Time, time.Time, error) {
	if p.ManualEnd != nil {
		if now.Before(p.EffectiveAt) || !now.Before(*p.ManualEnd) {
			return time.Time{}, time.Time{}, monthlyError("budget_cycle_conflict", "period")
		}
		return p.EffectiveAt, *p.ManualEnd, nil
	}
	return budgetCycleWindow(now, p.Schedule)
}
