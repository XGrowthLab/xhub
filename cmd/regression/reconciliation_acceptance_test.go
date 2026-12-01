package regression

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/gateway/reconciliation"
)

// TestReconciliationCurrencyHTTP 验证真实已入账请求与同数字CNY账单不会误标美元相等，原币证据可导出。
// 后台、用量数据库和响应关联均真实；测试使用本地上游并由harness清理schema，不改客户数据。
func TestReconciliationCurrencyHTTP(t *testing.T) {
	h, owner, admin, _ := historyHarness(t, "messages", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Client-Request-ID", "currency-call")
		historyMessagesReply(w, []any{map[string]any{"type": "text", "text": "Hello."}}, false)
	}))
	h.ok("POST", "/v1/messages", owner.key, map[string]any{"model": "history-model", "max_tokens": 8, "messages": []any{map[string]any{"role": "user", "content": "Verify currency evidence."}}})
	h.flushSpend()
	source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Currency fixture", "platform": "sub2api", "account_id": "7", "supplier_ids": []string{"history-credential"}, "timezone": "UTC"}).json()
	id := source["id"].(string)
	now := time.Now().UTC()
	row := map[string]any{"id": 1, "user_id": 7, "request_id": "client:currency-call", "created_at": now.Format(time.RFC3339Nano), "model": "fixture", "actual_cost": "0.001", "total_cost": "0.001", "currency": "CNY"}
	body := map[string]any{"from": now.Format("2006-01-02"), "to": now.Format("2006-01-02"), "records": []any{row}}
	run := h.ok("POST", "/reconciliation/sources/"+id+"/runs", admin, body).json()
	finding := run["findings"].([]any)[0].(map[string]any)
	if run["matched_count"] != float64(1) || finding["status"] != "unsupported" || !strings.Contains(strings.Join(anyStrings(finding["reasons"]), ","), "unsupported_currency") {
		t.Fatalf("外币与真实账单核对错误: %+v", run)
	}
	totals := run["totals"].(map[string]any)
	if totals["supplier_usd"] != "0" || totals["difference_usd"] != "0" || totals["unknown_amounts"] != float64(1) || finding["difference"] != nil {
		t.Fatalf("外币制造了美元差额: %+v", run)
	}
	exported := h.ok("GET", "/reconciliation/runs/"+run["id"].(string)+"/export", admin, nil)
	if !strings.Contains(exported.text(), `"currency":"CNY"`) || !strings.Contains(exported.text(), `"actual_cost":"0.001"`) {
		t.Fatal("导出丢失原币金额证据")
	}
	// 明确USD后仍可正常按平台金额核对；相同数值只是证据，不通过更新旧批次更改账目。
	row["currency"] = "USD"
	usd := h.ok("POST", "/reconciliation/sources/"+id+"/runs", admin, body).json()
	if usd["totals"].(map[string]any)["supplier_usd"] != "0.001" {
		t.Fatal("明确美元仍应入美元汇总")
	}
}

// anyStrings 将合成HTTP理由数组转为字符串，供失败信息断言；不读取或修改生产数据。
func anyStrings(value any) []string {
	out := []string{}
	for _, x := range value.([]any) {
		out = append(out, x.(string))
	}
	return out
}

// TestReconciliationDuplicatePagesHTTP 验证重复持久ID返回稳定502且不发布批次，异步任务可见重试，修复分页后成功。
// 本机HTTP服务提供两页合成数据，真实PG与队列状态由harness自动清理；不向外部网关写入。
func TestReconciliationDuplicatePagesHTTP(t *testing.T) {
	var good atomic.Bool
	now := time.Now().UTC()
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := 1
		if good.Load() && r.URL.Query().Get("page") == "2" {
			id = 2
		}
		writeJSON(w, map[string]any{"code": 0, "data": map[string]any{"items": []any{map[string]any{"id": id, "user_id": 7, "request_id": "same-request-reference", "created_at": now.Format(time.RFC3339Nano), "actual_cost": "0.001"}}, "total": 2}})
	}))
	defer up.Close()
	h := newHarness(t)
	admin := h.adminSession()
	h.ok("POST", "/credentials", admin, map[string]any{"credential_name": "pagination-fixture"})
	source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Pages", "platform": "sub2api", "account_id": "7", "supplier_ids": []string{"pagination-fixture"}, "timezone": "UTC", "base_url": up.URL, "credential": "fixture"}).json()
	id := source["id"].(string)
	body := map[string]any{"from": now.Format("2006-01-02"), "to": now.Format("2006-01-02")}
	failed := h.do("POST", "/reconciliation/sources/"+id+"/runs", admin, body)
	if failed.status != 502 || !strings.Contains(failed.text(), "reconciliation_collection_incomplete") {
		t.Fatalf("重复分页应明确失败: %s", failed.describe())
	}
	job := h.ok("POST", "/reconciliation/sources/"+id+"/jobs", admin, body).json()
	jobID := job["id"].(string)
	collector := reconciliation.Collector{Service: &reconciliation.Service{Store: h.store, Key: h.gw.Cfg.GeneralSettings.MasterKey, ReadLocal: func(context.Context, reconciliation.Source, time.Time, time.Time) ([]reconciliation.LocalRecord, error) {
		return nil, nil
	}}}
	if err := collector.Process(context.Background(), jobID); err != nil {
		t.Fatal(err)
	}
	state := h.ok("GET", "/reconciliation/jobs/"+jobID, admin, nil).json()
	if state["state"] != "retry_wait" || state["last_error"] != "reconciliation_collection_incomplete" || state["run_id"] != nil {
		t.Fatalf("不完整分页应明确等待重试: %+v", state)
	}
	if rows := h.ok("GET", "/reconciliation/runs?source_id="+id, admin, nil).json()["data"].([]any); len(rows) != 0 {
		t.Fatal("错误分页发布了完整批次")
	}
	h.ok("POST", "/reconciliation/jobs/"+jobID+"/cancel", admin, nil)
	good.Store(true)
	run := h.ok("POST", "/reconciliation/sources/"+id+"/runs", admin, body).json()
	if run["collection_complete"] != true || run["record_count"] != float64(2) {
		t.Fatalf("稳定不同ID的账单必须保留两笔，不以request_id去重: %+v", run)
	}
}

// TestReconciliationNewAPIDuplicateExportHTTP 验证NewAPI单次API导出不可区分事件被拒绝，文件重复导入仍幂等且明确限制。
// 使用真实后台、PG及本机上游；API失败不发布Run，文件不会改任何资金，harness结束删除全部测试数据。
func TestReconciliationNewAPIDuplicateExportHTTP(t *testing.T) {
	now := time.Now().UTC()
	first := map[string]any{"id": 1, "user_id": 7, "type": 2, "request_id": "same-original-reference", "created_at": now.Unix(), "quota": 7}
	second := map[string]any{"id": 2, "user_id": 7, "type": 2, "request_id": "same-original-reference", "created_at": now.Unix(), "quota": 7}
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/status" {
			writeJSON(w, map[string]any{"success": true, "data": map[string]any{"quota_per_unit": 500000}})
			return
		}
		enc := json.NewEncoder(w)
		_ = enc.Encode(first)
		_ = enc.Encode(second)
		_ = enc.Encode(map[string]any{"success": true, "data": map[string]any{"count": 2}})
	}))
	defer up.Close()
	h := newHarness(t)
	admin := h.adminSession()
	h.ok("POST", "/credentials", admin, map[string]any{"credential_name": "export-fixture"})
	src := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Export", "platform": "newapi", "account_id": "7", "supplier_ids": []string{"export-fixture"}, "timezone": "UTC", "base_url": up.URL, "credential": "fixture"}).json()
	id := src["id"].(string)
	body := map[string]any{"from": now.Format("2006-01-02"), "to": now.Format("2006-01-02")}
	failed := h.do("POST", "/reconciliation/sources/"+id+"/runs", admin, body)
	if failed.status != 502 || !strings.Contains(failed.text(), "reconciliation_collection_incomplete") {
		t.Fatalf("不可区分API导出必须失败: %s", failed.describe())
	}
	if rows := h.ok("GET", "/reconciliation/runs?source_id="+id, admin, nil).json()["data"].([]any); len(rows) != 0 {
		t.Fatal("重复API导出发布了批次")
	}
	body["quota_per_unit"], body["records"] = "500000", []any{first, second}
	run := h.ok("POST", "/reconciliation/sources/"+id+"/runs", admin, body).json()
	if run["collection_complete"] != false || !strings.Contains(strings.Join(anyStrings(run["limitations"]), ","), "import_event_deduplication") || len(run["findings"].([]any)) != 1 {
		t.Fatalf("文件去重必须公开唯一性限制: %+v", run)
	}
	body["records"] = []any{first}
	again := h.ok("POST", "/reconciliation/sources/"+id+"/runs", admin, body).json()
	if again["id"] != run["id"] {
		t.Fatal("重叠文件不能改变批次身份")
	}
}
