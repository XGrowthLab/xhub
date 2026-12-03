package regression

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/gateway"
	"github.com/sunqirui1987/xhub/internal/iam"
)

// resolutionFixture 创建真实推理账单和独立来源供人工处理接口测试，所有数据随私有 schema 清理。
// 返回持久化来源与批次，不依赖外部供应商凭据；响应头用于准确关联最终账单与上游证据。
func resolutionFixture(t *testing.T) (*harness, string, map[string]any, map[string]any) {
	t.Helper()
	h, owner, admin, _ := historyHarness(t, "messages", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Oneapi-Request-ID", "resolution-upstream")
		historyMessagesReply(w, []any{map[string]any{"type": "text", "text": "Review this bill."}}, false)
	}))
	h.ok("POST", "/v1/messages", owner.key, map[string]any{"model": "history-model", "max_tokens": 8, "messages": []any{map[string]any{"role": "user", "content": "Verify review evidence."}}})
	h.flushSpend()
	source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Review source", "platform": "newapi", "account_id": "7", "supplier_ids": []string{"history-credential"}, "timezone": "UTC", "base_url": "https://billing.example.invalid", "credential": "private-review-token"}).json()
	now := time.Now().UTC()
	run := h.ok("POST", "/reconciliation/sources/"+source["id"].(string)+"/runs", admin, map[string]any{"from": now.Format("2006-01-02"), "to": now.Format("2006-01-02"), "quota_per_unit": "500000", "records": []any{map[string]any{"request_id": "resolution-upstream", "user_id": 7, "type": 2, "created_at": now.Unix(), "model_name": "fixture", "quota": 100}}}).json()
	if run["matched_count"] != float64(1) {
		t.Fatalf("夹具必须形成真实关联: %+v", run)
	}
	return h, admin, source, run
}

// TestReconciliationResolutionHTTP 验证真实浏览器接口的追加处理、并发版本、冻结身份、分页、权限和重启读取。
// 操作前后批次与资金保持不变，检查每个成功事件都有审计，失败不制造事件；夹具回收全部私有数据。
func TestReconciliationResolutionHTTP(t *testing.T) {
	h, admin, source, run := resolutionFixture(t)
	h.store.DB.SetMaxOpenConns(1)
	ctx := context.Background()
	path := "/reconciliation/runs/" + run["id"].(string) + "/resolutions"
	finding := run["findings"].([]any)[0].(map[string]any)["id"].(string)
	request := map[string]any{"finding_id": finding, "action": "accept_difference", "reason": "Observed quota rounding", "category": "rounding", "expected_revision": 0}
	initial := h.ok("GET", path+"?finding_id="+finding, admin, nil).json()
	if initial["latest"] != nil || len(initial["data"].([]any)) != 0 {
		t.Fatal("新差异应无人工记录")
	}
	first := h.ok("POST", path, admin, request).json()
	if first["revision"] != float64(1) || first["state"] != "accepted" || first["category"] != "rounding" || first["actor"].(map[string]any)["id"] == "" || first["created_at"] == "" {
		t.Fatalf("处理身份与版本缺失: %+v", first)
	}
	if denied := h.do("POST", path, "", request); denied.status != 401 {
		t.Fatalf("未授权不能写处理历史: %s", denied.describe())
	}
	if bad := h.do("POST", path, admin, request); bad.status != 409 {
		t.Fatalf("过期版本必须冲突: %s", bad.describe())
	}
	request["expected_revision"], request["action"] = 1, "waiting_supplier"
	delete(request, "category")
	results := make(chan int, 2)
	var wait sync.WaitGroup
	for range 2 {
		wait.Add(1)
		go func() { defer wait.Done(); results <- h.do("POST", path, admin, request).status }()
	}
	wait.Wait()
	close(results)
	statuses := map[int]int{}
	for status := range results {
		statuses[status]++
	}
	if statuses[200] != 1 || statuses[409] != 1 {
		t.Fatalf("同版本仅一位管理员可追加: %+v", statuses)
	}
	request["expected_revision"], request["action"], request["reason"] = 2, "reopen", "Supplier clarified evidence"
	h.ok("POST", path, admin, request)
	page := h.ok("GET", path+"?finding_id="+finding+"&limit=2", admin, nil).json()
	if len(page["data"].([]any)) != 2 || page["next_before_revision"] != float64(2) || page["latest"].(map[string]any)["revision"] != float64(3) {
		t.Fatalf("倒序分页错误: %+v", page)
	}
	older := h.ok("GET", path+"?finding_id="+finding+"&before_revision=2&limit=2", admin, nil).json()
	if len(older["data"].([]any)) != 1 || older["next_before_revision"] != float64(0) {
		t.Fatalf("末页错误: %+v", older)
	}
	for _, query := range []string{"?limit=abc", "?finding_id=" + finding + "&limit=101", "?finding_id=" + finding + "&before_revision=-1"} {
		if got := h.do("GET", path+query, admin, nil); got.status != 400 {
			t.Fatalf("非法查询须拒绝: %s", got.describe())
		}
	}
	if got := h.do("GET", path+"?finding_id=unknown", admin, nil); got.status != 404 {
		t.Fatalf("未知差异应404: %s", got.describe())
	}
	read := h.ok("GET", "/reconciliation/runs/"+run["id"].(string), admin, nil).json()
	before, _ := json.Marshal(run)
	after, _ := json.Marshal(read)
	if string(before) != string(after) {
		t.Fatal("处理动作不能改原始批次")
	}
	rows, total, err := h.db.QueryAudit(ctx, iam.AuditFilter{ObjectID: finding}, 50, 0)
	if err != nil || total != 3 || len(rows) != 3 {
		t.Fatalf("成功事件必须恰好3条审计: %d %v", total, err)
	}
	for _, row := range rows {
		if row.ActorID == "" || row.ActorKind != "session" {
			t.Fatal("审计缺少管理员身份")
		}
	}
	// 删除来源不删除冻结批次和人工历史；新进程读取同一数据库仍可解释原账。
	h.ok("DELETE", "/reconciliation/sources/"+source["id"].(string), admin, nil)
	restarted := httptest.NewServer(gateway.New(h.gw.Cfg, h.store, h.db).Handler())
	defer restarted.Close()
	previous := h.server
	h.server = restarted
	defer func() { h.server = previous }()
	history := h.ok("GET", path+"?finding_id="+finding, admin, nil).json()
	if len(history["data"].([]any)) != 3 {
		t.Fatal("重启或删除来源不能丢失处理历史")
	}
}

// TestReconciliationAuditAtomicity 在真实数据库注入审计约束失败，确保来源、批次、任务、计划和人工意见全部回滚。
// 失败导出不得带附件头或成功正文，恢复后写入正常；全部约束及数据随测试 schema 清理，不访问外网。
func TestReconciliationAuditAtomicity(t *testing.T) {
	h, admin, source, run := resolutionFixture(t)
	h.store.DB.SetMaxOpenConns(1)
	id := source["id"].(string)
	path := "/reconciliation/runs/" + run["id"].(string)
	finding := run["findings"].([]any)[0].(map[string]any)["id"].(string)
	day := time.Now().UTC().Format("2006-01-02")
	if _, err := h.db.Engine.Exec(`ALTER TABLE audit_logs ADD CONSTRAINT reject_reconciliation_audit CHECK (action NOT LIKE 'reconciliation.%') NOT VALID`); err != nil {
		t.Fatal(err)
	}
	request := map[string]any{"finding_id": finding, "action": "accept_difference", "reason": "This must roll back", "expected_revision": 0}
	for _, op := range []struct {
		method, path string
		body         any
	}{
		{"POST", path + "/resolutions", request},
		{"GET", path + "/export", nil},
		{"DELETE", "/reconciliation/sources/" + id, nil},
		{"PUT", "/reconciliation/sources/" + id, map[string]any{"name": "Must not persist", "platform": "newapi", "account_id": "7", "supplier_ids": []string{"history-credential"}, "timezone": "UTC"}},
		{"POST", "/reconciliation/sources/" + id + "/jobs", map[string]any{"from": day, "to": day}},
		{"PUT", "/reconciliation/sources/" + id + "/schedule", map[string]any{"enabled": true, "hour": 2, "lookback_days": 3}},
		{"POST", "/reconciliation/sources/" + id + "/runs", map[string]any{"from": day, "to": day, "quota_per_unit": "500000", "records": []any{}}},
	} {
		got := h.do(op.method, op.path, admin, op.body)
		if got.status != 500 || !strings.Contains(got.text(), "reconciliation_storage") || got.header("Content-Disposition") != "" {
			t.Fatalf("审计失败不能返回业务成功/附件 %s %s: %s", op.method, op.path, got.describe())
		}
	}
	saved, err := h.store.GetKV("reconciliation_source", id)
	if err != nil || saved["name"] != source["name"] || saved["has_credential"] != true {
		t.Fatalf("来源变更应回滚: %+v %v", saved, err)
	}
	for _, kind := range []string{"reconciliation_resolution_event", "reconciliation_resolution_latest", "reconciliation_job", "reconciliation_schedule"} {
		rows, err := h.store.ListKV(kind)
		if err != nil || len(rows) != 0 {
			t.Fatalf("审计失败留下半写文档 %s: %d %v", kind, len(rows), err)
		}
	}
	runs := h.ok("GET", "/reconciliation/runs?source_id="+id, admin, nil).json()["data"].([]any)
	if len(runs) != 1 {
		t.Fatalf("失败导入不应留下新批次: %d", len(runs))
	}
	if _, err = h.db.Engine.Exec(`ALTER TABLE audit_logs DROP CONSTRAINT reject_reconciliation_audit`); err != nil {
		t.Fatal(err)
	}
	h.ok("POST", path+"/resolutions", admin, request)
	exported := h.ok("GET", path+"/export", admin, nil)
	if exported.header("Content-Disposition") == "" {
		t.Fatal("恢复后导出应正常")
	}
	rows, _, err := h.db.QueryAudit(context.Background(), iam.AuditFilter{ObjectID: run["id"].(string)}, 50, 0)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(rows)
	if strings.Contains(string(raw), "private-review-token") || strings.Contains(string(raw), "sealed_") {
		t.Fatal("审计不得泄漏访问凭据")
	}
}
