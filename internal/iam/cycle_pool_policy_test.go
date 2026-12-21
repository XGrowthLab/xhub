package iam

import (
	"errors"
	"testing"
	"time"
)

// TestCycleStudioPoolSeries 使用内存事件还原同一周期的发放、增额与改选，验证排序、同刻去重和账实不符时不绘造趋势。无数据库数据需清理。
func TestCycleStudioPoolSeries(t *testing.T) {
	start := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	cap := 1800.0
	p := CyclePool{Start: start, End: start.AddDate(0, 1, 0), Assigned: 1500, Limit: &cap}
	events := []poolEvent{{start.Add(time.Hour), 300, 1000}, {start, 1500, 400}, {start, 0, 100}}
	got := rebuildPoolSeries(p, events)
	if len(got) != 2 || !got[0].Observed.Equal(start) || got[0].Assigned != 500 || *got[0].Ceiling != 1500 || *got[1].Ceiling != 1800 || got[1].Mode != "reconstructed" {
		t.Fatalf("同刻事件、排序或独立上限错误：%+v", got)
	}
	for name, events := range map[string][]poolEvent{
		"越界": {{p.End, 1800, 1500}}, "负值": {{start, -2, 0}, {start.Add(time.Second), 1802, 1500}},
		"上限不符": {{start, 1801, 1500}}, "下发不符": {{start, 1800, 1501}}, "缺历史": nil} {
		if rebuildPoolSeries(p, events) != nil {
			t.Errorf("%s不应还原曲线", name)
		}
	}
	p.Limit = nil
	if rebuildPoolSeries(p, events) != nil {
		t.Fatal("无固定上限不应还原金额")
	}
}

// TestCycleStudioTeamProjection 验证组织预算不足时固定池暂停，保留同级剩余额度，不能把旧团队或无上限误作托管额度。仅操作内存预算树。
func TestCycleStudioTeamProjection(t *testing.T) {
	total, limit := 1000., 600.
	org := &quotaNode{Limit: &total, Spend: 100, Children: []*quotaNode{{Kind: "team", ID: "one", Limit: &limit, Spend: 400}, {Kind: "team", ID: "two", Limit: &limit, Spend: 100}}}
	if fitsFixedPools(org, map[string]float64{"one": 400}) != nil {
		t.Fatal("应恰好覆盖同级剩余")
	}
	if !errors.Is(fitsFixedPools(org, map[string]float64{"one": 400.01}), ErrQuotaAllocation) {
		t.Fatal("超出组织预算应拦截")
	}
	if !errors.Is(fitsFixedPools(nil, nil), ErrNotFound) {
		t.Fatal("缺失上级不可放行")
	}
	org.Limit = nil
	if fitsFixedPools(org, map[string]float64{"one": 4000}) != nil {
		t.Fatal("共享组织不应误拦截")
	}
	if isMonthlyTeam("") || isMonthlyTeam("cumulative") || !isMonthlyTeam("plan") || !isMonthlyTeam("fixed") {
		t.Fatal("上限来源判断错误")
	}
	cache := map[string]MonthlyForm{"f": {Options: []MonthlyOption{{ID: "A", PoolUSD: &limit}, {ID: "B"}}}}
	for key, want := range map[string]float64{"A": 600, "B": 0, "unknown": 0} {
		if value, err := poolContribution(nil, "f", key, cache); err != nil || value != want {
			t.Fatalf("选项%s应计入%v，实际%v，%v", key, want, value, err)
		}
	}
}

// TestBudgetCyclePoolFallback 在独立库写入无方案计入额的个人周期，验证额度池只选本团队仍有效的窗口。
// 覆盖已停用、同组织其他团队、起止时刻和组织不匹配。关闭会话后由 testDB 统一清理 schema。
func TestBudgetCyclePoolFallback(t *testing.T) {
	db := testDB(t)
	ctx := t.Context()
	by := Actor{Kind: "master"}
	org, err := db.CreateOrg(ctx, by, "Pool tests", nil)
	if err != nil {
		t.Fatal(err)
	}
	team, err := db.CreateTeam(ctx, by, TeamInput{OrganizationID: org.ID, Name: "Research"})
	if err != nil {
		t.Fatal(err)
	}
	s := db.Engine.NewSession()
	defer s.Close()
	begin := time.Date(2027, 2, 1, 0, 0, 0, 0, time.UTC)
	end := begin.Add(time.Hour)
	for _, tc := range []struct {
		team, status string
		until        time.Time
	}{
		{"other", "active", begin.Add(time.Minute)},
		{team.ID, "stopped", begin.Add(2 * time.Minute)},
		{team.ID, "closed", begin.Add(3 * time.Minute)},
		{team.ID, "active", end},
	} {
		id := newID()
		row := BudgetCyclePeriod{ID: id, OrganizationID: org.ID, UserID: id, TeamID: tc.team, Status: tc.status, StartAt: begin, EndAt: tc.until}
		if _, err := s.Insert(&row); err != nil {
			t.Fatal(err)
		}
	}
	for _, when := range []time.Time{begin.Add(-time.Second), begin, end} {
		p, err := readCyclePool(s, org.ID, team.ID, when)
		want := when.Equal(begin)
		if err != nil || p.Active != want || (want && (!p.Start.Equal(begin) || !p.End.Equal(end))) {
			t.Fatalf("时刻 %s 的团队周期错误，生效=%v 起止=%s/%s 错误=%v", when, p.Active, p.Start, p.End, err)
		}
	}
	if _, err := readCyclePool(s, "other", team.ID, begin); err == nil {
		t.Fatal("跨组织读取不应返回团队周期")
	}
}
