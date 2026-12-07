package authz

import (
	"context"
	"testing"

	"github.com/sunqirui1987/xhub/internal/iam"
)

// TestMonthlyAccessBoundary 使用真实隔离数据库验证新填报入口的组织边界；平台/本组织会话可进入，外组织和Key拒绝。
// 同时验证填报角色不会获得旧预算或平台权限；newFixture 注册的清理函数关闭连接并删除私有 schema。
func TestMonthlyAccessBoundary(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	for _, tc := range []struct {
		name  string
		actor Actor
		allow bool
	}{
		{"platform", Actor{Kind: KindSession, UserID: f.admin.ID, Role: iam.RoleAdmin}, true},
		{"member", Actor{Kind: KindSession, UserID: f.plain.ID, Role: iam.RoleUser}, true},
		{"other-org", Actor{Kind: KindSession, UserID: f.carol.ID, Role: iam.RoleUser}, false},
		{"key", Actor{Kind: KindKey, UserID: f.plain.ID, KeyID: f.plainKey.ID}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			guard, err := f.auth.Guard(ctx, tc.actor)
			if err != nil {
				t.Fatal(err)
			}
			err = f.auth.Authorize(ctx, guard, ActionMonthlyAccess, Object{Type: ObjectOrg, ID: f.orgA.ID})
			if (err == nil) != tc.allow {
				t.Fatalf("月度入口组织边界 allow=%v error=%v", tc.allow, err)
			}
		})
	}
	role, err := f.db.SaveMonthlyRole(ctx, f.sys(), f.orgA.ID, "", iam.MonthlyRoleInput{Name: "Finance", Grants: []iam.MonthlyGrant{{Action: "entry.export", TeamIDs: []string{f.teamA1}}}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.db.AssignMonthlyRole(ctx, f.sys(), f.orgA.ID, role.ID, []string{f.plain.ID}, role.Revision); err != nil {
		t.Fatal(err)
	}
	guard, err := f.auth.Guard(ctx, Actor{Kind: KindSession, UserID: f.plain.ID, Role: iam.RoleUser})
	if err != nil {
		t.Fatal(err)
	}
	if err := f.auth.Authorize(ctx, guard, ActionTeamBudget, Object{Type: ObjectTeam, ID: f.teamA1}); err == nil {
		t.Fatal("填报导出角色不能提升旧预算管理权限")
	}
}
