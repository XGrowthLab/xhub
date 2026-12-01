package regression

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/gateway"
)

// TestReconciliationImportHTTP 验证真实 Messages 用量与上游账单的关联、金额、幂等、权限及重启读取。
// 使用独立 PostgreSQL schema 和本地合成上游；结束自动删除 schema、模型、账单来源及所有批次，无生产依赖。
func TestReconciliationImportHTTP(t *testing.T) {
	upstream := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Oneapi-Request-Id", "fixture-upstream-id")
		writeJSON(w, map[string]any{"id": "msg_fixture", "type": "message", "role": "assistant", "model": "fixture", "stop_reason": "end_turn", "content": []any{map[string]any{"type": "text", "text": "Hello."}}, "usage": map[string]any{"input_tokens": 20000, "output_tokens": 8, "cache_read_input_tokens": 60000, "cache_creation_input_tokens": 20000, "cache_creation": map[string]any{"ephemeral_5m_input_tokens": 12000, "ephemeral_1h_input_tokens": 8000}}})
	})
	h, owner, admin, modelID := historyHarness(t, "messages", upstream)
	h.ok("POST", "/model/update", admin, map[string]any{"id": modelID, "litellm_params": map[string]any{"pricing_rules_v2": []any{haikuPriceRule(0, 100000, [5]float64{.1, .5, .01, .125, .2}), haikuPriceRule(100001, 1000000, [5]float64{.5, 2.5, .05, .625, 1})}}})
	reply := h.ok("POST", "/v1/messages", owner.key, map[string]any{"model": "history-model", "max_tokens": 8, "messages": []any{map[string]any{"role": "user", "content": "Verify reconciliation."}}})
	h.flushSpend()
	before := h.moneyOf(t, owner)
	// 复现历史目录允许 id/name 分离的持久化记录；管理创建入口会强制二者同名，故此处只迁移夹具元数据。
	legacy, err := h.store.GetKV("credentials", "history-credential")
	if err != nil {
		t.Fatal(err)
	}
	legacy["id"] = "stable-legacy-id"
	legacyJSON, _ := json.Marshal(legacy)
	if err = h.store.PutKV("credentials", "history-credential", string(legacyJSON)); err != nil {
		t.Fatal(err)
	}

	source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Supplier A", "platform": "newapi", "account_id": "7", "supplier_ids": []string{"stable-legacy-id"}, "upstream_key_ids": []string{"3"}, "timezone": "UTC"}).json()
	id := source["id"].(string)
	if got := h.do("GET", "/reconciliation/sources", owner.key, nil); got.status != 403 {
		t.Fatalf("推理key不得读取账单凭据来源: %s", got.describe())
	}
	if got := h.do("POST", "/reconciliation/sources/"+id+"/runs", admin, map[string]any{"from": "bad", "to": "bad", "records": []any{}}); got.status != 400 {
		t.Fatalf("非法账期应返回400: %s", got.describe())
	}
	now := time.Now().UTC()
	body := map[string]any{"from": now.Format("2006-01-02"), "to": now.Format("2006-01-02"), "quota_per_unit": "500000", "records": []any{map[string]any{"request_id": "fixture-upstream-id", "user_id": 7, "token_id": 3, "type": 2, "created_at": now.Unix(), "model_name": "fixture", "quota": 2852, "credential": "must-not-export"}}}
	run := h.ok("POST", "/reconciliation/sources/"+id+"/runs", admin, body).json()
	if run["matched_count"] != float64(1) {
		t.Fatalf("真实响应头必须关联本地账单: %+v", run)
	}
	findings := run["findings"].([]any)
	f := findings[0].(map[string]any)
	if f["status"] != "difference" || f["xhub_request_id"] != reply.header("X-LiteLLM-Call-Id") || f["difference"] != "-0.000000000000000001" || f["xhub_amount"] != "0.005704000000000001" {
		t.Fatalf("账单匹配金额错误: %+v", f)
	}
	if run["collection_complete"] != false || run["status"] != "incomplete" {
		t.Fatal("单个导入文件不能证明全账期完整")
	}
	// NewAPI self 导出每次重新编号，同一流水的重叠行和展示 id 变化不能制造新批次。
	record := body["records"].([]any)[0].(map[string]any)
	record["id"] = 99
	overlap := make(map[string]any, len(record))
	for key, value := range record {
		overlap[key] = value
	}
	overlap["id"] = 1
	body["records"] = []any{overlap, record}
	again := h.ok("POST", "/reconciliation/sources/"+id+"/runs", admin, body).json()
	if again["id"] != run["id"] {
		t.Fatal("同一快照重复导入必须返回原批次")
	}
	exported := h.ok("GET", "/reconciliation/runs/"+run["id"].(string)+"/export", admin, nil)
	if strings.Contains(exported.text(), "must-not-export") {
		t.Fatal("未知字段中的凭据不应导出")
	}
	// 构造第二个真实服务实例读取同一隔离数据库，验证不依赖内存状态。会话自身可跨实例读取数据库。
	restarted := gateway.New(h.gw.Cfg, h.store, h.db)
	server := httptest.NewServer(restarted.Handler())
	defer server.Close()
	old := h.server
	h.server = server
	read := h.ok("GET", "/reconciliation/runs/"+run["id"].(string), admin, nil).json()
	h.server = old
	if read["id"] != run["id"] {
		t.Fatal("重启后批次丢失")
	}
	after := h.moneyOf(t, owner)
	b, _ := json.Marshal(before)
	a, _ := json.Marshal(after)
	if string(a) != string(b) {
		t.Fatal("对账读取不能改变用户费用")
	}
	// 模拟升级前只有最终日志的历史记录：删除本测试的新增尝试行，不能将历史能力推断为已完整捕获。
	if _, err = h.db.Engine.Exec("DELETE FROM upstream_attempts WHERE request_id=?", reply.header("X-LiteLLM-Call-Id")); err != nil {
		t.Fatal(err)
	}
	legacyRun := h.ok("POST", "/reconciliation/sources/"+id+"/runs", admin, body).json()
	legacyFinding := legacyRun["findings"].([]any)[0].(map[string]any)
	if legacyRun["matched_count"] != float64(1) || !strings.Contains(fmt.Sprint(legacyFinding["reasons"]), "attempt_history_incomplete") {
		t.Fatal("升级前账单未按历史日志能力核对", legacyRun)
	}
	h.ok("DELETE", "/reconciliation/sources/"+id, admin, nil)
	h.ok("GET", "/reconciliation/runs/"+run["id"].(string), admin, nil)
}

// TestReconciliationCredentialHTTP 验证真实后台将凭据加密后持久化、更新保留、列表脱敏及账号映射冲突。
// 私有 schema 随测试清理，使用虚构账单地址，不向外网发送任何授权信息。
func TestReconciliationCredentialHTTP(t *testing.T) {
	h := newHarness(t)
	admin := h.adminSession()
	h.ok("POST", "/credentials", admin, map[string]any{"credential_name": "connection-a"})
	body := map[string]any{"name": "Encrypted supplier", "platform": "sub2api", "account_id": "7", "supplier_ids": []string{"connection-a"}, "timezone": "UTC", "base_url": "https://example.invalid", "credential": "fixture-secret-not-plaintext"}
	source := h.ok("POST", "/reconciliation/sources", admin, body).json()
	id := source["id"].(string)
	if _, ok := source["credential"]; ok || source["has_credential"] != true {
		t.Fatal("来源响应应仅报告已授权状态")
	}
	stored, e := h.store.GetKV("reconciliation_source", id)
	if e != nil {
		t.Fatal(e)
	}
	b, _ := json.Marshal(stored)
	if strings.Contains(string(b), "fixture-secret-not-plaintext") || stored["sealed_credential"] == nil {
		t.Fatal("真实数据库应保存密文")
	}
	delete(body, "credential")
	h.ok("PUT", "/reconciliation/sources/"+id, admin, body)
	list := h.ok("GET", "/reconciliation/sources", admin, nil)
	if strings.Contains(list.text(), "sealed_credential") {
		t.Fatal("密文不得进入公开响应")
	}
	body["base_url"] = "https://changed.invalid"
	changed := h.ok("PUT", "/reconciliation/sources/"+id, admin, body).json()
	if changed["has_credential"] != false {
		t.Fatal("账单地址变更后不得保留原站授权")
	}
	conflict := h.do("POST", "/reconciliation/sources", admin, body)
	if conflict.status != 409 {
		t.Fatalf("重复供应商映射应拒绝: %s", conflict.describe())
	}
	h.ok("DELETE", "/reconciliation/sources/"+id, admin, nil)
}

// TestReconciliationSourceConcurrentHTTP 验证两个真实数据库连接并发保存相同供应商时仅一方成功。
// 平台管理员会话和私有 schema 由夹具创建并清理；不需要外部网关凭据。
func TestReconciliationSourceConcurrentHTTP(t *testing.T) {
	h := newHarness(t)
	admin := h.adminSession()
	h.ok("POST", "/credentials", admin, map[string]any{"credential_name": "shared-source"})
	var wg sync.WaitGroup
	codes := make(chan int, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			got := h.do("POST", "/reconciliation/sources", admin, map[string]any{"name": "Concurrent", "platform": "newapi", "account_id": "1", "supplier_ids": []string{"shared-source"}})
			codes <- got.status
		}()
	}
	wg.Wait()
	close(codes)
	counts := map[int]int{}
	for code := range codes {
		counts[code]++
	}
	if counts[200] != 1 || counts[409] != 1 {
		t.Fatalf("并发映射应一成一拒: %v", counts)
	}
}

// TestReconciliationSyncHTTP 验证 NewAPI 原始导出进入真实批次库；截断导出不得保存完成结果或泄漏错误正文。
// 使用本地 HTTP 账单服务器和隔离 PostgreSQL；测试结束全部关闭并清理。
func TestReconciliationSyncHTTP(t *testing.T) {
	truncated := false
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/status":
			writeJSON(w, map[string]any{"success": true, "data": map[string]any{"quota_per_unit": 500000}})
		case "/api/log/self/export":
			if r.Header.Get("Authorization") != "Bearer fixture-readonly" {
				t.Error("同步未使用独立账单授权")
			}
			row := map[string]any{"user_id": 1, "type": 2, "created_at": time.Now().Unix(), "request_id": "remote-only", "quota": 2, "model_name": "fixture"}
			raw, _ := json.Marshal(row)
			_, _ = w.Write(append(raw, '\n'))
			if !truncated {
				_, _ = w.Write([]byte("{\"success\":true,\"data\":{\"count\":1}}\n"))
			}
		default:
			w.WriteHeader(404)
		}
	}))
	defer up.Close()
	h := newHarness(t)
	admin := h.adminSession()
	h.ok("POST", "/credentials", admin, map[string]any{"credential_name": "sync-connection"})
	source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Sync", "platform": "newapi", "account_id": "1", "supplier_ids": []string{"sync-connection"}, "base_url": up.URL, "credential": "fixture-readonly"}).json()
	id := source["id"].(string)
	today := time.Now().UTC().Format("2006-01-02")
	body := map[string]any{"from": today, "to": today}
	result := h.ok("POST", "/reconciliation/sources/"+id+"/runs", admin, body).json()
	if result["collection_complete"] != true || result["record_count"] != float64(1) || result["status"] != "review" {
		t.Fatalf("同步结果错误: %+v", result)
	}
	totals := result["totals"].(map[string]any)
	if totals["supplier_usd"] != "0.000004" {
		t.Fatalf("原始quota单位转换错误: %v", totals)
	}
	truncated = true
	failed := h.do("POST", "/reconciliation/sources/"+id+"/runs", admin, body)
	if failed.status != 502 {
		t.Fatalf("截断导出不得成功: %s", failed.describe())
	}
	runs := h.ok("GET", "/reconciliation/runs", admin, nil).json()["data"].([]any)
	if len(runs) != 1 {
		t.Fatal("失败采集不能伪造完整批次")
	}
}
