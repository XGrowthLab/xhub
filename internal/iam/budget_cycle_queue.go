package iam

import (
	"time"
	"xorm.io/xorm"
)

// CycleWindow 是一个手动期次。相邻边界可共用，发放依据冻结的期次版本，不跟随组织其他排期的编辑。
type CycleWindow struct {
	Org      string    `xorm:"'organization_id'" json:"-"`
	Start    time.Time `xorm:"'start_at'" json:"start"`
	End      time.Time `xorm:"'end_at'" json:"end"`
	Revision int64     `json:"-"`
}

// TableName 指定期次表，供查询及写入操作使用。
func (CycleWindow) TableName() string { return "budget_cycle_windows" }

// upcomingWindows 返回未来可套用的日期。已复制的方案使用独立的执行区间，不因模板删改丢失时间。
func upcomingWindows(s *xorm.Session, org string, p BudgetCyclePolicy, now time.Time) ([]CycleWindow, error) {
	return readCycleWindows(s, org, p, now, true, false)
}

// readCycleWindows 按组织和业务时钟读取区间。presets 仅返回可选模板，includePast 用于管理页重编历史日期。
// 内部执行路径还读取模板删除前已生成的日期快照。旧单期没有区间行时兼容策略日期，不会复活隐藏的模板。
func readCycleWindows(s *xorm.Session, org string, p BudgetCyclePolicy, now time.Time, presets, includePast bool) ([]CycleWindow, error) {
	var list []CycleWindow
	if (!p.Enabled || p.StopAfter != nil) && !includePast {
		return list, nil
	}
	if p.ManualEnd != nil {
		q := s.Where("organization_id=?", org)
		if !includePast {
			q = q.And("start_at>?", now)
		}
		if presets {
			q = q.And("is_preset")
		}
		if err := q.Asc("start_at", "end_at").Find(&list); err != nil {
			return nil, err
		}
		if len(list) > 0 || !p.NextRunAt.Equal(p.EffectiveAt) {
			return list, nil
		}
		stored, err := s.Where("organization_id=? AND start_at=? AND end_at=?", org, p.EffectiveAt, *p.ManualEnd).Exist(new(CycleWindow))
		if err != nil || stored {
			return list, err
		}
	}
	if p.Enabled && p.StopAfter == nil && p.NextRunAt.After(now) {
		end, err := plannedCycleEnd(p)
		if err != nil {
			return nil, err
		}
		list = append(list, CycleWindow{org, p.NextRunAt, end, p.Revision})
	}
	return list, nil
}

// removeDatePreset 供管理页在工作区写事务内删除日期模板。仅管理员能用完整起止和最新版本删除，失败不会部分更新。
// 原方案照常使用独立执行区间。没有关联数据时只调整下次唤醒，不预先发放或结算。
func removeDatePreset(s *xorm.Session, a *monthlyAccess, in StudioCommand, now time.Time) error {
	if !a.Admin {
		return monthlyError("monthly_forbidden", "budget_cycle")
	}
	if in.Start == nil || in.End == nil || !in.End.After(*in.Start) {
		return monthlyError("monthly_invalid", "period_start")
	}
	var p BudgetCyclePolicy
	if ok, err := s.ID(in.Org).Get(&p); err != nil {
		return err
	} else if !ok || p.ManualEnd == nil || p.Revision != in.Version {
		return monthlyError("budget_cycle_conflict", "revision")
	}
	if err := saveOriginalWindow(s, p); err != nil {
		return err
	}
	r, err := s.Exec("UPDATE budget_cycle_windows SET is_preset=false WHERE organization_id=? AND start_at=? AND end_at=? AND is_preset", in.Org, *in.Start, *in.End)
	if err != nil {
		return err
	}
	if n, err := r.RowsAffected(); err != nil {
		return err
	} else if n != 1 {
		return monthlyError("budget_cycle_conflict", "revision")
	}
	if p.Enabled {
		if err := nextManualBoundary(s, &p, now); err != nil {
			return err
		}
	}
	p.Revision = in.Version + 1
	p.UpdatedAt = now.UTC()
	_, err = s.ID(in.Org).Cols("revision", "enabled", "effective_at", "manual_end", "next_run_at", "updated_at").Update(&p)
	return err
}

// saveOriginalWindow 在切换或编辑旧单期配置前保留原始区间。传入写事务和已读取的策略，冲突时保留现有可见性及发放版本。
func saveOriginalWindow(s *xorm.Session, p BudgetCyclePolicy) error {
	if p.ManualEnd == nil || !p.Enabled || !p.NextRunAt.Equal(p.EffectiveAt) {
		return nil
	}
	_, err := s.Exec("INSERT INTO budget_cycle_windows(organization_id,start_at,end_at,revision) VALUES(?,?,?,?) ON CONFLICT DO NOTHING", p.OrganizationID, p.EffectiveAt, *p.ManualEnd, p.Revision)
	return err
}

// validateWindowEdit 供预览和保存校验编辑目标。允许新建任意交叠窗口；旧客户端只传起点时必须唯一命中，避免改错同日起始的另一期。
func validateWindowEdit(windows []CycleWindow, in BudgetCycleInput) (time.Time, error) {
	if in.ReplaceStart == nil {
		if in.AddWindow || len(windows) == 0 {
			return time.Time{}, nil
		}
		if len(windows) == 1 {
			return windows[0].Start, nil
		}
	} else {
		target := in.ReplaceStart.UTC().Truncate(time.Microsecond)
		hits := 0
		for _, w := range windows {
			if w.Start.Equal(target) && (in.ReplaceEnd == nil || w.End.Equal(*in.ReplaceEnd)) {
				hits++
			}
		}
		if hits == 1 {
			return target, nil
		}
	}
	return time.Time{}, monthlyError("budget_cycle_conflict", "revision")
}

// persistManualWindow 仅变更指定模板的可见性，并保存新日期。旧日期供已保存的草稿与方案执行，事务失败时全部回滚。
func persistManualWindow(s *xorm.Session, org string, old BudgetCyclePolicy, in BudgetCycleInput, next *BudgetCyclePolicy, now time.Time) error {
	list, err := readCycleWindows(s, org, old, now, true, in.ReplaceStart != nil)
	if err != nil {
		return err
	}
	target, err := validateWindowEdit(list, in)
	if err != nil {
		return err
	}
	if old.ManualEnd == nil && in.AddWindow && old.Enabled {
		return monthlyError("monthly_cycle_mismatch", "schedule")
	}
	if err = saveOriginalWindow(s, old); err != nil {
		return err
	}
	for _, w := range list {
		if w.Start.Equal(target) && (in.ReplaceEnd == nil || w.End.Equal(*in.ReplaceEnd)) {
			if _, err = s.Exec("UPDATE budget_cycle_windows SET is_preset=false WHERE organization_id=? AND start_at=? AND end_at=?", org, w.Start, w.End); err != nil {
				return err
			}
		}
	}
	// 再次创建相同日期只恢复模板，不得篡改已有执行凭据的版本。
	if _, err = s.Exec("INSERT INTO budget_cycle_windows(organization_id,start_at,end_at,revision) VALUES(?,?,?,?) ON CONFLICT(organization_id,start_at,end_at) DO UPDATE SET is_preset=true", org, *in.ManualStart, *in.ManualEnd, next.Revision); err != nil {
		return err
	}
	return nextManualBoundary(s, next, now)
}

// nextManualBoundary 在保存及调度完成后取最近一次开始或结束时间。即使短期完全嵌在长周期内也要唤醒两次。
// 输入是持锁事务、组织策略指针和本轮时刻。只修改内存策略，所有排期结束才停用，SQL 失败由调用方回滚。
func nextManualBoundary(s *xorm.Session, p *BudgetCyclePolicy, now time.Time) error {
	var w CycleWindow
	ok, err := s.SQL(`SELECT start_at,end_at FROM (
 SELECT w.start_at,w.end_at FROM budget_cycle_windows w WHERE w.organization_id=? AND w.end_at>?
 AND (w.is_preset OR EXISTS (SELECT 1 FROM monthly_forms f WHERE f.organization_id=w.organization_id AND f.linked AND NOT f.voided
 AND f.period_start=w.start_at AND f.period_end=w.end_at AND f.status IN ('draft','published')))
 UNION ALL SELECT start_at,end_at FROM budget_cycle_periods WHERE organization_id=? AND status IN ('active','blocked') AND end_at>?
 UNION ALL SELECT starts,ends FROM monthly_credit_issues WHERE org=? AND state='scheduled' AND ends>?
 ) live ORDER BY CASE WHEN start_at>? THEN start_at ELSE end_at END,start_at,end_at LIMIT 1`, p.OrganizationID, now, p.OrganizationID, now, p.OrganizationID, now, now).Get(&w)
	if err != nil {
		return err
	}
	if !ok {
		p.Enabled = false
		p.Revision++
		p.NextRunAt = now
		return nil
	}
	p.EffectiveAt, p.ManualEnd, p.NextRunAt = w.Start, &w.End, w.Start
	if !w.Start.After(now) {
		p.NextRunAt = w.End
	}
	return nil
}

// projectWindow 对指定期次投影策略副本，绑定、预检和到期都用同一版本；可选截止时间用于区分相同起点，未命中或匹配多项均返回禁用副本，不能静默回退到最近一期。
func projectWindow(p BudgetCyclePolicy, list []CycleWindow, start time.Time, ends ...time.Time) BudgetCyclePolicy {
	found := false
	for _, w := range list {
		if w.Start.Equal(start) && (len(ends) == 0 || w.End.Equal(ends[0])) {
			if found {
				p.Enabled = false
				return p
			}
			found = true
			p.Revision, p.NextRunAt, p.EffectiveAt = w.Revision, w.Start, w.Start
			if p.ManualEnd != nil {
				p.ManualEnd = &w.End
			}
		}
	}
	p.Enabled = p.Enabled && found
	return p
}

// policyForStart 供表单写事务获取指定期次，调用方可同时指定起止，拒绝伪造、歧义、跨组织和已开始的关联。
func policyForStart(s *xorm.Session, org string, start, now time.Time, ends ...time.Time) (BudgetCyclePolicy, error) {
	var p BudgetCyclePolicy
	if _, err := s.ID(org).Get(&p); err != nil {
		return p, err
	}
	list, err := readCycleWindows(s, org, p, now, false, false)
	if err != nil {
		return p, err
	}
	p = projectWindow(p, list, start, ends...)
	if !p.Enabled {
		return p, monthlyError("monthly_cycle_mismatch", "period_start")
	}
	return p, nil
}
