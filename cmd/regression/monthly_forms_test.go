package regression

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"io"
	"net/http"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

// monthlyEmployee 是月度填报回归专用普通员工；不携带组织管理员授权，避免权限测试误放行。
type monthlyEmployee struct {
	id, email, session string
}

// monthlyFixture 为两个隔离组织及同组织两个团队提供真实账号；全部由 harness 的私有 schema 清理。
type monthlyFixture struct {
	h                                       *harness
	admin, org, foreignOrg, team, peerTeam  string
	worker, silent, finance, peer, outsider monthlyEmployee
}

// newMonthlyFixture 经真实 HTTP 创建两个组织、三个团队和普通员工并登录，供越权与填报测试使用。
// 参数 t 为当前测试；返回完整夹具。所有数据仅落入本例独立 schema，失败和成功均由 harness 清理。
func newMonthlyFixture(t *testing.T) monthlyFixture {
	t.Helper()
	h := newHarness(t, chatDeployment("monthly-forms-chat"))
	f := monthlyFixture{h: h, admin: h.adminSession()}
	// createOrg 用名称创建本例组织并返回 ID；仅向私有 schema 写入，由 harness 清理。
	createOrg := func(name string) string {
		t.Helper()
		return firstString(h.ok(http.MethodPost, "/organization/new", f.admin, map[string]any{"organization_alias": name}).json(), "organization_id")
	}
	// createTeam 把新团队绑定指定组织并返回 ID；用于建立可区分的数据授权范围。
	createTeam := func(org, name string) string {
		t.Helper()
		return firstString(h.ok(http.MethodPost, "/team/new", f.admin, map[string]any{"organization_id": org, "team_alias": name}).json(), "team_id")
	}
	f.org, f.foreignOrg = createOrg("Monthly Alpha"), createOrg("Monthly Beta")
	f.team, f.peerTeam = createTeam(f.org, "Alpha Design"), createTeam(f.org, "Alpha Finance")
	foreignTeam := createTeam(f.foreignOrg, "Beta Design")
	// createEmployee 接收团队和名称，返回真实普通员工会话；只传 team_id，避免 organization_id 隐式授予组织管理员。
	createEmployee := func(team, name string) monthlyEmployee {
		t.Helper()
		email := name + "@monthly.example.invalid"
		created := h.ok(http.MethodPost, "/user/new", f.admin, map[string]any{
			"user_email": email, "user_alias": "Original 用户 " + name,
			"password": "monthly-forms-test-password", "user_role": "internal_user", "team_id": team,
		}).json()
		return monthlyEmployee{firstString(created, "user_id"), email, h.login(email, "monthly-forms-test-password")}
	}
	f.worker, f.silent = createEmployee(f.team, "worker"), createEmployee(f.team, "silent")
	f.finance, f.peer = createEmployee(f.peerTeam, "finance"), createEmployee(f.peerTeam, "peer")
	f.outsider = createEmployee(foreignTeam, "outsider")
	return f
}

// monthlyFormBody 构造单选表单的合法窗口；closed 决定是否为已截止历史表单，供不依赖睡眠的截止测试使用。
// 返回完整 JSON 输入，不访问数据库；实际周期设在截止之后，符合先收集再生效的产品规则。
func monthlyFormBody(org string, closed bool) map[string]any {
	now := time.Now().UTC().Truncate(time.Second)
	closeAt := now.Add(time.Hour)
	if closed {
		closeAt = now.Add(-time.Hour)
	}
	start := closeAt.Add(time.Hour)
	return map[string]any{
		"organization_id": org, "title": "Choose your AI plan", "description": "Original 中文说明",
		"month": start.Format("2006-01"), "timezone": "Asia/Shanghai",
		"opens_at": now.Add(-48 * time.Hour).Format(time.RFC3339), "closes_at": closeAt.Format(time.RFC3339),
		"period_start": start.Format(time.RFC3339), "period_end": start.AddDate(0, 1, 0).Format(time.RFC3339),
		"options": []any{
			map[string]any{"id": "gateway", "label": "Company gateway", "amount_usd": 1000},
			map[string]any{"id": "reimbursement", "label": "工具报销", "amount_usd": 0},
		},
		"default_option_id": "gateway", "team_ids": []string{}, "revision": 0,
	}
}

// monthlyCreatePublished 通过真实创建与发布接口建立表单；返回表单 ID 与发布响应，失败由 h.ok 指明契约。
// 仅供本文件回归使用，全部表单随私有 schema 清理，不修改外部数据。
func monthlyCreatePublished(t *testing.T, f monthlyFixture, input map[string]any) (string, map[string]any) {
	t.Helper()
	form := f.h.ok(http.MethodPost, "/monthly-forms", f.admin, input).json()["form"].(map[string]any)
	id := strField(form, "id")
	if id == "" {
		t.Fatal("创建月度表单未返回 ID")
	}
	published := f.h.ok(http.MethodPost, "/monthly-forms/"+id+"/publish", f.admin, map[string]any{"revision": form["revision"]}).json()["form"].(map[string]any)
	if published["status"] != "published" {
		t.Fatalf("发布后状态错误: %#v", published)
	}
	return id, published
}

// monthlyEntries 读取真实填报列表并要求数组契约；供权限与默认值验证，不变更数据。
func monthlyEntries(t *testing.T, f monthlyFixture, id, session string) []map[string]any {
	t.Helper()
	return listField(f.h.ok(http.MethodGet, "/monthly-forms/"+id+"/entries", session, nil).json(), "entries")
}

// monthlyFindEntry 在已授权结果中定位指定员工；不存在时以用户 ID 说明业务断言失败，不扩大查询范围。
func monthlyFindEntry(t *testing.T, rows []map[string]any, userID string) map[string]any {
	t.Helper()
	for _, row := range rows {
		if row["user_id"] == userID {
			return row
		}
	}
	t.Fatalf("填报列表缺少员工 %s", userID)
	return nil
}

// monthlyAssertError 校验失败的 HTTP 状态与稳定错误码，保证客户端可辨认失败原因。
// 参数 reply 为真实响应，status/code 为接口契约；不触及数据库或清理资源。
func monthlyAssertError(t *testing.T, response reply, status int, code string) {
	t.Helper()
	if response.status != status {
		t.Fatalf("月度接口应返回 %d，实际 %s", status, response.describe())
	}
	err, _ := response.json()["error"].(map[string]any)
	if strField(err, "code") != code {
		t.Fatalf("月度接口错误原因不明确，期望 %s，实际 %s", code, response.describe())
	}
}

// monthlyWorkbookText 解包并解析实际 XLSX 的工作表文本，验证不是改后缀的 CSV/JSON。
// 参数 raw 为导出响应；返回单元格文本集合。内存读取并关闭所有 ZIP 项，不生成磁盘文件。
func monthlyWorkbookText(t *testing.T, raw []byte) string {
	t.Helper()
	z, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		t.Fatalf("导出必须是有效 XLSX ZIP: %v", err)
	}
	var text strings.Builder
	worksheets := 0
	for _, file := range z.File {
		if !strings.HasPrefix(file.Name, "xl/worksheets/") && file.Name != "xl/sharedStrings.xml" {
			continue
		}
		worksheets++
		r, err := file.Open()
		if err != nil {
			t.Fatal(err)
		}
		decoder := xml.NewDecoder(r)
		for {
			token, err := decoder.Token()
			if err == io.EOF {
				break
			}
			if err != nil {
				r.Close()
				t.Fatalf("导出工作表不是有效 XML: %v", err)
			}
			if value, ok := token.(xml.CharData); ok {
				text.Write(value)
				text.WriteByte('\n')
			}
		}
		if err := r.Close(); err != nil {
			t.Fatal(err)
		}
	}
	if worksheets == 0 {
		t.Fatal("XLSX 缺少真实工作表")
	}
	return text.String()
}

// monthlyWorkbookData 读取报表数据工作表，以原始列名索引每一行，供金额和用量逐员工核对。
// raw 为真实 XLSX 响应；返回完整数据行。仅内存解包，格式错误立即失败并关闭 ZIP 读取器。
func monthlyWorkbookData(t *testing.T, raw []byte) []map[string]string {
	t.Helper()
	return monthlyWorkbookSheet(t, raw, "xl/worksheets/sheet2.xml")
}

// monthlyWorkbookSheet 从内存中的 XLSX 按工作表路径解出列名和行，供交叉核对主表和附表。
// 前置为真实下载结果；文件缺失、行结构错误或无数据时测试失败，读取器在返回时关闭。
func monthlyWorkbookSheet(t *testing.T, raw []byte, path string) []map[string]string {
	t.Helper()
	z, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range z.File {
		if file.Name != path {
			continue
		}
		r, err := file.Open()
		if err != nil {
			t.Fatal(err)
		}
		defer r.Close()
		var sheet struct {
			Rows []struct {
				Cells []struct {
					Type  string `xml:"t,attr"`
					Text  string `xml:"is>t"`
					Value string `xml:"v"`
				} `xml:"c"`
			} `xml:"sheetData>row"`
		}
		if err = xml.NewDecoder(r).Decode(&sheet); err != nil {
			t.Fatal(err)
		}
		if len(sheet.Rows) < 2 {
			t.Fatal("数据工作表缺少表头或员工行")
		}
		header := sheet.Rows[0].Cells
		rows := make([]map[string]string, 0, len(sheet.Rows)-1)
		for _, row := range sheet.Rows[1:] {
			if len(row.Cells) != len(header) {
				t.Fatal("员工行与表头列数不一致")
			}
			data := map[string]string{}
			for column, cell := range row.Cells {
				value := cell.Value
				if cell.Type == "inlineStr" {
					value = cell.Text
				}
				data[header[column].Text] = value
			}
			rows = append(rows, data)
		}
		return rows
	}
	t.Fatal("XLSX 缺少数据工作表")
	return nil
}

// TestMonthlyFormsWorkflow 验证创建发布、普通员工反复改选、乐观锁、默认未填和真实 XLSX 导出。
// 前置两个独立组织及真实 HTTP/PG；填表不改账号预算，harness 在所有退出路径清理私有 schema。
func TestMonthlyFormsWorkflow(t *testing.T) {
	f := newMonthlyFixture(t)
	h := f.h
	h.setUserBudget(t, f.admin, f.worker.id, 100)
	id, _ := monthlyCreatePublished(t, f, monthlyFormBody(f.org, false))
	rows := monthlyEntries(t, f, id, f.admin)
	// 创建组织时平台管理员也登记为该组织成员，四名普通员工和管理员应全部进入名单。
	if len(rows) != 5 {
		t.Fatalf("发布应快照本组织四名员工及创建管理员，实际 %d", len(rows))
	}
	unfilled := monthlyFindEntry(t, rows, f.silent.id)
	if unfilled["source"] != "unfilled" || unfilled["option_id"] != "" || unfilled["effective_option_id"] != "gateway" {
		t.Fatalf("未填员工应保留身份并采用默认方案: %#v", unfilled)
	}
	path := "/monthly-forms/" + id
	for revision, option := range []string{"reimbursement", "gateway"} {
		h.ok(http.MethodPut, path+"/response", f.worker.session, map[string]any{"option_id": option, "revision": revision})
	}
	monthlyAssertError(t, h.do(http.MethodPut, path+"/response", f.worker.session, map[string]any{"option_id": "reimbursement", "revision": 0}), 409, "monthly_conflict")
	entry := monthlyFindEntry(t, monthlyEntries(t, f, id, f.admin), f.worker.id)
	if entry["revision"] != float64(2) || entry["source"] != "self" || entry["effective_option_id"] != "gateway" {
		t.Fatalf("最终选择或版本不正确: %#v", entry)
	}
	user := h.ok(http.MethodGet, "/user/info?user_id="+f.worker.id, f.admin, nil).json()["user_info"].(map[string]any)
	if user["max_budget"] != float64(100) || user["spend"] != float64(0) {
		t.Fatalf("填写表单不得自动改预算或消费: %#v", user)
	}
	for _, locale := range []string{"en", "zh-CN"} {
		exported := h.ok(http.MethodGet, path+"/export?kind=choices&locale="+locale, f.admin, nil)
		if !strings.Contains(exported.headers.Get("Content-Type"), "spreadsheetml") {
			t.Fatalf("导出 MIME 错误: %s", exported.headers.Get("Content-Type"))
		}
		contents := monthlyWorkbookText(t, exported.body)
		for _, email := range []string{f.worker.email, f.silent.email, f.finance.email, f.peer.email} {
			if !strings.Contains(contents, email) {
				t.Fatalf("%s 选择表遗漏员工 %s", locale, email)
			}
		}
		if strings.Contains(contents, f.outsider.email) {
			t.Fatal("本组织导出泄露另一组织员工")
		}
	}
}

// TestMonthlyFormsClosedSupplement 验证截止后员工拒绝、补录理由必填以及补录版本与审计来源。
// 前置真实历史表单，不等待墙钟、不伪造客户端权限；独立 schema 随 harness 清理。
func TestMonthlyFormsClosedSupplement(t *testing.T) {
	f := newMonthlyFixture(t)
	id, _ := monthlyCreatePublished(t, f, monthlyFormBody(f.org, true))
	path := "/monthly-forms/" + id
	monthlyAssertError(t, f.h.do(http.MethodPut, path+"/response", f.worker.session, map[string]any{"option_id": "gateway", "revision": 0}), 409, "monthly_closed")
	bad := f.h.do(http.MethodPut, path+"/entries/"+f.worker.id, f.admin, map[string]any{"option_id": "reimbursement", "revision": 0, "reason": "   "})
	if bad.status != 400 || !strings.Contains(bad.text(), "reason") {
		t.Fatalf("补录未说明必填原因: %s", bad.describe())
	}
	f.h.ok(http.MethodPut, path+"/entries/"+f.worker.id, f.admin, map[string]any{"option_id": "reimbursement", "revision": 0, "reason": "Employee requested a correction after deadline."})
	row := monthlyFindEntry(t, monthlyEntries(t, f, id, f.admin), f.worker.id)
	if row["source"] != "supplement" || row["reason"] != "Employee requested a correction after deadline." || row["effective_option_id"] != "reimbursement" {
		t.Fatalf("补录必须保留来源、原因与最终选项: %#v", row)
	}
	monthlyAssertError(t, f.h.do(http.MethodPut, path+"/entries/"+f.worker.id, f.admin, map[string]any{"option_id": "gateway", "revision": 0, "reason": "Stale correction."}), 409, "monthly_conflict")
}

// TestMonthlyFormsScopedRoles 验证角色操作与范围绑定、跨组织拒绝、授权回收以及导出不扩大到别的团队。
// 前置普通财务账号及两个组织；角色成员和表单均由真实 HTTP 创建，最终随独立 schema 回收。
func TestMonthlyFormsScopedRoles(t *testing.T) {
	f := newMonthlyFixture(t)
	h := f.h
	h.setUserBudget(t, f.admin, f.worker.id, 100)
	id, _ := monthlyCreatePublished(t, f, monthlyFormBody(f.org, true))
	path := "/monthly-forms/" + id
	role := h.ok(http.MethodPost, "/monthly-roles", f.admin, map[string]any{
		"organization_id": f.org, "name": "Finance design only", "grants": []any{
			map[string]any{"action": "form.read", "team_ids": []string{}},
			map[string]any{"action": "entry.read", "team_ids": []string{}},
			map[string]any{"action": "entry.supplement", "team_ids": []string{f.team}},
			map[string]any{"action": "entry.export", "team_ids": []string{f.team}},
			map[string]any{"action": "usage.export", "team_ids": []string{f.team}},
		},
	}).json()["role"].(map[string]any)
	rolePath := "/monthly-roles/" + strField(role, "id")
	assigned := h.ok(http.MethodPut, rolePath+"/members", f.admin, map[string]any{"organization_id": f.org, "user_ids": []string{f.finance.id}, "revision": role["revision"]}).json()
	if updated, ok := assigned["role"].(map[string]any); ok {
		role = updated
	}
	// 缺失和null都不能被当成“明确清空授权”；只有显式空数组才表达清空意图。
	for _, invalidBinding := range []map[string]any{
		{"organization_id": f.org, "revision": role["revision"]},
		{"organization_id": f.org, "revision": role["revision"], "user_ids": nil},
	} {
		invalid := h.do(http.MethodPut, rolePath+"/members", f.admin, invalidBinding)
		monthlyAssertError(t, invalid, http.StatusBadRequest, "monthly_invalid")
		if !strings.Contains(invalid.text(), "user_ids") {
			t.Fatalf("缺失成员列表必须返回明确字段: %s", invalid.describe())
		}
		roles := listField(h.ok(http.MethodGet, "/monthly-roles?organization_id="+f.org, f.admin, nil).json(), "roles")
		if len(roles) != 1 || roles[0]["revision"] != role["revision"] {
			t.Fatalf("非法授权请求改变了角色版本或数量: %#v", roles)
		}
		members, _ := roles[0]["user_ids"].([]any)
		if len(members) != 1 || members[0] != f.finance.id {
			t.Fatalf("缺失或null成员列表误清空既有授权: %#v", members)
		}
	}
	budgetChange := h.do(http.MethodPost, "/user/update", f.finance.session, map[string]any{"user_id": f.worker.id, "max_budget": 5000})
	if budgetChange.status != http.StatusForbidden {
		t.Fatalf("月度财务角色不能获得既有用户调额权限: %s", budgetChange.describe())
	}
	budgetUser := h.ok(http.MethodGet, "/user/info?user_id="+f.worker.id, f.admin, nil).json()["user_info"].(map[string]any)
	if budgetUser["max_budget"] != float64(100) {
		t.Fatal("被拒绝的跨模块操作修改了个人额度")
	}
	if len(monthlyEntries(t, f, id, f.finance.session)) != 5 {
		t.Fatal("全组织查看权限应能看四名员工与管理员填报")
	}
	export := h.ok(http.MethodGet, path+"/export?kind=choices&locale=en", f.finance.session, nil)
	exportID := export.headers.Get("X-Export-ID")
	if exportID == "" || export.headers.Get("X-Export-Version") == "" || export.headers.Get("X-Export-Created-At") == "" {
		t.Fatal("导出必须提供不可变快照 ID、版本与生成时间")
	}
	text := monthlyWorkbookText(t, export.body)
	if !strings.Contains(text, f.worker.email) || !strings.Contains(text, f.silent.email) || strings.Contains(text, f.peer.email) || strings.Contains(text, f.finance.email) {
		t.Fatal("查看全组织不应把团队级导出扩展到全组织")
	}
	monthlyAssertError(t, h.do(http.MethodPut, path+"/entries/"+f.peer.id, f.finance.session, map[string]any{"option_id": "gateway", "revision": 0, "reason": "Outside granted team."}), 403, "monthly_forbidden")
	h.ok(http.MethodPut, path+"/entries/"+f.worker.id, f.finance.session, map[string]any{"option_id": "reimbursement", "revision": 0, "reason": "Scoped correction."})
	for _, route := range []string{path, path + "/entries", path + "/export?kind=choices&locale=en"} {
		got := h.do(http.MethodGet, route, f.outsider.session, nil)
		if got.status != 403 && got.status != 404 {
			t.Fatalf("另一组织不得读取表单: %s", got.describe())
		}
		if strings.Contains(got.text(), f.worker.email) {
			t.Fatal("拒绝响应泄露其他组织身份")
		}
	}
	monthlyAssertError(t, h.do(http.MethodPut, rolePath+"/members", f.finance.session, map[string]any{"organization_id": f.org, "user_ids": []string{f.worker.id}, "revision": role["revision"]}), 403, "monthly_forbidden")
	cleared := h.ok(http.MethodPut, rolePath+"/members", f.admin, map[string]any{"organization_id": f.org, "user_ids": []string{}, "revision": role["revision"]}).json()["role"].(map[string]any)
	if members, _ := cleared["user_ids"].([]any); len(members) != 0 {
		t.Fatalf("显式空数组没有清空角色成员: %#v", cleared)
	}
	monthlyAssertError(t, h.do(http.MethodGet, path+"/export?kind=choices&locale=en", f.finance.session, nil), 403, "monthly_forbidden")
	oldExport := h.do(http.MethodGet, "/monthly-exports/"+exportID+"?locale=en", f.finance.session, nil)
	if oldExport.status != 403 && oldExport.status != 404 {
		t.Fatalf("撤销授权后仍能下载历史敏感报表: %s", oldExport.describe())
	}
	h.ok(http.MethodDelete, rolePath+"?organization_id="+f.org+"&revision="+strconv.FormatInt(int64(cleared["revision"].(float64)), 10), f.admin, nil)
}

// TestMonthlyFormsUsageArchive 验证月度用量导出来自真实调用账单、零用量员工保留及旧导出快照不被补录覆盖。
// 前置隔离 PostgreSQL、可控上游和已发布历史期；只发本地模拟请求，harness 清理身份、账单与导出。
func TestMonthlyFormsUsageArchive(t *testing.T) {
	f := newMonthlyFixture(t)
	h := f.h
	h.setUserBudget(t, f.admin, f.worker.id, 100)
	input := monthlyFormBody(f.org, true)
	now := time.Now().UTC().Truncate(time.Second)
	input["closes_at"] = now.Add(-2 * time.Hour).Format(time.RFC3339)
	input["period_start"] = now.Add(-time.Hour).Format(time.RFC3339)
	input["period_end"] = now.AddDate(0, 1, 0).Format(time.RFC3339)
	id, _ := monthlyCreatePublished(t, f, input)
	key := h.keyFor(t, f.worker.session, f.team, "monthly-report-key")
	h.ok(http.MethodPost, "/v1/chat/completions", key, map[string]any{
		"model": "monthly-forms-chat", "messages": []any{map[string]any{"role": "user", "content": "Verify monthly usage reporting."}}, "max_tokens": 8,
	})
	h.flushSpend()
	path := "/monthly-forms/" + id
	exported := h.ok(http.MethodGet, path+"/export?kind=usage&locale=en", f.admin, nil)
	text := monthlyWorkbookText(t, exported.body)
	seen := map[string]bool{}
	for _, row := range monthlyWorkbookData(t, exported.body) {
		email := row["Email"]
		seen[email] = true
		requests, prompt, completion, cost := "0", "0", "0", 0.0
		if email == f.worker.email {
			requests, prompt, completion, cost = "1", "11", "5", expectedCost()
		}
		actualCost, err := strconv.ParseFloat(row["Recorded usage cost (USD)"], 64)
		if row["Requests"] != requests || row["Input tokens"] != prompt || row["Output tokens"] != completion || err != nil || !nearlyEqual(actualCost, cost) {
			t.Fatalf("员工 %s 的请求数、token或实际账单费用不符: %#v", email, row)
		}
		if row["Selected plan amount (USD)"] != "1000" {
			t.Fatalf("方案金额应与实际消费单独列出: %#v", row)
		}
	}
	if !seen[f.worker.email] || !seen[f.silent.email] || seen[f.outsider.email] {
		t.Fatal("用量工作簿必须含真实调用及零用量员工，且不能泄露其他组织")
	}
	exportID := exported.headers.Get("X-Export-ID")
	if exportID == "" {
		t.Fatal("用量报表未提供快照 ID")
	}
	h.ok(http.MethodPut, path+"/entries/"+f.worker.id, f.admin, map[string]any{"option_id": "reimbursement", "revision": 0, "reason": "Reconcile employee selection."})
	old := h.ok(http.MethodGet, "/monthly-exports/"+exportID+"?locale=en", f.admin, nil)
	if monthlyWorkbookText(t, old.body) != text {
		t.Fatal("补录覆盖了已经导出的历史用量快照")
	}
	fresh := h.ok(http.MethodGet, path+"/export?kind=usage&locale=en", f.admin, nil)
	if fresh.headers.Get("X-Export-Version") == exported.headers.Get("X-Export-Version") || fresh.headers.Get("X-Export-ID") == exportID {
		t.Fatal("补录后的新报表没有独立版本")
	}
	if !strings.Contains(monthlyWorkbookText(t, fresh.body), "工具报销") {
		t.Fatal("新报表没有包含补录后的原始选项名称")
	}
}

// TestMonthlyFormsRejectInvalidContract 验证错误字段、非法时间和未知动作不会静默保存成宽松权限。
// 使用真实路由和数据库；失败后继续读取原表单核对无部分写入，所有资源由 harness 清理。
func TestMonthlyFormsRejectInvalidContract(t *testing.T) {
	f := newMonthlyFixture(t)
	invalid := monthlyFormBody(f.org, false)
	invalid["default_option_id"] = "missing"
	r := f.h.do(http.MethodPost, "/monthly-forms", f.admin, invalid)
	if r.status != 400 || !strings.Contains(r.text(), "default_option_id") {
		t.Fatalf("不存在的默认选项应明确说明字段: %s", r.describe())
	}
	invalid = monthlyFormBody(f.org, false)
	invalid["timezone"] = "Missing/Zone"
	r = f.h.do(http.MethodPost, "/monthly-forms", f.admin, invalid)
	if r.status != 400 || !strings.Contains(r.text(), "timezone") {
		t.Fatalf("非法时区应明确说明字段: %s", r.describe())
	}
	r = f.h.do(http.MethodPost, "/monthly-roles", f.admin, map[string]any{"organization_id": f.org, "name": "Invalid platform role", "grants": []any{map[string]any{"action": "user.write", "team_ids": []string{}}}})
	if r.status != 400 {
		t.Fatalf("自定义角色不能声明平台权限: %s", r.describe())
	}
	r = f.h.do(http.MethodPost, "/monthly-forms", f.worker.session, monthlyFormBody(f.org, false))
	monthlyAssertError(t, r, 403, "monthly_forbidden")
}

// TestMonthlyReviewCollections 用私有库验证收集中代改和本人重填、截止后更正、重复保存保护和筛选导出范围，harness 回收全部记录。
func TestMonthlyReviewCollections(t *testing.T) {
	f := newMonthlyFixture(t)
	b := monthlyFormBody(f.org, false)
	b["studio"] = true
	b["team_ids"] = []string{f.team}
	b["user_ids"] = []string{f.worker.id, f.silent.id}
	id, _ := monthlyCreatePublished(t, f, b)
	path := "/monthly-forms/" + id
	h := f.h
	url := path + "/entries/" + f.worker.id
	payload := map[string]any{"option_id": "gateway", "reason": "correction", "revision": 0}
	monthlyAssertError(t, h.do("PUT", url, f.silent.session, payload), 403, "monthly_forbidden")
	// 填写中只导出一位员工，验证 XLSX 本体也没有带出同团队的另一位及未生效的默认选择。
	filter := map[string]any{"user_ids": []string{f.worker.id}}
	text := monthlyWorkbookText(t, h.ok("POST", path+"/export?kind=choices&locale=en", f.admin, filter).body)
	if !strings.Contains(text, f.worker.email) || strings.Contains(text, f.silent.email) || strings.Contains(text, "Company gateway") || !strings.Contains(text, "No response") {
		t.Fatal("筛选导出错误包含其他员工或把未提交的默认项计入答卷")
	}
	h.ok("PUT", url, f.admin, payload)
	monthlyAssertError(t, h.do("PUT", path+"/response", f.worker.session, map[string]any{"option_id": "reimbursement", "revision": 0}), 409, "monthly_conflict")
	reply := h.ok("PUT", path+"/response", f.worker.session, map[string]any{"option_id": "reimbursement", "revision": 1}).json()["entry"].(map[string]any)
	if reply["source"] != "self" || reply["option_id"] != "reimbursement" {
		t.Fatalf("代改后员工未能重新选择: %#v", reply)
	}
	h.ok("POST", path+"/lifecycle", f.admin, map[string]any{"action": "close", "reason": "review", "revision": 2})
	payload["revision"] = 2
	h.ok("PUT", url, f.admin, payload)
	payload["revision"] = 3
	if h.do("PUT", url, f.admin, payload).status != 409 {
		t.Fatal("相同选项不应重置核对")
	}
	payload["option_id"] = "reimbursement"
	h.ok("PUT", url, f.admin, payload)
	export := path + "/export?kind=choices"
	for _, test := range []struct {
		ids  []string
		code int
	}{{nil, 400}, {[]string{}, 400}, {[]string{f.worker.id, f.worker.id}, 400}, {[]string{f.worker.id, f.peer.id}, 403}, {[]string{f.worker.id}, 200}} {
		if r := h.do("POST", export, f.admin, map[string]any{"user_ids": test.ids}); r.status != test.code {
			t.Fatalf("筛选导出范围 %v 得到 %d 应为 %d", test.ids, r.status, test.code)
		}
	}
	if h.do("POST", export, f.worker.session, map[string]any{"user_ids": []string{f.worker.id}}).status != 403 {
		t.Fatal("本人填报权限不能替代财务导出")
	}
}

// TestMonthlyReviewUnanswered 通过真实路由验证问卷需设默认项，未填不算提交且不产生额度，样本由隔离库统一清理。
func TestMonthlyReviewUnanswered(t *testing.T) {
	f := newMonthlyFixture(t)
	body := monthlyFormBody(f.org, true)
	body["studio"] = true
	body["team_ids"] = []string{f.team}
	body["user_ids"] = []string{f.worker.id}
	body["default_option_id"] = ""
	draft := f.h.ok("POST", "/monthly-forms", f.admin, body).json()["form"].(map[string]any)
	resp := f.h.do("POST", "/monthly-forms/"+strField(draft, "id")+"/publish", f.admin, map[string]any{"revision": draft["revision"]})
	if resp.status != 400 || !strings.Contains(resp.text(), "default_option_id") {
		t.Fatalf("无默认项的问卷不得发布: %s", resp.describe())
	}
	body["default_option_id"] = "gateway"
	id, _ := monthlyCreatePublished(t, f, body)
	path := "/cycle-studio?organization_id=" + f.org
	out := f.h.ok("GET", path, f.admin, nil).json()
	row := listField(out, "rows")[0]
	if row["state"] != "archived" || row["option"] != "gateway" || row["source"] != "unfilled" || len(listField(out, "history")) != 0 {
		t.Fatal("问卷默认答案、未填标记或发放记录异常")
	}
	f.h.ok("PUT", "/monthly-forms/"+id+"/entries/"+f.worker.id, f.admin, map[string]any{"option_id": "gateway", "reason": "correction", "revision": 0})
	newRow := listField(f.h.ok("GET", path, f.admin, nil).json(), "rows")[0]
	if newRow["state"] != "archived" || newRow["source"] != "supplement" {
		t.Fatal("补录独立问卷不得触发审批")
	}
}

// TestMonthlyNavigationScope 从真实组织和会话读取侧栏，核对授权下发、回收、名单隔离、参数错误和缓存策略。
// 使用私有 schema 的财务员工和两组织管理员，与旧版完整上下文比较，结束时由回归夹具销毁全部记录。
func TestMonthlyNavigationScope(t *testing.T) {
	f := newMonthlyFixture(t)
	h := f.h
	const path = "/monthly-forms/context?view=navigation"
	// 读取一个用户的侧栏，所有组织都只能返回授权字段，禁止附带候选人和团队目录。
	read := func(session string) []map[string]any {
		t.Helper()
		r := h.ok(http.MethodGet, path, session, nil)
		if r.headers.Get("Cache-Control") != "private, no-store" || strings.Contains(r.text(), `"members"`) || strings.Contains(r.text(), `"teams"`) {
			t.Fatalf("导航请求不应返回名单或被共享缓存: %s", r.describe())
		}
		return listField(r.json(), "organizations")
	}
	if len(read(f.admin)) != 2 {
		t.Fatal("管理员导航缺失组织")
	}
	if rows := read(f.finance.session); len(rows) != 1 || rows[0]["id"] != f.org || len(listField(rows[0], "grants")) != 0 {
		t.Fatal("普通账号导航出现其他组织或额外授权")
	}
	role := h.ok(http.MethodPost, "/monthly-roles", f.admin, map[string]any{
		"organization_id": f.org, "name": "Plan operators", "grants": []any{map[string]any{"action": "form.write", "team_ids": []string{f.team}}},
	}).json()["role"].(map[string]any)
	binding := "/monthly-roles/" + strField(role, "id") + "/members"
	assigned := h.ok(http.MethodPut, binding, f.admin, map[string]any{"organization_id": f.org, "user_ids": []string{f.finance.id}, "revision": role["revision"]}).json()["role"].(map[string]any)
	perms := listField(read(f.finance.session)[0], "grants")
	if len(perms) != 1 || perms[0]["action"] != "form.write" || !reflect.DeepEqual(perms[0]["team_ids"], []any{f.team}) {
		t.Fatalf("侧栏未保留团队授权边界: %+v", perms)
	}
	full := listField(h.ok(http.MethodGet, "/monthly-forms/context", f.finance.session, nil).json(), "organizations")[0]
	if len(listField(full, "members")) == 0 || len(listField(full, "teams")) != 1 {
		t.Fatal("旧版上下文仍应返回授权团队和建表名单")
	}
	h.ok(http.MethodPut, binding, f.admin, map[string]any{"organization_id": f.org, "user_ids": []string{}, "revision": assigned["revision"]})
	if len(listField(read(f.finance.session)[0], "grants")) != 0 {
		t.Fatal("收回成员后导航仍有权限")
	}
	for _, suffix := range []string{"bad", "&view=navigation"} {
		monthlyAssertError(t, h.do(http.MethodGet, path+suffix, f.admin, nil), http.StatusBadRequest, "monthly_invalid")
	}
}

// TestMonthlySurveyDefaultRepair 构造已有答卷、缺少默认项的旧问卷。经真实接口检查权限、非法输入、
// 重复提交、持久化和答卷来源，只有历史数据前置模拟旧版，全部测试记录由私有库清理。
func TestMonthlySurveyDefaultRepair(t *testing.T) {
	f := newMonthlyFixture(t)
	b := monthlyFormBody(f.org, false)
	b["studio"] = true
	b["team_ids"] = []string{f.team}
	id, form := monthlyCreatePublished(t, f, b)
	h := f.h
	base := "/monthly-forms/" + id
	h.ok("PUT", base+"/response", f.worker.session, map[string]any{"option_id": "reimbursement", "revision": 0})
	if _, err := h.db.Engine.Exec("UPDATE monthly_forms SET default_option_id='' WHERE id=? AND organization_id=?", id, f.org); err != nil {
		t.Fatal(err)
	}
	path := base + "/lifecycle"
	in := map[string]any{"action": "set_default", "revision": form["revision"], "reason": "Apply an explicit fallback", "default_option_id": "missing"}
	monthlyAssertError(t, h.do("POST", path, f.worker.session, in), 403, "monthly_forbidden")
	monthlyAssertError(t, h.do("POST", path, f.admin, in), 400, "monthly_invalid")
	in["default_option_id"] = "gateway"
	changed := h.ok("POST", path, f.admin, in).json()["form"].(map[string]any)
	if changed["default_option_id"] != "gateway" {
		t.Fatal("旧问卷未保存默认选项")
	}
	monthlyAssertError(t, h.do("POST", path, f.admin, in), 409, "monthly_conflict")
	in["revision"] = changed["revision"]
	in["default_option_id"] = "reimbursement"
	monthlyAssertError(t, h.do("POST", path, f.admin, in), 409, "monthly_conflict")
	rows := monthlyEntries(t, f, id, f.admin)
	own := monthlyFindEntry(t, rows, f.worker.id)
	other := monthlyFindEntry(t, rows, f.silent.id)
	if own["source"] != "self" || own["effective_option_id"] != "reimbursement" || other["source"] != "unfilled" || other["effective_option_id"] != "gateway" || other["option_id"] != "" {
		t.Fatal("补设默认项不应改写本人答卷或把空白计为已提交")
	}
}
