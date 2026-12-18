package regression

import (
	"fmt"
	"strings"
	"testing"
)

// TestMonthlyFormsStudioBatch120 在私有数据库执行评审稿的 80+40 人分批样例；先确认 115 人，再修复归属和核实默认项，执行器反复运行不得重发。测试结束由 harness 清除整个 schema。
func TestMonthlyFormsStudioBatch120(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	var ids, emails []string
	for n := 0; n < 120; n++ {
		team := f.team
		if n >= 80 {
			team = f.peerTeam
		}
		email := fmt.Sprintf("batch%d@v2.example.invalid", n)
		id := strField(h.ok("POST", "/user/new", f.admin, map[string]any{"user_email": email, "password": "temporary-test-password", "user_alias": fmt.Sprintf("Member %03d", n), "user_role": "internal_user", "team_id": team}).json(), "user_id")
		ids = append(ids, id)
		emails = append(emails, email)
	}
	input := f.input()
	input["user_ids"] = ids
	input["overrides"] = []any{}
	h.ok("PUT", "/budget-cycles", f.admin, input)
	seq := 0
	// post 通过管理会话发送动作；成功回执供下一步引用，不读取持久化表。
	post := func(action string, in map[string]any) map[string]any {
		t.Helper()
		seq++
		in["organization_id"] = f.org
		in["receipt"] = fmt.Sprintf("batch-%d", seq)
		in["action"] = action
		return h.ok("POST", "/cycle-studio", f.admin, in).json()
	}
	// view 读取本组织最新的实时验证状态和版本令牌，不缓存权限。
	view := func(key string) []map[string]any {
		t.Helper()
		return listField(h.ok("GET", "/cycle-studio?organization_id="+f.org, f.admin, nil).json(), key)
	}
	for i, team := range []string{f.team, f.peerTeam} {
		name, defaultID, amount, people := "Research", "A", 500, ids[:80]
		if i == 1 {
			name, defaultID, amount, people = "Ops", "C", 300, ids[80:]
		}
		options := []any{map[string]any{"id": "B", "label": "B", "amount_usd": amount}, map[string]any{"id": "C", "label": "C", "amount_usd": 0}}
		if i == 0 {
			options = append(options, map[string]any{"id": "A", "label": "A", "amount_usd": 1000})
		}
		plan := post("template", map[string]any{"kind": "plan", "name": name, "spec": map[string]any{"default": defaultID, "options": options}})
		b := monthlyFormBody(f.org, true)
		b["studio"], b["title"], b["team_ids"], b["user_ids"] = true, name, []string{team}, people
		b["opens_at"], b["closes_at"] = "2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z"
		b["period_start"], b["period_end"], b["month"] = "2027-02-15T00:00:00Z", "2027-03-15T00:00:00Z", "2027-02"
		form := h.ok("POST", "/monthly-forms", f.admin, b).json()["form"].(map[string]any)
		id := strField(form, "id")
		post("bind", map[string]any{"form": id, "template": plan["id"], "version": form["revision"]})
		h.ok("POST", "/monthly-forms/"+id+"/publish", f.admin, map[string]any{"revision": 2})
		for j, user := range people {
			if i == 0 && j >= 78 || i == 1 && j == 37 {
				continue
			}
			opt := "B"
			if i == 0 && j < 46 {
				opt = "A"
			}
			if i == 0 && j >= 70 || i == 1 && j >= 28 && j < 37 {
				opt = "C"
			}
			h.ok("PUT", "/monthly-forms/"+id+"/entries/"+user, f.admin, map[string]any{"option_id": opt, "revision": 0, "reason": "verified offline"})
		}
	}
	for _, id := range ids[118:] {
		h.ok("POST", "/team/member_delete", f.admin, map[string]any{"team_id": f.peerTeam, "user_id": id})
	}
	// selectTokens 按状态及来源筛选所有页的可操作行，严格核对数量。
	selectTokens := func(state string, filled int, n int) []string {
		t.Helper()
		tokens := []string{}
		for _, row := range view("rows") {
			if row["state"] != state || filled == 1 && row["source"] == "unfilled" || filled == 0 && row["source"] != "unfilled" {
				continue
			}
			tokens = append(tokens, strField(row, "token"))
		}
		if len(tokens) != n {
			t.Fatalf("%s 期望 %d 人，实际 %d", state, n, len(tokens))
		}
		return tokens
	}
	// execute 模拟同一批次预检、确认、定时执行与晚确认；校验按人员唯一的成功数、总额及零额。
	execute := func(tokens []string, n int, sum float64, zero int) {
		t.Helper()
		trial := post("preflight", map[string]any{"tokens": tokens, "reason": "batch checked"})
		post("confirm", map[string]any{"tokens": tokens, "reason": "batch checked", "previous": trial["id"]})
		f.setTime("2027-02-15T00:01:00Z")
		for i := 0; i < 2; i++ {
			if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
				t.Fatal(err)
			}
		}
		paid := map[string]bool{}
		var got float64
		z := 0
		for _, d := range view("history") {
			user := strField(d, "user")
			if d["state"] != "applied" || paid[user] {
				t.Fatalf("批次异常或重复 %v", d)
			}
			paid[user] = true
			amount := d["amount"].(float64)
			got += amount
			if amount == 0 {
				z++
			}
		}
		if len(paid) != n || got != sum || z != zero {
			t.Fatalf("实发 %d 人 %g 美元，零额 %d 人", len(paid), got, z)
		}
		t.Logf("已生效 %d 人 %g 美元，零额 %d 人", n, sum, zero)
	}
	selectTokens("blocked", -1, 2)
	selectTokens("warning", 0, 3)
	post("verify", map[string]any{"tokens": selectTokens("warning", 1, 115), "reason": "checked"})
	// 两名成员在生效前恢复至发布名单所在团队，未核对时仍须暂停。
	for _, email := range emails[118:] {
		h.ok("POST", "/team/member_add", f.admin, map[string]any{"team_id": f.peerTeam, "user_email": email, "password": "temporary-test-password", "role": "user"})
	}
	execute(selectTokens("ready", -1, 115), 115, 66400, 17)
	post("verify", map[string]any{"tokens": selectTokens("warning", -1, 5), "reason": "defaults and membership checked"})
	execute(selectTokens("waiting", -1, 5), 120, 69000, 18)
}

// TestMonthlyFormsStudioArchiveAndAccess 通过只收集表单验证归档审批、过期授权、授权团队、跨组织拒绝、下载差异与无额度副作用；由私有 schema 回收。
func TestMonthlyFormsStudioArchiveAndAccess(t *testing.T) {
	f := newCycleFixture(t)
	h := f.h
	b := monthlyFormBody(f.org, true)
	b["studio"] = true
	b["team_ids"] = []string{f.team}
	b["user_ids"] = []string{f.worker.id}
	b["opens_at"], b["closes_at"] = "2026-01-01T00:00:00Z", "2026-02-01T00:00:00Z"
	b["period_start"], b["period_end"], b["month"] = "2027-02-15T00:00:00Z", "2027-03-15T00:00:00Z", "2027-02"
	id, _ := monthlyCreatePublished(t, f.monthlyFixture, b)
	role := h.ok("POST", "/monthly-roles", f.admin, map[string]any{"organization_id": f.org, "name": "Reviewer", "grants": []any{map[string]any{"action": "model.read", "team_ids": []string{f.team}}, map[string]any{"action": "quota.review", "team_ids": []string{f.team}}}}).json()["role"].(map[string]any)
	path := "/monthly-roles/" + strField(role, "id") + "/members"
	h.ok("PUT", path, f.admin, map[string]any{"organization_id": f.org, "user_ids": []string{f.finance.id, f.peer.id}, "revision": role["revision"], "member_expiry": map[string]string{f.peer.id: "2020-01-01T00:00:00Z"}})
	url := "/cycle-studio?organization_id="
	if h.do("GET", url+f.foreignOrg, f.finance.session, nil).status != 403 {
		t.Fatal("跨组织读取未拦截")
	}
	if len(listField(h.ok("GET", url+f.org, f.peer.session, nil).json(), "resources")) != 0 {
		t.Fatal("授权到期后模型仍可见")
	}
	if r := listField(h.ok("GET", url+f.org, f.finance.session, nil).json(), "resources"); len(r) != 1 || r[0]["team"] != f.team {
		t.Fatalf("模型范围错误 %v", r)
	}
	// post 发送本组织的带回执指令，验证非审批人无法绕过归档审批。
	post := func(session, act string, data map[string]any) string {
		t.Helper()
		data["action"], data["receipt"], data["organization_id"] = act, "archive-"+act, f.org
		return strField(h.ok("POST", "/cycle-studio", session, data).json(), "id")
	}
	template := post(f.admin, "template", map[string]any{"name": "Review", "kind": "flow", "spec": map[string]any{"steps": []any{map[string]any{"name": "Collection check", "mode": "single", "reviewers": []string{f.finance.id}}}}})
	post(f.admin, "link", map[string]any{"form": id, "template": template, "kind": "archive"})
	// 已关联归档流程的问卷不允许再关联改选，也不允许管理员通过批量核对跳过审批。
	row := listField(h.ok("GET", url+f.org, f.admin, nil).json(), "rows")[0]
	if r := h.do("POST", "/cycle-studio", f.admin, map[string]any{"organization_id": f.org, "action": "link", "kind": "change", "receipt": "archive-wrong-kind", "template": template, "form": id}); r.status != 400 {
		t.Fatalf("问卷不应接受改选审批，实际状态 %d", r.status)
	}
	if r := h.do("POST", "/cycle-studio", f.admin, map[string]any{"organization_id": f.org, "action": "verify", "receipt": "archive-bypass", "tokens": []string{strField(row, "token")}, "reason": "manual"}); r.status != 409 {
		t.Fatalf("归档审批被直接核对绕过，实际状态 %d", r.status)
	}
	req := post(f.admin, "submit", map[string]any{"kind": "archive", "form": id, "team": f.team, "reason": "collect only"})
	post(f.finance.session, "approve", map[string]any{"id": req, "version": 1, "reason": "approved"})
	after := h.ok("GET", url+f.org, f.admin, nil).json()
	if listField(after, "rows")[0]["state"] != "archived" || len(listField(after, "history")) != 0 || len(f.periods(f.admin)) != 0 {
		t.Fatal("收集归档错误影响了额度")
	}
	for _, label := range []string{"First export", "Unchanged", "Changed"} {
		p := "/monthly-forms/" + id
		if label == "Changed" {
			h.ok("PUT", p+"/entries/"+f.worker.id, f.admin, map[string]any{"option_id": "gateway", "reason": "repair", "revision": 0})
		}
		text := monthlyWorkbookText(t, h.ok("GET", p+"/export?kind=choices&locale=en", f.admin, nil).body)
		if !strings.Contains(text, label) || !strings.Contains(text, "Original response") {
			t.Fatalf("导出缺少差异或原始选项 %s", label)
		}
	}
}
