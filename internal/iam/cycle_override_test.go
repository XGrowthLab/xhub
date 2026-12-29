package iam

import (
	"testing"
	"time"
)

// TestStudioPlatformOverride 以同一时间检查平台特批的三种正常申请和各类不合法快照。
// 验证边界时刻、组织隔离、身份降级与终态，不访问数据库，无需清理。
func TestStudioPlatformOverride(t *testing.T) {
	now := time.Now()
	a := monthlyAccess{Admin: true, System: true, Monthly: true, OrganizationID: "A"}
	ticket := CycleTicket{Org: "A", State: "pending", EndAt: now.Add(time.Minute), Payload: TicketBody{Monthly: true, Steps: []StudioStep{{Name: "Review"}}}}
	for _, kind := range []string{"increase", "department", "change", "batch", "archive", "other"} {
		ticket.Kind = kind
		want := kind == "increase" || kind == "department" || kind == "change"
		if canOverrideTicket(&a, &ticket, now) != want {
			t.Fatalf("申请类型 %s 特批资格错误", kind)
		}
	}
	ticket.Kind = "increase"
	for _, other := range []monthlyAccess{{Admin: true, Monthly: true, OrganizationID: "A"}, {System: true, Monthly: true, OrganizationID: "B"}, {System: true, OrganizationID: "A"}} {
		if canOverrideTicket(&other, &ticket, now) {
			t.Fatal("非本组织月度平台权限仍能特批")
		}
	}
	if canOverrideTicket(&a, &ticket, ticket.EndAt) {
		t.Fatal("到期仍可特批")
	}
	for _, state := range []string{"rejected", "applied", "failed", "withdrawn", "transferred"} {
		ticket.State = state
		if canOverrideTicket(&a, &ticket, now) {
			t.Fatalf("状态 %s 错误开放特批", state)
		}
	}
	ticket.State = "pending"
	ticket.Payload.Index = 1
	if canOverrideTicket(&a, &ticket, now) {
		t.Fatal("不存在当前节点仍能特批")
	}
	ticket.Payload.Index = 0
	ticket.Payload.Monthly = false
	if canOverrideTicket(&a, &ticket, now) {
		t.Fatal("旧流程错误开放特批")
	}
}

// TestStudioPlatformSelfReview 在私有身份库校验本人被指定为审批人时的三类申请，团队只可自审提额。
// 通过角色变更验证实时资格与撤任，测试结束后由夹具清理组织及成员。
func TestStudioPlatformSelfReview(t *testing.T) {
	f := newMonthlyFixture(t)
	s := f.db.session(t.Context())
	defer s.Close()
	if _, err := s.Exec("UPDATE team_members SET role=? WHERE team_id=? AND user_id=?", TeamAdmin, f.team.ID, f.alice.ID); err != nil {
		t.Fatal(err)
	}
	for _, row := range []struct {
		person, kind    string
		isMonthly, want bool
	}{
		{f.admin.ID, "increase", true, true}, {f.admin.ID, "department", true, true}, {f.admin.ID, "change", true, true},
		{f.admin.ID, "batch", true, false}, {f.admin.ID, "increase", false, false}, {f.alice.ID, "change", true, false}, {f.alice.ID, "increase", true, true}, {f.finance.ID, "increase", true, false},
	} {
		got, err := creditSelfReview(s, &CycleTicket{Team: f.team.ID, Org: f.org.ID, Requester: row.person, Kind: row.kind, Payload: TicketBody{Monthly: row.isMonthly}})
		if err != nil || got != row.want {
			t.Fatalf("自审判断 %v 应为 %v，实际 %v %v", row.kind, row.want, got, err)
		}
	}
	if _, err := s.Exec("UPDATE organizations SET monthly_credits=true WHERE id=?", f.org.ID); err != nil {
		t.Fatal(err)
	}
	a, err := monthlyAccessFor(s, Actor{ID: f.alice.ID, Kind: "session"}, f.org.ID)
	if err != nil || !a.allows("quota.request", f.team.ID) || a.allows("quota.request", f.second.ID) || a.allows("pool.allocate", f.team.ID) || a.System {
		t.Fatalf("团队自审错误扩大授权 %v %v", a, err)
	}
	if _, err := s.Exec("UPDATE team_members SET role=? WHERE team_id=? AND user_id=?", TeamMember, f.team.ID, f.alice.ID); err != nil {
		t.Fatal(err)
	}
	a, err = monthlyAccessFor(s, Actor{ID: f.alice.ID, Kind: "session"}, f.org.ID)
	if err != nil || a.allows("quota.request", f.team.ID) {
		t.Fatalf("撤任后保留隐式申请资格 %v %v", a, err)
	}
}
