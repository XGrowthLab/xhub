package identity

import (
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/cmd/regression/testsupport"
	"github.com/sunqirui1987/xhub/internal/auth"
	"github.com/sunqirui1987/xhub/internal/authz"
	"github.com/sunqirui1987/xhub/internal/iam"
)

// TestMonthlyDeleteLifecycle 用隔离数据库与管理员会话验证删除协议。混用作废参数或旧版本不得写库，
// 确认后只返回目标编号，重复请求返回未找到；测试退出时先关闭连接，再由测试夹具回收独立模式。
func TestMonthlyDeleteLifecycle(t *testing.T) {
	ctx := t.Context()
	db, err := iam.Open(ctx, testsupport.Postgres(t, "monthly_delete"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	user, err := db.CreateUser(ctx, iam.Actor{}, iam.UserInput{Email: "draft-owner@example.invalid", Name: "Administrator", Password: "Draft-owner-123!", Role: iam.RoleAdmin})
	if err != nil {
		t.Fatal(err)
	}
	actor := iam.Actor{ID: user.ID, Kind: "session"}
	org, err := db.CreateOrg(ctx, actor, "Draft review", nil)
	if err != nil {
		t.Fatal(err)
	}
	start := time.Now().UTC().Truncate(time.Second).Add(48 * time.Hour)
	form, err := db.CreateMonthlyForm(ctx, actor, org.ID, iam.MonthlyFormInput{Title: "Choices", Studio: true, Timezone: "Asia/Shanghai", Month: start.Add(8 * time.Hour).Format("2006-01"), OpensAt: start.Add(-24 * time.Hour), ClosesAt: start, PeriodStart: start, PeriodEnd: start.Add(24 * time.Hour), Options: []iam.MonthlyOption{{ID: "a", Label: "First"}, {ID: "b", Label: "Second"}}})
	if err != nil {
		t.Fatal(err)
	}
	gate := monthlyTestGate{&auth.Principal{Kind: authz.KindSession, UserID: user.ID}, db}
	for _, tc := range []struct {
		revision int64
		reason   string
		status   int
	}{
		{form.Revision, "cancel", 400}, {form.Revision + 1, "", 409}, {form.Revision, "", 200}, {form.Revision, "", 404},
	} {
		data, err := json.Marshal(map[string]any{"action": "delete_draft", "revision": tc.revision, "reason": tc.reason})
		if err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest("POST", "/monthly-forms/"+form.ID+"/lifecycle", strings.NewReader(string(data)))
		r.SetPathValue("form_id", form.ID)
		w := httptest.NewRecorder()
		MonthlyLifecycle(gate, w, r)
		if w.Code != tc.status {
			t.Fatalf("删除草稿修订 %d 期望 %d 实际 %d %s", tc.revision, tc.status, w.Code, w.Body.String())
		}
		if tc.status == 200 {
			var receipt map[string]string
			if err := json.Unmarshal(w.Body.Bytes(), &receipt); err != nil || len(receipt) != 1 || receipt["deleted_id"] != form.ID {
				t.Fatalf("删除回执与目标草稿不匹配 %s", w.Body.String())
			}
		}
	}
}
