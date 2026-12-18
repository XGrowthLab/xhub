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
		if err := s.Where("organization_id=? AND start_at>?", org, now).Asc("start_at", "end_at").Find(&list); err != nil {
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
	// 兼容只有策略行的旧部署。首次新增时落下原期次，包含仍在执行的长周期，不能被短周期覆盖。
	if old.ManualEnd != nil && old.Enabled && old.ManualEnd.After(now) && old.NextRunAt.Equal(old.EffectiveAt) {
		list = append(list, CycleWindow{org, old.EffectiveAt, *old.ManualEnd, old.Revision})
	}
	for _, w := range list {
		if w.Start.Equal(target) && (in.ReplaceEnd == nil || w.End.Equal(*in.ReplaceEnd)) && (!w.Start.Equal(*in.ManualStart) || !w.End.Equal(*in.ManualEnd)) {
			if _, err = s.Exec("DELETE FROM budget_cycle_windows WHERE organization_id=? AND start_at=? AND end_at=?", org, w.Start, w.End); err != nil {
				return err
			}
			continue
		}
		if old.ManualEnd == nil {
			continue
		}
		if _, err = s.Exec("INSERT INTO budget_cycle_windows(organization_id,start_at,end_at,revision) VALUES(?,?,?,?) ON CONFLICT DO NOTHING", org, w.Start, w.End, w.Revision); err != nil {
			return err
		}
	}
	// 相同区间天然复用，同一张表重试不增加发放次数。每张新表仍有独立回执。
	if _, err = s.Exec("INSERT INTO budget_cycle_windows(organization_id,start_at,end_at,revision) VALUES(?,?,?,?) ON CONFLICT DO NOTHING", org, *in.ManualStart, *in.ManualEnd, next.Revision); err != nil {
		return err
	}
	return nextManualBoundary(s, next, now)
}

// nextManualBoundary 在保存及调度完成后取最近一次开始或结束时间。即使短期完全嵌在长周期内也要唤醒两次。
// 输入是持锁事务、组织策略指针和本轮时刻。只修改内存策略，所有排期结束才停用，SQL 失败由调用方回滚。
func nextManualBoundary(s *xorm.Session, p *BudgetCyclePolicy, now time.Time) error {
	var w CycleWindow
	ok, err := s.SQL(`SELECT start_at,end_at FROM (
 SELECT start_at,end_at FROM budget_cycle_windows WHERE organization_id=? AND end_at>?
 UNION ALL SELECT start_at,end_at FROM budget_cycle_periods WHERE organization_id=? AND status IN ('active','blocked') AND end_at>?
 ) live ORDER BY CASE WHEN start_at>? THEN start_at ELSE end_at END,start_at,end_at LIMIT 1`, p.OrganizationID, now, p.OrganizationID, now, now).Get(&w)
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
	list, err := upcomingWindows(s, org, p, now)
	if err != nil {
		return p, err
	}
	p = projectWindow(p, list, start, ends...)
	if !p.Enabled {
		return p, monthlyError("monthly_cycle_mismatch", "period_start")
	}
	return p, nil
}
