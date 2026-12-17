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

// upcomingWindows 给工作区与编辑事务按时间返回可关联期次。单期旧配置只读时在内存中兼容，避免启动时改写已有组织。
func upcomingWindows(s *xorm.Session, org string, p BudgetCyclePolicy, now time.Time) ([]CycleWindow, error) {
	var list []CycleWindow
	if !p.Enabled || p.StopAfter != nil {
		return list, nil
	}
	if p.ManualEnd != nil {
		if err := s.Where("organization_id=? AND start_at>?", org, now).Asc("start_at").Find(&list); err != nil {
			return nil, err
		}
	}
	if len(list) == 0 && p.NextRunAt.After(now) && (p.ManualEnd == nil || p.NextRunAt.Equal(p.EffectiveAt)) {
		end, err := plannedCycleEnd(p)
		if err != nil {
			return nil, err
		}
		list = append(list, CycleWindow{org, p.NextRunAt, end, p.Revision})
	}
	return list, nil
}

// validateWindowEdit 区分新增和指定原期次编辑，返回要替换的起点。旧客户端仅可编辑唯一一期，避免误覆盖；不允许交叉的组织关账边界。
func validateWindowEdit(windows []CycleWindow, in BudgetCycleInput) (time.Time, error) {
	var target time.Time
	if in.ReplaceStart != nil {
		target = in.ReplaceStart.UTC().Truncate(time.Microsecond)
	} else if !in.AddWindow && len(windows) > 0 {
		if len(windows) > 1 {
			return target, monthlyError("budget_cycle_conflict", "revision")
		}
		target = windows[0].Start
	}
	found := in.ReplaceStart == nil
	for _, w := range windows {
		if w.Start.Equal(target) {
			found = true
			continue
		}
		if in.ManualStart.Before(w.End) && in.ManualEnd.After(w.Start) {
			return target, monthlyError("budget_cycle_conflict", "period_start")
		}
	}
	if !found {
		return target, monthlyError("budget_cycle_conflict", "revision")
	}
	return target, nil
}

// persistManualWindow 在管理员写锁下只替换目标行；首次新增时保留旧单期。策略保存最近的执行或关账时刻，成员和金额始终由发布快照决定。
func persistManualWindow(s *xorm.Session, org string, old BudgetCyclePolicy, in BudgetCycleInput, next *BudgetCyclePolicy, now time.Time) error {
	list, err := upcomingWindows(s, org, old, now)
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
	revision := next.Revision
	// 重复保存相同日期时保留已确认的期次版本。迁移旧自动策略由保存事务单独接管版本。
	if old.ManualEnd != nil {
		for _, w := range list {
			if target.Equal(w.Start) && w.Start.Equal(*in.ManualStart) && w.End.Equal(*in.ManualEnd) {
				revision = w.Revision
			}
		}
	}
	if !target.IsZero() {
		if _, err = s.Exec("DELETE FROM budget_cycle_windows WHERE organization_id=? AND start_at=?", org, target); err != nil {
			return err
		}
	}
	for _, w := range list {
		if w.Start.Equal(target) {
			continue
		}
		if _, err = s.Exec("INSERT INTO budget_cycle_windows(organization_id,start_at,end_at,revision) VALUES(?,?,?,?) ON CONFLICT DO NOTHING", org, w.Start, w.End, w.Revision); err != nil {
			return err
		}
	}
	if _, err = s.Insert(&CycleWindow{org, *in.ManualStart, *in.ManualEnd, revision}); err != nil {
		return err
	}
	// 活跃手工期须先关账，空档禁止沿用上期额度；无活动期则按最早起点唤醒。
	if old.Enabled && old.ManualEnd != nil && !old.EffectiveAt.After(now) && old.ManualEnd.After(now) {
		next.EffectiveAt, next.NextRunAt, next.ManualEnd = old.EffectiveAt, *old.ManualEnd, old.ManualEnd
		return nil
	}
	_, err = selectNextWindow(s, next, now)
	return err
}

// selectNextWindow 供保存和关账时选取尚未结束的最早一期。停机跨期只进入当前或未来窗口，不补造历史账单。
func selectNextWindow(s *xorm.Session, p *BudgetCyclePolicy, now time.Time) (bool, error) {
	var w CycleWindow
	ok, err := s.Where("organization_id=? AND end_at>?", p.OrganizationID, now).Asc("start_at").Get(&w)
	if err == nil && ok {
		p.NextRunAt, p.EffectiveAt, p.ManualEnd = w.Start, w.Start, &w.End
	}
	return ok, err
}

// projectWindow 对指定期次投影策略副本，绑定、预检和到期都用同一版本；未命中则返回禁用副本，不能静默回退到最近一期。
func projectWindow(p BudgetCyclePolicy, list []CycleWindow, start time.Time) BudgetCyclePolicy {
	for _, w := range list {
		if w.Start.Equal(start) {
			p.Revision, p.NextRunAt, p.EffectiveAt = w.Revision, w.Start, w.Start
			if p.ManualEnd != nil {
				p.ManualEnd = &w.End
			}
			return p
		}
	}
	p.Enabled = false
	return p
}

// policyForStart 供表单写事务获取指定期次，拒绝伪造、跨组织和已开始的关联。
func policyForStart(s *xorm.Session, org string, start, now time.Time) (BudgetCyclePolicy, error) {
	var p BudgetCyclePolicy
	if _, err := s.ID(org).Get(&p); err != nil {
		return p, err
	}
	list, err := upcomingWindows(s, org, p, now)
	if err != nil {
		return p, err
	}
	p = projectWindow(p, list, start)
	if !p.Enabled {
		return p, monthlyError("monthly_cycle_mismatch", "period_start")
	}
	return p, nil
}
