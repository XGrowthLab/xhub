package identity

import (
	"testing"

	"github.com/sunqirui1987/xhub/internal/iam"
)

// TestCreditRosterPrivacy 使用同一份成员快照模拟本人、同事、管理者和无身份读取。
// 确认公开名册不会夹带预算、用量或兼容嵌套字段，重复裁剪不会改写数据，无持久对象需清理。
func TestCreditRosterPrivacy(t *testing.T) {
	cap := 123.0
	user := iam.Member{UserID: "member", Name: "Member", Spend: 12, MaxBudget: &cap}
	for _, tc := range []struct {
		viewer          string
		manage, canRead bool
	}{{"member", false, true}, {"peer", false, false}, {"", false, false}, {"manager", true, true}} {
		row := rosterMember(&user, tc.viewer, tc.manage)
		if row["user_name"] != "Member" {
			t.Fatal("名册基础信息被意外删除")
		}
		for _, field := range []string{"max_budget", "spend", "rpm_limit", "tpm_limit", "litellm_budget_table"} {
			if _, ok := row[field]; ok != tc.canRead {
				t.Errorf("成员名册身份 %q 对 %s 可见性应为 %t", tc.viewer, field, tc.canRead)
			}
		}
	}
	if user.Spend != 12 || *user.MaxBudget != 123 {
		t.Fatal("裁剪修改了原始成员快照")
	}
}

// TestCreditAccountMode 验证用户详情和目录共用的团队授权标识。构造空、混合及未知成员关系，只有明确标记才切换月度入口，内存数据无需清理。
func TestCreditAccountMode(t *testing.T) {
	for _, tc := range []struct {
		teams []map[string]any
		want  bool
	}{
		{nil, false},
		{[]map[string]any{{"cycle_mode": "derived"}}, false},
		{[]map[string]any{{"cycle_mode": "monthly"}, {"cycle_mode": "unknown"}}, true},
		{[]map[string]any{{"team_id": "sample"}}, false},
	} {
		public := userPublic(&iam.User{ID: "employee"}, tc.teams)
		flag, known := public["monthly_credits"].(bool)
		if known != (tc.teams != nil) || flag != tc.want {
			t.Fatalf("用户编辑的月度标志与可见归属不一致：%v", tc.teams)
		}
	}
}
