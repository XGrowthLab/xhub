package regression

import (
	"fmt"
	"strings"
	"testing"
)

// TestMonthlyFormsStudioBatch120 在私有数据库验证 80+40 人自动发放，恢复两名成员的原团队后自动重试，执行器反复运行不得重发。测试结束由 harness 清除整个 schema。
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
	// 发布后转出的两人到期先暂停，恢复人员后自动重试。历史行原地更新，已生效的其他成员不重复发放。
	tick := func(at string, expected int, want float64, zeros int) {
		t.Helper()
		f.setTime(at)
		for i := 0; i < 2; i++ {
			if err := h.db.ReconcileManagedBudgetCycles(t.Context(), f.now()); err != nil {
				t.Fatal(err)
			}
		}
		paid := map[string]bool{}
		zero := 0
		sum := float64(0)
		history := view("history")
		if len(history) != 120 {
			t.Fatalf("回执数量不符 %d", len(history))
		}
		for _, d := range history {
			user := strField(d, "user")
			if d["state"] == "failed" {
				continue
			}
			if d["state"] != "applied" || paid[user] {
				t.Fatalf("重复或错误发放 %v", d)
			}
			paid[user] = true
			sum += d["amount"].(float64)
			if d["amount"] == float64(0) {
				zero++
			}
		}
		if len(paid) != expected || sum != want || zero != zeros {
			t.Fatalf("实发 %d 人 %g 美元，零额 %d 人", len(paid), sum, zero)
		}
	}
	tick("2027-02-15T00:01:00Z", 118, 68400, 18)
	for _, email := range emails[118:] {
		h.ok("POST", "/team/member_add", f.admin, map[string]any{"team_id": f.peerTeam, "user_email": email, "password": "temporary-test-password", "role": "user"})
	}
	tick("2027-02-15T00:01:10Z", 120, 69000, 18)
}

// TestMonthlyFormsStudioArchiveAndAccess 通过只收集表单验证不开放归档审批、过期授权、授权团队、跨组织拒绝、下载差异与无额度副作用；由私有 schema 回收。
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
	// post 发送本组织的带回执指令，建立隔离审批模板用于非法关联测试。
	post := func(session, act string, data map[string]any) string {
		t.Helper()
		data["action"], data["receipt"], data["organization_id"] = act, "archive-"+act, f.org
		return strField(h.ok("POST", "/cycle-studio", session, data).json(), "id")
	}
	template := post(f.admin, "template", map[string]any{"name": "Review", "kind": "flow", "spec": map[string]any{"steps": []any{map[string]any{"name": "Collection check", "mode": "single", "reviewers": []string{f.finance.id}}}}})
	for _, kind := range []string{"archive", "batch", "change", "increase"} {
		if r := h.do("POST", "/cycle-studio", f.admin, map[string]any{"organization_id": f.org, "action": "link", "kind": kind, "form": id, "template": template, "receipt": "invalid-" + kind}); r.status != 400 {
			t.Fatalf("独立问卷不应允许 %s 审批，实际 %s", kind, r.describe())
		}
	}
	if r := h.do("POST", "/cycle-studio", f.admin, map[string]any{"organization_id": f.org, "action": "submit", "kind": "archive", "form": id, "team": f.team, "receipt": "illegal-archive", "reason": "survey"}); r.status != 400 {
		t.Fatalf("允许归档送审 %s", r.describe())
	}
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
