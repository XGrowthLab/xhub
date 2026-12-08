package identity

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/sunqirui1987/xhub/internal/auth"
	"github.com/sunqirui1987/xhub/internal/authz"
	"github.com/sunqirui1987/xhub/internal/iam"
)

// TestQuotaApprovalHTTPBoundary 验证所有审批接口拒绝匿名/Key和畸形正文，错误能定位未知字段；无数据库或清理副作用。
func TestQuotaApprovalHTTPBoundary(t *testing.T) {
	handlers := []struct {
		name, method string
		handle       func(Gate, http.ResponseWriter, *http.Request)
	}{
		{"context", "GET", QuotaApprovalContext}, {"policy", "PUT", QuotaApprovalPolicy},
		{"delegations-list", "GET", QuotaApprovalDelegations}, {"delegations-create", "POST", QuotaApprovalDelegations}, {"delegations-update", "PUT", QuotaApprovalDelegations},
		{"requests-list", "GET", QuotaApprovalRequests}, {"requests-create", "POST", QuotaApprovalRequests}, {"detail", "GET", QuotaApprovalDetail},
		{"decision", "POST", QuotaApprovalDecision}, {"withdraw", "POST", QuotaApprovalWithdraw}, {"retry", "POST", QuotaApprovalRetry}, {"reassign", "POST", QuotaApprovalReassign},
	}
	for _, h := range handlers {
		t.Run(h.name, func(t *testing.T) {
			for _, p := range []*auth.Principal{nil, {Kind: authz.KindKey, UserID: "employee"}} {
				w := httptest.NewRecorder()
				h.handle(monthlyTestGate{p, &iam.DB{}}, w, httptest.NewRequest(h.method, "/", nil))
				want := 403
				if p == nil {
					want = 401
				}
				if w.Code != want || w.Header().Get("Cache-Control") != "private, no-store" {
					t.Fatalf("审批会话边界错误: %d %s", w.Code, w.Body.String())
				}
			}
			g := monthlyTestGate{&auth.Principal{Kind: authz.KindSession, UserID: "employee"}, &iam.DB{}}
			if h.method == "GET" {
				for _, query := range []string{"", "?organization_id=", "?organization_id=a&organization_id=b"} {
					w := httptest.NewRecorder()
					h.handle(g, w, httptest.NewRequest("GET", "/"+query, nil))
					if w.Code != 400 || !strings.Contains(w.Body.String(), `"param":"organization_id"`) {
						t.Fatalf("缺失或歧义组织未拒绝: %s", w.Body.String())
					}
				}
				return
			}
			for _, body := range []string{`null`, `[]`, `{} {}`, `{"unknown_option":true}`, `{"revision":"wrong"}`, `{}`, `{"reason":"` + strings.Repeat("x", 256<<10) + `"}`} {
				w := httptest.NewRecorder()
				h.handle(g, w, httptest.NewRequest(h.method, "/", strings.NewReader(body)))
				if w.Code != 400 || !strings.Contains(w.Body.String(), "monthly_invalid") {
					t.Fatalf("非法审批正文触达业务: %d %s", w.Code, w.Body.String())
				}
				if strings.Contains(body, "unknown_option") && !strings.Contains(w.Body.String(), `"param":"unknown_option"`) {
					t.Fatal("未知审批字段未准确展示")
				}
			}
		})
	}
}

// TestMonthlyRequiredFields 验证完整表单必填路径和数组索引，保留显式零/false；纯JSON检查，无持久化。
func TestMonthlyRequiredFields(t *testing.T) {
	for _, test := range []struct {
		body  string
		paths []string
		field string
	}{
		{`{"enabled":false,"revision":0,"steps":[]}`, []string{"enabled", "revision", "steps", "steps.*.threshold"}, ""},
		{`{"enabled":null}`, []string{"enabled"}, "enabled"},
		{`{}`, []string{"enabled"}, "enabled"},
		{`{"steps":[{"threshold":0},{}]}`, []string{"steps.*.threshold"}, "steps[1].threshold"},
		{`{"steps":[null]}`, []string{"steps.*.threshold"}, "steps[0]"},
		{`{"steps":{}}`, []string{"steps.*.threshold"}, "steps"},
		{`{"steps":[5]}`, []string{"steps.*.threshold"}, "steps[0]"},
	} {
		err := monthlyRequiredFields(json.RawMessage(test.body), test.paths)
		if test.field == "" {
			if err != nil {
				t.Fatal("显式完整输入被误拒绝", err)
			}
			continue
		}
		var domain *iam.MonthlyError
		if !errors.As(err, &domain) || domain.Field != test.field {
			t.Fatalf("必填字段定位应为 %s，实际 %v", test.field, err)
		}
	}
}

// TestQuotaApprovalErrorLocalization 验证审批失败HTTP契约及双语说明，内部错误不泄露SQL；无外部依赖和清理。
func TestQuotaApprovalErrorLocalization(t *testing.T) {
	cases := map[string]int{"quota_approval_self_review": 403, "quota_approval_no_approver": 409, "quota_approval_expired": 409, "quota_approval_stale": 409, "quota_approval_pending": 409, "quota_approval_not_pending": 409, "quota_approval_not_retryable": 409, "quota_approval_conflict": 409, "quota_approval_disabled": 409, "quota_approval_invalid_delegation": 400}
	for code, status := range cases {
		zh, en := monthlyText("zh-CN", code), monthlyText("en", code)
		if zh == en || en == monthlyText("en", "monthly_internal") {
			t.Fatal("缺少完整审批翻译", code)
		}
		for _, locale := range []string{"zh-CN", "en"} {
			w := httptest.NewRecorder()
			monthlyFailure(w, httptest.NewRequest("POST", "/?locale="+locale, nil), &iam.MonthlyError{Code: code, Field: "step_id"})
			if w.Code != status || !strings.Contains(w.Body.String(), monthlyText(locale, code)) || !strings.Contains(w.Body.String(), `"param":"step_id"`) {
				t.Fatalf("审批错误状态或翻译不符 %s: %d %s", code, w.Code, w.Body.String())
			}
		}
	}
}

// TestQuotaApprovalExplicitPolicy 验证关闭开关和零门槛必须显式提交，不能由漏字段造成静默改规则；不使用数据库。
func TestQuotaApprovalExplicitPolicy(t *testing.T) {
	valid := `{"organization_id":"org","enabled":false,"notifications_enabled":false,"revision":0,"steps":[{"id":"leader","name":"Department approval","metric":"total","when":"always","threshold":0,"approver_type":"team_admin","approver_id":""}]}`
	for _, tc := range []struct{ body, field string }{
		{strings.Replace(valid, `"enabled":false,`, "", 1), "enabled"},
		{strings.Replace(valid, `"notifications_enabled":false`, `"notifications_enabled":null`, 1), "notifications_enabled"},
		{strings.Replace(valid, `"threshold":0,`, "", 1), "steps[0].threshold"},
	} {
		g := monthlyTestGate{&auth.Principal{Kind: authz.KindSession, UserID: "member"}, &iam.DB{}}
		w := httptest.NewRecorder()
		QuotaApprovalPolicy(g, w, httptest.NewRequest("PUT", "/", strings.NewReader(tc.body)))
		if w.Code != 400 || !strings.Contains(w.Body.String(), `"param":"`+tc.field+`"`) {
			t.Fatalf("漏字段未明确拒绝 %s: %s", tc.field, w.Body.String())
		}
	}
	w := httptest.NewRecorder()
	body, ok := monthlyBody[quotaApprovalPolicyBody](w, httptest.NewRequest("PUT", "/", strings.NewReader(valid)), "enabled", "notifications_enabled", "revision", "steps.*.threshold")
	if !ok || body.Enabled || body.NotificationsEnabled || body.Steps[0].Threshold != 0 {
		t.Fatal("显式关闭或零门槛未保留")
	}
}
