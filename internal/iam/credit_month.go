package iam

import (
	"time"
	"xorm.io/xorm"
)

// quotaZone 固定使用北京时间解释自然月，避免服务器时区、浏览器时区和跨年切换导致同一笔额度跨月。
var quotaZone = time.FixedZone("Asia/Shanghai", 8*60*60)

// creditMonth 根据业务时刻返回北京年月和对应的 UTC 半开区间。供统计、审批、迁移及工作台使用，不读系统时钟。
func creditMonth(now time.Time) (string, time.Time, time.Time) {
	t := now.In(quotaZone)
	start := time.Date(t.Year(), t.Month(), 1, 0, 0, 0, 0, quotaZone)
	return start.Format("2006-01"), start.UTC(), start.AddDate(0, 1, 0).UTC()
}

// creditWindow 由所选月份、最早发放时刻及业务时钟计算到账与作废时间。仅允许本月或未来，截止跨过月末时拒绝。
// 直发以当前时刻作为最早发放时间，预约以月初为界。忽略客户端自行计算的周期起止，精度与数据库一致。
func creditWindow(month string, after, now time.Time) (time.Time, time.Time, error) {
	begin, err := time.ParseInLocation("2006-01", month, quotaZone)
	current, _, _ := creditMonth(now)
	if err != nil || month < current || begin.Format("2006-01") != month || month == "9999-12" {
		return time.Time{}, time.Time{}, monthlyError("monthly_invalid", "quota_month")
	}
	end := begin.AddDate(0, 1, 0).UTC()
	start := begin.UTC()
	if after.After(start) {
		start = after.UTC().Truncate(time.Microsecond)
	}
	if !start.Before(end) || start.Before(now.Truncate(time.Microsecond)) {
		return time.Time{}, time.Time{}, monthlyError("monthly_invalid", "closes_at")
	}
	return start, end, nil
}

// monthlyDraft 为草稿写入生成独立的额度时间与申请规则，输入请求和服务器时钟。
// 旧请求使用月份快捷设置；自定义时间按北京时间的开始月归档，只有发放方案可使用开关。
func monthlyDraft(in MonthlyFormInput, now time.Time) (*MonthlyForm, error) {
	if in.QuotaMonth == "" {
		if in.CustomWindow || in.AllowChange || in.AllowZeroIncrease {
			return nil, monthlyError("monthly_invalid", "quota_month")
		}
		return validateMonthlyForm(in)
	}
	if !in.Studio || in.Linked || in.Timezone != "Asia/Shanghai" {
		return nil, monthlyError("monthly_invalid", "quota_month")
	}
	if in.CustomWindow {
		in.PeriodStart = in.PeriodStart.UTC().Truncate(time.Microsecond)
		in.PeriodEnd = in.PeriodEnd.UTC().Truncate(time.Microsecond)
		// 截止和到账可同一时刻，到期不含结束点。沿用报表可导出的最大跨度，避免建成无法对账的方案。
		if !in.PeriodStart.After(now) || validateBudgetCycleExportRange(in.PeriodStart, in.PeriodEnd) != nil || in.PeriodStart.In(quotaZone).Format("2006-01") != in.QuotaMonth {
			return nil, monthlyError("monthly_invalid", "period_start")
		}
	} else {
		start, end, err := creditWindow(in.QuotaMonth, in.ClosesAt, now)
		if err != nil {
			return nil, err
		}
		in.PeriodStart, in.PeriodEnd = start, end
	}
	in.Month = in.QuotaMonth
	f, err := validateMonthlyForm(in)
	if err != nil {
		return nil, err
	}
	f.QuotaMonth = in.QuotaMonth
	f.PlanScoped, f.CustomWindow = true, in.CustomWindow
	f.AllowChange, f.AllowZeroIncrease = in.AllowChange, in.AllowZeroIncrease
	return f, nil
}

// creditOptions 校验新额度方案的选项快照。默认项和每项个人额必须明确，零有效；团队计入额包含个人额。
// 团队未单列时按个人额度等额计入，既不占团队已有余额，也不会额外创造可分配余额。
func creditOptions(opts []MonthlyOption, choice string) error {
	found := false
	for _, o := range opts {
		if o.AmountUSD == nil || !budgetCycleAmount(*o.AmountUSD) {
			return monthlyError("monthly_invalid", "amount_usd")
		}
		if o.PoolUSD != nil && (!budgetCycleAmount(*o.PoolUSD) || *o.PoolUSD < *o.AmountUSD) {
			return monthlyError("monthly_invalid", "pool_usd")
		}
		found = found || o.ID == choice && choice != ""
	}
	if !found {
		return monthlyError("monthly_invalid", "default_option_id")
	}
	return nil
}

// scheduleCredits 供发放、迁移和草稿保存事务设置一次性唤醒。参数是组织及业务时钟。
// 与旧的非重复日期共用调度器，只重算最近边界，不重置已消费金额或已发布日期，拒绝覆盖仍在执行的循环规则。
func scheduleCredits(s *xorm.Session, org string, now time.Time) error {
	var p BudgetCyclePolicy
	ok, err := s.ID(org).Get(&p)
	if err != nil {
		return err
	}
	if ok && p.Enabled && (p.ManualEnd == nil || p.StopAfter != nil) {
		return monthlyError("monthly_conflict", "schedule")
	}
	if !ok {
		p = BudgetCyclePolicy{OrganizationID: org, Schedule: BudgetCycleSchedule{Day: 1, Timezone: "Asia/Shanghai"}, UserIDs: []string{}, Overrides: []BudgetCycleOverride{}, Revision: 1, EffectiveAt: now, NextRunAt: now, UpdatedAt: now}
	}
	p.Enabled = true
	p.LastAttemptAt = nil
	p.UpdatedAt = now
	if err = nextManualBoundary(s, &p, now); err != nil {
		return err
	}
	if !ok {
		if !p.Enabled {
			return nil
		}
		_, err = s.Insert(&p)
	} else {
		_, err = s.ID(org).Cols("enabled", "effective_at", "next_run_at", "manual_end", "last_attempt_at", "updated_at", "revision").Update(&p)
	}
	return err
}

// bindCreditMonth 在草稿写事务内复制选项，明确授权后才创建后台调度区间，不生成可复用周期模板。
// f 为刚保存的草稿，in 为本次输入，now 为领域时钟。任何快照、日期或权限错误回滚全部草稿操作。
func bindCreditMonth(s *xorm.Session, a *monthlyAccess, f *MonthlyForm, in MonthlyFormInput, now time.Time) error {
	if !a.Monthly || !a.covers("cycle.confirm", f) {
		return monthlyError("monthly_forbidden", "cycle.confirm")
	}
	if in.PlanID != "" {
		var plan CycleTemplate
		ok, err := s.Where("org=? AND id=? AND kind='plan'", a.OrganizationID, in.PlanID).Get(&plan)
		if err != nil {
			return err
		}
		if !ok {
			return monthlyError("monthly_not_found", "template")
		}
		if plan.Archived {
			if err = allowSavedOptions(s, a, plan, in.BundleID); err != nil {
				return err
			}
		}
		f.Options, f.DefaultOptionID = plan.Spec.Options, plan.Spec.Default
	}
	if err := creditOptions(f.Options, f.DefaultOptionID); err != nil {
		return err
	}
	if in.DraftUntil != nil && (!f.AllowChange || !in.DraftUntil.After(f.PeriodStart) || in.DraftUntil.After(f.PeriodEnd)) {
		return monthlyError("monthly_invalid", "until")
	}
	f.Linked = true
	f.ChangeUntil = in.DraftUntil
	// 模板只用来带入选项。后续可直接编辑草稿，无需保存或锁定关联。
	f.TemplateID = ""
	if _, err := s.ID(f.ID).Cols("linked", "template_id", "options", "default_option_id", "change_until").Update(f); err != nil {
		return err
	}
	if _, err := s.Exec(`INSERT INTO budget_cycle_windows(organization_id,start_at,end_at,revision,is_preset)
        VALUES(?,?,?,?,false) ON CONFLICT DO NOTHING`, a.OrganizationID, f.PeriodStart, f.PeriodEnd, f.Revision); err != nil {
		return err
	}
	return scheduleCredits(s, a.OrganizationID, now)
}
