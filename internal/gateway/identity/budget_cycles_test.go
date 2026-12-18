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

// TestBudgetCycleHTTPBoundary 验证所有周期入口先拒绝匿名和API Key，写接口精确报告非法字段；无数据库写入和清理。
func TestBudgetCycleHTTPBoundary(t *testing.T) {
	handlers := []struct {
		name, method string
		fn           func(Gate, http.ResponseWriter, *http.Request)
	}{
		{"view", "GET", BudgetCycles}, {"save", "PUT", BudgetCycles}, {"preview", "POST", BudgetCyclePreview},
		{"periods", "GET", BudgetCyclePeriods}, {"adjust", "POST", BudgetCycleAdjust}, {"release", "POST", BudgetCycleRelease}, {"export", "GET", BudgetCycleExport}, {"download", "GET", BudgetCycleExportDownload},
	}
	for _, h := range handlers {
		t.Run(h.name, func(t *testing.T) {
			for _, test := range []struct {
				p      *auth.Principal
				status int
			}{{nil, 401}, {&auth.Principal{Kind: authz.KindKey, UserID: "member"}, 403}} {
				w := httptest.NewRecorder()
				h.fn(monthlyTestGate{principal: test.p, db: &iam.DB{}}, w, httptest.NewRequest(h.method, "/", nil))
				if w.Code != test.status || w.Header().Get("Cache-Control") != "private, no-store" {
					t.Fatalf("周期入口会话边界失败: %d %s", w.Code, w.Body.String())
				}
			}
			if h.method == "GET" {
				return
			}
			g := monthlyTestGate{principal: &auth.Principal{Kind: authz.KindSession, UserID: "member"}, db: &iam.DB{}}
			for _, body := range []string{`null`, `[]`, `{} {}`, `{"unknown_option":true}`, `{"revision":"bad"}`, `{"reason":"` + strings.Repeat("x", 256<<10) + `"}`} {
				w := httptest.NewRecorder()
				h.fn(g, w, httptest.NewRequest(h.method, "/?locale=en", strings.NewReader(body)))
				if w.Code != 400 || !strings.Contains(w.Body.String(), "monthly_invalid") {
					t.Fatalf("非法配置触达存储或未具体报错: %d %s", w.Code, w.Body.String())
				}
				if strings.Contains(body, "unknown_option") && !strings.Contains(w.Body.String(), `"param":"unknown_option"`) {
					t.Fatal("未知配置必须指出字段")
				}
			}
		})
	}
}

// TestBudgetCycleExplicitConfiguration 验证缺失金额/开关不等于零/停用，退出累计预算必须显式提供金额；不访问数据库。
func TestBudgetCycleExplicitConfiguration(t *testing.T) {
	budget, enabled := 0.0, false
	day, hour, minute := 1, 0, 0
	schedule := budgetCycleScheduleBody{Day: &day, Hour: &hour, Minute: &minute, Timezone: "UTC"}
	valid := budgetCycleBody{Schedule: &schedule, DefaultBudget: &budget, Enabled: &enabled, UserIDs: []string{"u"}}
	in, err := valid.input()
	if err != nil || in.Enabled || in.DefaultBudget != 0 {
		t.Fatalf("显式零/关闭被误拒绝: %+v %v", in, err)
	}
	for _, mutate := range []func(*budgetCycleBody){func(b *budgetCycleBody) { b.Schedule = nil }, func(b *budgetCycleBody) { b.DefaultBudget = nil }, func(b *budgetCycleBody) { b.Enabled = nil }, func(b *budgetCycleBody) { b.UserIDs = nil }} {
		copy := valid
		mutate(&copy)
		if _, err = copy.input(); err == nil {
			t.Fatal("遗漏配置被当成有效零值")
		}
	}
	g := monthlyTestGate{principal: &auth.Principal{Kind: authz.KindSession, UserID: "member"}, db: &iam.DB{}}
	for _, body := range []string{`{"organization_id":"o","reason":"Exit"}`, `{"organization_id":"o","max_budget":null,"reason":"Exit"}`} {
		w := httptest.NewRecorder()
		BudgetCycleRelease(g, w, httptest.NewRequest("POST", "/", strings.NewReader(body)))
		if w.Code != 400 || !strings.Contains(w.Body.String(), `"param":"max_budget"`) {
			t.Fatalf("退出未明确要求累计总额: %d %s", w.Code, w.Body.String())
		}
	}
}

// TestBudgetCycleExplicitNestedAmounts 验证日历零值与成员零额度必须明确填写，缺失/null拒绝并定位字段；无数据库写入。
func TestBudgetCycleExplicitNestedAmounts(t *testing.T) {
	for _, test := range []struct{ body, field string }{
		{`{"schedule":{"timezone":"UTC","hour":0,"minute":0},"default_budget":100,"enabled":true,"user_ids":["u"]}`, "schedule.day"},
		{`{"schedule":{"timezone":"UTC","day":1,"hour":null,"minute":0},"default_budget":100,"enabled":true,"user_ids":["u"]}`, "schedule.hour"},
		{`{"schedule":{"timezone":"UTC","day":1,"hour":0},"default_budget":100,"enabled":true,"user_ids":["u"]}`, "schedule.minute"},
		{`{"schedule":{"timezone":"UTC","day":1,"hour":0,"minute":0},"default_budget":100,"enabled":true,"user_ids":["u"],"overrides":[{"user_id":"u"}]}`, "overrides.budget"},
		{`{"schedule":{"timezone":"UTC","day":1,"hour":0,"minute":0},"default_budget":100,"enabled":true,"user_ids":["u"],"overrides":[{"user_id":"u","budget":null}]}`, "overrides.budget"},
	} {
		var body budgetCycleBody
		if err := json.Unmarshal([]byte(test.body), &body); err != nil {
			t.Fatal(err)
		}
		_, err := body.input()
		var problem *iam.MonthlyError
		if !errors.As(err, &problem) || problem.Field != test.field {
			t.Fatalf("未拒绝不完整嵌套字段 %s: %v", test.field, err)
		}
	}
	var body budgetCycleBody
	if err := json.Unmarshal([]byte(`{"schedule":{"timezone":"UTC","day":0,"hour":0,"minute":0},"default_budget":0,"enabled":true,"user_ids":["u"],"overrides":[{"user_id":"u","budget":0}]}`), &body); err != nil {
		t.Fatal(err)
	}
	in, err := body.input()
	if err != nil || len(in.Overrides) != 1 || in.Overrides[0].Budget != 0 || in.Schedule.Day != 0 {
		t.Fatalf("显式月底/零额度被改写: %+v %v", in, err)
	}
}

// TestBudgetCycleErrorLocalization 验证未生效、归属、数据库故障和旧调额入口的错误双语且不泄露内部诊断；无外部依赖。
func TestBudgetCycleErrorLocalization(t *testing.T) {
	for _, locale := range []string{"zh-CN", "en"} {
		for _, test := range []struct {
			err    error
			status int
			code   string
		}{
			{&iam.MonthlyError{Code: "budget_cycle_not_ready", Field: "period"}, 429, "budget_cycle_not_ready"},
			{&iam.MonthlyError{Code: "budget_cycle_ownership", Field: "user_ids"}, 403, "budget_cycle_ownership"},
			{errors.New("secret database credentials"), 503, "budget_cycle_unavailable"},
		} {
			w := httptest.NewRecorder()
			WriteBudgetCycleError(w, httptest.NewRequest("POST", "/?locale="+locale, nil), test.err)
			if w.Code != test.status || !strings.Contains(w.Body.String(), monthlyText(locale, test.code)) || strings.Contains(w.Body.String(), "secret database") {
				t.Fatalf("周期错误翻译或状态错误: %d %s", w.Code, w.Body.String())
			}
		}
		w := httptest.NewRecorder()
		if !WriteBudgetCycleManagementError(w, httptest.NewRequest("POST", "/?locale="+locale, nil), &iam.MonthlyError{Code: "budget_cycle_managed", Field: "max_budget"}) || w.Code != 400 || !strings.Contains(w.Body.String(), monthlyText(locale, "budget_cycle_managed")) {
			t.Fatal("旧调额入口未说明托管限制")
		}
		if WriteBudgetCycleManagementError(httptest.NewRecorder(), httptest.NewRequest("GET", "/", nil), iam.ErrNotFound) {
			t.Fatal("周期映射接管了无关错误")
		}
	}
}

// TestBudgetCycleWorkbook 验证中英文四张表、零用量行、分周期额度、调整理由原文及公式安全；所有ZIP仅内存读取无清理。
func TestBudgetCycleWorkbook(t *testing.T) {
	start := time.Date(2027, 1, 5, 0, 0, 0, 0, time.UTC)
	report := &iam.BudgetCycleExport{ID: "export", Version: 2, CreatedAt: start, BudgetCycleReport: iam.BudgetCycleReport{OrganizationID: "org", RangeStart: start.AddDate(0, 0, -4), RangeEnd: start.AddDate(0, 1, -4), Periods: []iam.BudgetCyclePeriod{
		{ID: "first", UserID: "alice", Name: "=HYPERLINK(test)", Email: "alice@example.com", TeamID: "team", TeamName: "Research", StartAt: start.AddDate(0, -1, 0), EndAt: start, BaseBudget: 100, Adjustment: 20, TotalBudget: 120, Status: "closed"},
		{ID: "second", UserID: "alice", Name: "=HYPERLINK(test)", TeamID: "team", TeamName: "Research", StartAt: start, EndAt: start.AddDate(0, 1, 0), BaseBudget: 100, TotalBudget: 100, Status: "active"},
	}, Usage: []iam.BudgetCycleUsage{{PeriodID: "first", UserID: "alice", TeamID: "team", TeamName: "Original", Requests: 1, CostUSD: 1.5}}, Adjustments: []iam.BudgetCycleExportAdjustment{{PeriodID: "first", Amount: 20, Reason: "用户的中文原因 / Original reason", ActorID: "manager", ActorName: "Manager", CreatedAt: start.Add(-time.Hour)}}}}
	for _, locale := range []string{"en", "zh-CN"} {
		w := httptest.NewRecorder()
		writeBudgetCycleWorkbook(w, httptest.NewRequest("GET", "/?locale="+locale, nil), report)
		if w.Code != 200 || w.Header().Get("X-Export-Version") != "2" || w.Header().Get("Cache-Control") != "private, no-store" {
			t.Fatalf("导出响应错误: %d %s", w.Code, w.Body.String())
		}
		archive, err := zip.NewReader(bytes.NewReader(w.Body.Bytes()), int64(w.Body.Len()))
		if err != nil {
			t.Fatal(err)
		}
		parts := map[string]string{}
		for _, f := range archive.File {
			reader, err := f.Open()
			if err != nil {
				t.Fatal(err)
			}
			data, err := io.ReadAll(reader)
			reader.Close()
			if err != nil {
				t.Fatal(err)
			}
			parts[f.Name] = string(data)
		}
		if !strings.Contains(parts["xl/workbook.xml"], monthlyText(locale, "cycle_allowances")) || parts["xl/worksheets/sheet4.xml"] == "" {
			t.Fatal("缺少双语额度、用量或调整工作表")
		}
		if strings.Contains(parts["xl/worksheets/sheet2.xml"], "<f>") || !strings.Contains(parts["xl/worksheets/sheet2.xml"], "HYPERLINK") {
			t.Fatal("员工原文丢失或被当作公式")
		}
		if !strings.Contains(parts["xl/worksheets/sheet4.xml"], "用户的中文原因 / Original reason") || !strings.Contains(parts["xl/worksheets/sheet3.xml"], "second") {
			t.Fatal("原始原因或零消费周期丢失")
		}
	}
}

// TestBudgetCycleWindowFields 验证新增和指定期次修改的字段准确传到业务层，非法时间不能当作新增。仅做协议转换，不写库。
func TestBudgetCycleWindowFields(t *testing.T) {
	var body budgetCycleBody
	const raw = `{"enabled":true,"from_forms":true,"manual_start":"2027-03-01T00:00:00Z","manual_end":"2027-04-01T00:00:00Z","schedule":{"day":0,"hour":0,"minute":0,"timezone":"Asia/Shanghai"},"default_budget":0,"user_ids":[],"add_window":true}`
	if err := json.Unmarshal([]byte(raw), &body); err != nil {
		t.Fatal(err)
	}
	in, err := body.input()
	if err != nil || !in.AddWindow || in.ReplaceStart != nil {
		t.Fatalf("丢失新增字段 %v", err)
	}
	body.AddWindow = false
	body.ReplaceStart = body.ManualStart
	body.ReplaceEnd = body.ManualEnd
	if in, err = body.input(); err != nil || in.ReplaceStart == nil || in.ReplaceEnd == nil || !in.ReplaceEnd.Equal(*body.ManualEnd) || !in.ReplaceStart.Equal(*body.ManualStart) {
		t.Fatalf("丢失修改目标 %v", err)
	}
	if json.Unmarshal([]byte(`{"replace_start":"invalid"}`), &body) == nil {
		t.Fatal("非法期次被接受")
	}
}
