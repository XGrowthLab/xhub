package regression

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"
)

// TestReconciliationRunPagesHTTP 验证真实管理员分页、来源游标隔离、纳秒排序及详情完整性；隔离PG通过harness清理。
func TestReconciliationRunPagesHTTP(t *testing.T) {
	h := newHarness(t)
	admin := h.adminSession()
	owner := h.provision(t, admin, "page-owner").key
	for i := 0; i < 105; i++ {
		id := fmt.Sprintf("page-%03d", i)
		run := map[string]any{"id": id, "source_id": "s", "created_at": time.Date(2026, 12, 2, 0, 0, 0, i, time.UTC).Format(time.RFC3339Nano), "from": "2026-12-01", "to": "2026-12-02", "findings": []any{map[string]any{"id": "complete-evidence", "model": "fixture"}}, "totals": map[string]any{"xhub_usd": "0.000001"}}
		raw, _ := json.Marshal(run)
		if err := h.store.PutKV("reconciliation_run", id, string(raw)); err != nil {
			t.Fatal(err)
		}
	}
	if reply := h.do("GET", "/reconciliation/runs?source_id=s", owner, nil); reply.status != 403 {
		t.Fatal("普通key读取了摘要", reply.describe())
	}
	first := h.ok("GET", "/reconciliation/runs?source_id=s", admin, nil).json()
	data := first["data"].([]any)
	if len(data) != 50 || data[0].(map[string]any)["id"] != "page-104" || first["next_cursor"] == nil {
		t.Fatal("默认页或真实纳秒排序错误", len(data))
	}
	if strings.Contains(h.ok("GET", "/reconciliation/runs?source_id=s", admin, nil).text(), "findings") {
		t.Fatal("列表携带完整证据")
	}
	cursor := url.QueryEscape(first["next_cursor"].(string))
	if reply := h.do("GET", "/reconciliation/runs?source_id=other&cursor="+cursor, admin, nil); reply.status != 400 {
		t.Fatal("游标未绑定来源", reply.describe())
	}
	for _, query := range []string{"limit=0", "limit=101", "limit=x", "cursor=invalid"} {
		if reply := h.do("GET", "/reconciliation/runs?"+query, admin, nil); reply.status != 400 {
			t.Fatal("非法分页应400", query, reply.describe())
		}
	}
	second := h.ok("GET", "/reconciliation/runs?source_id=s&cursor="+cursor, admin, nil).json()
	third := h.ok("GET", "/reconciliation/runs?source_id=s&cursor="+url.QueryEscape(second["next_cursor"].(string)), admin, nil).json()
	if len(second["data"].([]any)) != 50 || len(third["data"].([]any)) != 5 || third["next_cursor"] != nil {
		t.Fatal("分页遗漏或重复")
	}
	detail := h.ok("GET", "/reconciliation/runs/page-000", admin, nil).json()
	if len(detail["findings"].([]any)) != 1 {
		t.Fatal("详情证据被摘要替代")
	}
	if err := h.store.PutKV("reconciliation_run", "bad", `{"id":"bad","source_id":"s","created_at":"bad"}`); err != nil {
		t.Fatal(err)
	}
	if reply := h.do("GET", "/reconciliation/runs?source_id=s", admin, nil); reply.status != 500 || !strings.Contains(reply.text(), "reconciliation_storage") {
		t.Fatal("坏元数据不得假装历史完整", reply.describe())
	}
	if reply := h.do("GET", "/reconciliation/runs?source_id=other", admin, nil); reply.status != 200 {
		t.Fatal("别的已知来源受坏行影响", reply.describe())
	}
}

// TestReconciliationIndexUnavailableKeepsInference 验证升级未就绪时对账明确500、普通推理仍真实成功。
// 使用隔离模型和本地供应商，资金及测试schema由harness清理，绝不借用外部凭据。
func TestReconciliationIndexUnavailableKeepsInference(t *testing.T) {
	upstream := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, map[string]any{"id": "msg_index", "type": "message", "role": "assistant", "model": "fixture", "stop_reason": "end_turn", "content": []any{map[string]any{"type": "text", "text": "Hello."}}, "usage": map[string]any{"input_tokens": 10, "output_tokens": 2}})
	})
	h, owner, admin, _ := historyHarness(t, "messages", upstream)
	if _, err := h.store.DB.Exec(`UPDATE reconciliation_run_index_version SET ready=false`); err != nil {
		t.Fatal(err)
	}
	if reply := h.do("GET", "/reconciliation/runs", admin, nil); reply.status != 500 || !strings.Contains(reply.text(), "reconciliation_storage") {
		t.Fatal("未完成升级应明确失败", reply.describe())
	}
	reply := h.ok("POST", "/v1/messages", owner.key, map[string]any{"model": "history-model", "max_tokens": 2, "messages": []any{map[string]any{"role": "user", "content": "Verify inference during reconciliation maintenance."}}})
	if reply.json()["type"] != "message" {
		t.Fatal("摘要维护破坏正常推理", reply.describe())
	}
	h.flushSpend()
}
