package identity

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/auth"
	"github.com/sunqirui1987/xhub/internal/authz"
	"github.com/sunqirui1987/xhub/internal/iam"
)

// monthlyTestGate 仅用于验证 HTTP 在碰数据库之前拒绝不合法请求；业务结果由真实 PostgreSQL regression 覆盖。
type monthlyTestGate struct {
	principal *auth.Principal
	db        *iam.DB
}

// RequireUser 返回测试指定身份；缺失身份时模拟正常认证入口的 401，不创建会话。
func (g monthlyTestGate) RequireUser(w http.ResponseWriter, r *http.Request) *auth.Principal {
	if g.principal == nil {
		w.WriteHeader(401)
	}
	return g.principal
}

// RequireManage 满足 Gate 接口；本组用例不测试平台管理员登录，不写数据。
func (g monthlyTestGate) RequireManage(w http.ResponseWriter, r *http.Request) *auth.Principal {
	return g.RequireUser(w, r)
}

// Authorize 拒绝任何未被请求解析拦截的管理调用，防止测试误用无数据库假宿主。
func (g monthlyTestGate) Authorize(*http.Request, *auth.Principal, authz.Action, authz.Object) error {
	return authz.ErrForbidden
}

// TeamFilter 返回明确空范围，满足 Gate 契约，不能让测试假宿主获得全局访问。
func (g monthlyTestGate) TeamFilter(*http.Request, *auth.Principal) ([]string, error) {
	return []string{}, nil
}

// Identity 返回测试设置的空连接标记；合法数据库操作不应触达此宿主。
func (g monthlyTestGate) Identity() *iam.DB { return g.db }

// WriteAuthz 把拒绝写入响应，供接口完整性使用，无业务数据副作用。
func (g monthlyTestGate) WriteAuthz(w http.ResponseWriter, r *http.Request, err error) bool {
	if err == nil {
		return false
	}
	w.WriteHeader(403)
	return true
}

// WriteIAMError 把假宿主的存储错误写入响应；测试不向外暴露内部错误详情。
func (g monthlyTestGate) WriteIAMError(w http.ResponseWriter, r *http.Request, err error) bool {
	if err == nil {
		return false
	}
	w.WriteHeader(500)
	return true
}

// TestMonthlySessionBoundary 验证匿名、虚拟密钥和缺失存储不能使用新业务接口；不需要数据库或清理。
func TestMonthlySessionBoundary(t *testing.T) {
	for _, test := range []struct {
		name      string
		principal *auth.Principal
		db        *iam.DB
		status    int
	}{
		{"anonymous", nil, nil, 401},
		{"key", &auth.Principal{Kind: authz.KindKey, UserID: "employee"}, &iam.DB{}, 403},
		{"store", &auth.Principal{Kind: authz.KindSession, UserID: "employee"}, nil, 500},
	} {
		t.Run(test.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			MonthlyContext(monthlyTestGate{test.principal, test.db}, w, httptest.NewRequest("GET", "/monthly-forms/context", nil))
			if w.Code != test.status {
				t.Fatalf("会话边界: got %d want %d", w.Code, test.status)
			}
			if w.Header().Get("Cache-Control") != "private, no-store" {
				t.Fatal("月度数据及拒绝响应不能被共享缓存保存")
			}
		})
	}
}

// TestMonthlyRejectsMalformedBody 验证所有写接口拒绝未知字段、多段JSON、非对象与超大正文；无数据写入和清理。
func TestMonthlyRejectsMalformedBody(t *testing.T) {
	g := monthlyTestGate{&auth.Principal{Kind: authz.KindSession, UserID: "employee"}, &iam.DB{}}
	handlers := []struct {
		name, method string
		handle       func(Gate, http.ResponseWriter, *http.Request)
	}{
		{"create", "POST", MonthlyForms}, {"update", "PUT", MonthlyFormDetail}, {"publish", "POST", MonthlyPublish},
		{"response", "PUT", MonthlyResponse}, {"supplement", "PUT", MonthlySupplement}, {"role", "POST", MonthlyRoles},
		{"role-update", "PUT", MonthlyRoleDetail}, {"members", "PUT", MonthlyRoleMembers},
		{"benefits", "POST", MonthlyBenefits}, {"bridge", "POST", BridgeBudgetCycle},
		{"lifecycle", "POST", MonthlyLifecycle}, {"team-limit", "POST", TeamLimitRequest},
	}
	for _, handler := range handlers {
		t.Run(handler.name, func(t *testing.T) {
			for _, body := range []string{`null`, `[]`, `{`, `{"unknown_field":true}`, `{"revision":"wrong type"}`, `{} {}`, `{"title":"` + strings.Repeat("x", 256<<10) + `"}`} {
				w := httptest.NewRecorder()
				r := httptest.NewRequest(handler.method, "/monthly-forms?locale=en", strings.NewReader(body))
				handler.handle(g, w, r)
				if w.Code != 400 || !strings.Contains(w.Body.String(), "monthly_invalid") {
					t.Fatalf("%s 非法正文必须在访问数据库前拒绝: %d %s", handler.name, w.Code, w.Body.String())
				}
				if strings.Contains(body, "unknown_field") && !strings.Contains(w.Body.String(), `"param":"unknown_field"`) {
					t.Fatalf("未知字段必须明确指出名称: %s", w.Body.String())
				}
				if strings.Contains(body, "wrong type") && !strings.Contains(w.Body.String(), `"param":"revision"`) {
					t.Fatalf("错误类型必须明确指出字段: %s", w.Body.String())
				}
			}
		})
	}
}

// TestMonthlyMembersRequiresExplicitList 验证缺失或 null 成员列表不能被解释成撤销全部授权；无数据库调用或清理。
func TestMonthlyMembersRequiresExplicitList(t *testing.T) {
	g := monthlyTestGate{&auth.Principal{Kind: authz.KindSession, UserID: "employee"}, &iam.DB{}}
	for _, body := range []string{`{"organization_id":"org","revision":1}`, `{"organization_id":"org","revision":1,"user_ids":null}`} {
		w := httptest.NewRecorder()
		MonthlyRoleMembers(g, w, httptest.NewRequest("PUT", "/monthly-roles/role/members", strings.NewReader(body)))
		if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), `"param":"user_ids"`) {
			t.Fatalf("漏传或 null 名单必须在授权变更前拒绝: %d %s", w.Code, w.Body.String())
		}
	}
}

// TestMonthlyErrorLocalization 验证稳定错误码、字段与中英文说明；数据库内部详情不能透传到客户端。
func TestMonthlyErrorLocalization(t *testing.T) {
	for _, test := range []struct {
		err    error
		status int
		code   string
	}{
		{&iam.MonthlyError{Code: "monthly_closed", Field: "closes_at"}, 409, "monthly_closed"},
		{&iam.MonthlyError{Code: "monthly_not_open"}, 409, "monthly_not_open"},
		{&iam.MonthlyError{Code: "monthly_forbidden"}, 403, "monthly_forbidden"},
		{iam.ErrNotFound, 404, "monthly_not_found"}, {iam.ErrConflict, 409, "monthly_conflict"}, {iam.ErrInvalid, 400, "monthly_invalid"},
		{authz.ErrForbidden, 403, "monthly_forbidden"}, {authz.ErrNotFound, 404, "monthly_not_found"},
		{errors.New("secret SQL connection"), 500, "monthly_internal"},
	} {
		for _, locale := range []string{"en", "zh-CN"} {
			w := httptest.NewRecorder()
			monthlyFailure(w, httptest.NewRequest("GET", "/?locale="+locale, nil), test.err)
			var result struct {
				Error struct{ Code, Message string }
			}
			if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			if w.Code != test.status || result.Error.Code != test.code || result.Error.Message != monthlyText(locale, test.code) || strings.Contains(w.Body.String(), "secret SQL") {
				t.Fatalf("错误响应不正确: %d %s", w.Code, w.Body.String())
			}
		}
	}
	for key := range monthlyMessages["en"] {
		if monthlyMessages["zh-CN"][key] == "" {
			t.Fatalf("缺少中文键 %s", key)
		}
	}
	if len(monthlyMessages["en"]) != len(monthlyMessages["zh-CN"]) {
		t.Fatal("中英文服务端字典未同步")
	}
	r := httptest.NewRequest("GET", "/", nil)
	r.Header.Set("Accept-Language", "zh-CN,zh;q=0.9")
	if monthlyLocale(r) != "zh-CN" || monthlyText("unsupported", "name") != "Name" || monthlyText("en", "missing") != monthlyText("en", "monthly_internal") {
		t.Fatal("语言回退不正确")
	}
}

// TestMonthlyWorkbookSnapshot 验证真实 XLSX 保存原始员工输入、中文/英文标题、零用量与精确费用。
// 使用历史报表和月度扣款报表的合成快照，核对表头、时间和扣款归属，全部在内存解析，无外部文件。
func TestMonthlyWorkbookSnapshot(t *testing.T) {
	now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	amount := 1000.0
	report := &iam.MonthlyExport{ID: "export-example", FormID: "form-example", Kind: "usage", Version: 2, CreatedAt: now, PeriodStart: now.Add(-time.Hour), PeriodEnd: now,
		Rows: []iam.MonthlyExportRow{{MonthlyEntry: iam.MonthlyEntry{UserID: "member", Name: "原名不翻译", Email: "member@example.com", TeamName: "Original team", OptionLabel: "原始选项", AmountUSD: &amount, Source: "supplement", UpdatedAt: &now, Reason: "Original reason"}, UsageTeamName: "Historical team", Requests: 3, PromptTokens: 10, CompletionTokens: 2, CostUSD: 0.12345678}, {MonthlyEntry: iam.MonthlyEntry{UserID: "zero", Source: "unfilled"}}}}
	for _, monthly := range []bool{false, true} {
		note, team := "usage_note", "usage_team"
		if monthly {
			report.Form.Studio = true
			report.Form.QuotaMonth = "2026-12"
			report.CycleReport = &iam.BudgetCycleReport{Periods: []iam.BudgetCyclePeriod{{ID: "source", StartAt: report.PeriodStart, EndAt: report.PeriodEnd, Status: "active"}}, RangeStart: report.PeriodStart, RangeEnd: report.PeriodEnd}
			note, team = "credit_usage_note", "credit_usage_team"
		}
		for _, locale := range []string{"en", "zh-CN"} {
			w := httptest.NewRecorder()
			r := httptest.NewRequest("GET", "/?locale="+locale, nil)
			writeMonthlyWorkbook(w, r, report)
			if w.Code != 200 || w.Header().Get("X-Export-Version") != "2" || w.Header().Get("X-Export-ID") != report.ID || w.Header().Get("Cache-Control") != "private, no-store" {
				t.Fatalf("文件下载响应不正确: %d %v", w.Code, w.Header())
			}
			zipper, err := zip.NewReader(bytes.NewReader(w.Body.Bytes()), int64(w.Body.Len()))
			if err != nil {
				t.Fatal(err)
			}
			var content string
			for _, file := range zipper.File {
				r, err := file.Open()
				if err != nil {
					t.Fatal(err)
				}
				data, err := io.ReadAll(r)
				r.Close()
				if err != nil {
					t.Fatal(err)
				}
				content += string(data)
			}
			for _, want := range []string{"原名不翻译", "原始选项", "Historical team", "0.12345678", "zero", monthlyText(locale, "requests"), monthlyText(locale, note), monthlyText(locale, team)} {
				if !strings.Contains(content, want) {
					t.Fatalf("%s 报表遗漏 %q", locale, want)
				}
			}
			if monthly && (strings.Count(content, monthlyText(locale, team)) < 2 || strings.Contains(content, monthlyText(locale, "cycle_export_note")) || !strings.Contains(content, "20:00:00+08:00")) {
				t.Fatalf("%s 自然月主附表应统一扣款团队与北京时间", locale)
			}
		}
	}
}

// TestMonthlySheetResponse 检查导出对未提交、截止默认、明确为零和历史问卷的处理。样本只在内存中构造，不产生下载文件。
func TestMonthlySheetResponse(t *testing.T) {
	now := time.Now()
	zero := float64(0)
	entry := iam.MonthlyExportRow{MonthlyEntry: iam.MonthlyEntry{Source: "unfilled", OptionLabel: "C", AmountUSD: &zero}}
	report := iam.MonthlyExport{CreatedAt: now, Form: iam.MonthlyForm{Studio: true, DefaultOptionID: "C", ClosesAt: now.Add(time.Minute)}}
	if x := monthlySheetEntry(&report, entry); x.Source != "unanswered" || x.AmountUSD != nil || x.OptionLabel != "" {
		t.Fatal("收集中将默认值当作真实选择")
	}
	report.Form.ClosesAt = now
	if x := monthlySheetEntry(&report, entry); x.Source != "unfilled" || x.AmountUSD == nil || *x.AmountUSD != 0 {
		t.Fatal("截止时明确的默认零值丢失")
	}
	report.Form.DefaultOptionID = ""
	if x := monthlySheetEntry(&report, entry); x.Source != "unanswered" {
		t.Fatal("无默认时错误标为默认")
	}
	report.Form.Studio = false
	if x := monthlySheetEntry(&report, entry); x.Source != entry.Source || x.AmountUSD == nil {
		t.Fatal("历史快照被更改")
	}
}

// TestMonthlyReviewDiagnostic 检查同一节点错误在中英文响应中的结构、旧状态码和只读 message 摘要。
// 使用模拟写入器覆盖多人、匿名席位和非审批错误，不访问网络或数据库，无需清理。
func TestMonthlyReviewDiagnostic(t *testing.T) {
	for _, tc := range []struct {
		code   string
		status int
		step   iam.ReviewStepProblem
		zh, en string
	}{
		{"quota_approval_no_approver", 409, iam.ReviewStepProblem{Mode: "single", Matched: 2}, "单人审批", "exactly one"},
		{"quota_approval_no_approver", 409, iam.ReviewStepProblem{Mode: "all", Matched: 1}, "至少需要 2 人", "at least two"},
		{"quota_approval_no_approver", 409, iam.ReviewStepProblem{Mode: "single", ExcludedSelf: true}, "只匹配到申请人", "only the applicant"},
		{"quota_approval_no_approver", 409, iam.ReviewStepProblem{Invalid: []iam.ReviewerProblem{{Position: 1, Name: "Sam", Reason: "missing_permission"}}}, "办理分派的审批", "Review assigned requests"},
		{"quota_approval_no_approver", 409, iam.ReviewStepProblem{Invalid: []iam.ReviewerProblem{{Position: 2, Reason: "inactive"}}}, "第 2 位审批人", "Reviewer 2"},
		{"quota_approval_no_approver", 409, iam.ReviewStepProblem{Invalid: []iam.ReviewerProblem{{Position: 1, Name: "Sam", Reason: "expired"}}}, "授权已到期", "expired"},
		{"quota_approval_self_review", 403, iam.ReviewStepProblem{Invalid: []iam.ReviewerProblem{{Position: 1, Name: "Sam", Reason: "self"}}}, "不允许自审", "cannot self-review"},
	} {
		tc.step.Step, tc.step.Name = 3, "Check 100% 检查"
		path := &iam.ReviewPathProblems{FlowName: "Original", Steps: []iam.ReviewStepProblem{tc.step}}
		for locale, want := range map[string]string{"zh-CN": tc.zh, "en": tc.en} {
			r := httptest.NewRequest("POST", "/cycle-studio?locale="+locale, nil)
			w := httptest.NewRecorder()
			monthlyFailure(w, r, &iam.MonthlyError{Code: tc.code, Field: "reviewers", ReviewPath: path})
			var got struct {
				Error struct {
					Code, Param, Message string
					ReviewPath           *iam.ReviewPathProblems `json:"review_path"`
				}
			}
			if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
				t.Fatal(err)
			}
			e := got.Error
			if w.Code != tc.status || e.Code != tc.code || e.Param != "reviewers" || e.ReviewPath == nil || len(e.ReviewPath.Steps) != 1 || e.ReviewPath.Steps[0].Step != 3 || !strings.Contains(e.Message, tc.step.Name) || !strings.Contains(e.Message, want) || strings.Contains(e.Message, "%!") {
				t.Fatalf("审批路径诊断未按 %s 暴露原节点、稳定错误和原因 %s", locale, w.Body.String())
			}
		}
	}
	for _, e := range []*iam.MonthlyError{{Code: "monthly_forbidden", Field: "reviewers"}, {Code: "quota_approval_no_approver", Field: "steps"}} {
		e.ReviewPath = &iam.ReviewPathProblems{FlowName: "Hidden", Steps: []iam.ReviewStepProblem{{Name: "Secret"}}}
		w := httptest.NewRecorder()
		monthlyFailure(w, httptest.NewRequest("POST", "/cycle-studio", nil), e)
		if strings.Contains(w.Body.String(), "review_path") || strings.Contains(w.Body.String(), "Secret") {
			t.Fatal("未授权及非人员错误不得返回审批名单")
		}
	}
}
