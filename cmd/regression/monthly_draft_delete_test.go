package regression

import "testing"

// TestMonthlyDeleteDraft 在独立组织通过真实 HTTP 删除一份问卷，保护已发布方案，验证无权、过期、重复请求和审计。
// 表单、账号与审计均由 harness 私有 schema 随例回收。
func TestMonthlyDeleteDraft(t *testing.T) {
	f := newMonthlyFixture(t)
	h := f.h
	body := monthlyFormBody(f.org, false)
	body["studio"] = true
	draft := h.ok("POST", "/monthly-forms", f.admin, body).json()["form"].(map[string]any)
	id := strField(draft, "id")
	live, pub := monthlyCreatePublished(t, f, body)
	path := "/monthly-forms/" + id + "/lifecycle"
	req := map[string]any{"action": "delete_draft", "revision": draft["revision"]}
	monthlyAssertError(t, h.do("POST", path, f.admin, map[string]any{"action": "delete_draft"}), 400, "monthly_invalid")
	monthlyAssertError(t, h.do("POST", path, f.admin, map[string]any{"action": "delete_draft", "revision": 8}), 409, "monthly_conflict")
	monthlyAssertError(t, h.do("POST", path, f.worker.session, req), 403, "monthly_forbidden")
	monthlyAssertError(t, h.do("POST", "/monthly-forms/"+live+"/lifecycle", f.admin, map[string]any{"action": "delete_draft", "revision": pub["revision"]}), 409, "monthly_conflict")
	got := h.ok("POST", path, f.admin, req).json()
	if got["deleted_id"] != id || len(got) != 1 {
		t.Fatalf("删除回执出错 %v", got)
	}
	monthlyAssertError(t, h.do("POST", path, f.admin, req), 404, "monthly_not_found")
	monthlyAssertError(t, h.do("GET", "/monthly-forms/"+id, f.admin, nil), 404, "monthly_not_found")
	if v := h.ok("GET", "/monthly-forms/"+live, f.admin, nil).json()["form"].(map[string]any); v["status"] != "published" {
		t.Fatal("误改同名的发布方案")
	}
	if n, err := h.db.Engine.Table("audit_logs").Where("object_id=? AND action=?", id, "monthly.form.delete_draft").Count(); err != nil || n != 1 {
		t.Fatalf("应只产生一次删除审计 %d %v", n, err)
	}
}
