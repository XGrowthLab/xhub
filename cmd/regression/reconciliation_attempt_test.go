package regression

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// TestReconciliationAttemptProtocols 验证原生 Messages、原生 Responses 和适配 Chat 各次重试均独立入账可对账。
// 真实 HTTP/隔离 PostgreSQL/路由模板连接两个连续上游结果，第一笔 500、第二笔成功；结束删除全部夹具。
func TestReconciliationAttemptProtocols(t *testing.T) {
	for _, protocol := range []string{"messages", "responses", "adapted"} {
		t.Run(protocol, func(t *testing.T) {
			var calls atomic.Int32
			upstream := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				count := calls.Add(1)
				if r.Header.Get("X-XHub-Attempt-Id") == "" {
					t.Error("实际出站没有独立尝试 ID")
				}
				w.Header().Set("X-Oneapi-Request-Id", fmt.Sprintf("upstream-%d", count))
				if count == 1 {
					w.WriteHeader(500)
					writeJSON(w, map[string]any{"error": map[string]any{"message": "fixture retry"}})
					return
				}
				switch protocol {
				case "messages":
					historyMessagesReply(w, []any{map[string]any{"type": "text", "text": "Hello."}}, true)
				case "responses":
					writeJSON(w, map[string]any{"id": "resp_attempt", "object": "response", "model": "fixture", "status": "completed", "output": []any{map[string]any{"type": "message", "role": "assistant", "content": []any{map[string]any{"type": "output_text", "text": "Hello."}}}}, "usage": map[string]any{"input_tokens": 8, "output_tokens": 2, "total_tokens": 10}})
				default:
					writeJSON(w, map[string]any{"id": "chat_attempt", "object": "chat.completion", "model": "fixture", "choices": []any{map[string]any{"index": 0, "message": map[string]any{"role": "assistant", "content": "Hello."}, "finish_reason": "stop"}}, "usage": map[string]any{"prompt_tokens": 8, "completion_tokens": 2, "total_tokens": 10}})
				}
			})
			h, owner, admin, modelID := historyHarness(t, protocol, upstream)
			if protocol == "responses" {
				h.ok("POST", "/model/update", admin, map[string]any{"id": modelID, "model_info": map[string]any{"transport": "bypass_openai_responses"}})
			}
			route := routeTemplate(t, h, admin, "two attempts", routeTemplateBody([]any{}, 2, 60, 0, 0))
			bindTemplate(t, h, admin, "key", owner.keyID, route)
			path := "/v1/chat/completions"
			body := chatRequest("history-model", "Verify attempt evidence.")
			if protocol == "messages" {
				path = "/v1/messages"
				body["max_tokens"] = 8
				body["stream"] = true
			}
			if protocol == "responses" {
				path = "/v1/responses"
				body = map[string]any{"model": "history-model", "input": "Verify attempt evidence.", "max_output_tokens": 8}
			}
			response := h.ok("POST", path, owner.key, body)
			h.flushSpend()
			rows, err := h.db.Engine.QueryString(`SELECT ordinal,finalized,snapshot::text AS snapshot FROM upstream_attempts WHERE request_id=? ORDER BY ordinal`, response.header("X-Litellm-Call-Id"))
			if err != nil || len(rows) != 2 || calls.Load() != 2 {
				t.Fatalf("真实重试次数与账本不一致: rows=%v calls=%d err=%v", rows, calls.Load(), err)
			}
			for i, row := range rows {
				var fact map[string]any
				if json.Unmarshal([]byte(row["snapshot"]), &fact) != nil || row["finalized"] != "true" || fact["newapi_request_id"] != fmt.Sprintf("upstream-%d", i+1) {
					t.Fatalf("重试证据丢失: %v", row)
				}
			}
			var last map[string]any
			_ = json.Unmarshal([]byte(rows[1]["snapshot"]), &last)
			if last["usage_reported"] != true || last["usage"] == nil {
				t.Fatalf("成功流尾用量丢失: %v", last)
			}
			source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Attempt source", "platform": "newapi", "account_id": "7", "supplier_ids": []string{"history-credential"}, "timezone": "UTC"}).json()
			now := time.Now().UTC()
			records := []any{}
			for i := 1; i <= 2; i++ {
				records = append(records, map[string]any{"id": i, "request_id": fmt.Sprintf("upstream-%d", i), "user_id": 7, "type": 2, "created_at": now.Unix(), "model_name": "fixture", "quota": 0})
			}
			run := h.ok("POST", "/reconciliation/sources/"+source["id"].(string)+"/runs", admin, map[string]any{"from": now.Format("2006-01-02"), "to": now.Format("2006-01-02"), "quota_per_unit": "500000", "records": records}).json()
			if run["matched_count"] != float64(2) {
				t.Fatalf("未同时匹配失败重试和成功尝试: %+v", run)
			}
			for _, item := range run["findings"].([]any) {
				f := item.(map[string]any)
				local := f["xhub_record"].(map[string]any)
				if local["attempt_id"] == nil || local["attempt_finalized"] != true {
					t.Fatal("API 缺少已确认尝试能力")
				}
				if strings.Contains(fmt.Sprint(f["reasons"]), "attempt_history_incomplete") {
					t.Fatal("已捕获尝试仍标记为历史缺失")
				}
			}
			// 两条原生执行链和适配执行链均必须遵守现有 billing 503 策略：失败不外发，恢复可继续。
			if _, err = h.db.Engine.Exec(`ALTER TABLE upstream_attempts ADD CONSTRAINT reject_protocol_attempt CHECK(FALSE) NOT VALID`); err != nil {
				t.Fatal(err)
			}
			recoveryBody := chatRequest("history-model", "Continue after attempt marker storage recovery.")
			recoveryPath := "/v1/chat/completions"
			if protocol == "messages" {
				recoveryPath = "/v1/messages"
				recoveryBody["max_tokens"] = 8
				recoveryBody["stream"] = true
			}
			if protocol == "responses" {
				recoveryPath = "/v1/responses"
				recoveryBody = map[string]any{"model": "history-model", "input": "Continue after attempt marker storage recovery.", "max_output_tokens": 8}
			}
			blocked := h.do("POST", recoveryPath, owner.key, recoveryBody)
			if _, err = h.db.Engine.Exec(`ALTER TABLE upstream_attempts DROP CONSTRAINT reject_protocol_attempt`); err != nil {
				t.Fatal(err)
			}
			if blocked.status != 503 || calls.Load() != 2 {
				t.Fatalf("%s 持久化拒绝错误地请求上游: %s calls=%d", protocol, blocked.describe(), calls.Load())
			}
			h.ok("POST", recoveryPath, owner.key, recoveryBody)
			h.flushSpend()
			if calls.Load() != 3 {
				t.Fatal("恢复后没有继续调用上游")
			}
			assertUsageQueuesEmpty(t, h, "")

		})
	}
}

// TestReconciliationAttemptNoDispatch 验证本地缓存与持久化拒绝均不生成虚假的外发尝试。
// 本地真实数据面和独立 schema 自动清理；存储故障仅在该 schema 中注入并立即解除。
func TestReconciliationAttemptNoDispatch(t *testing.T) {
	h := newHarness(t, chatDeployment("attempt-cache"))
	admin := h.personalBillingSession()
	owner := h.openScope(t, admin, "attempt-cache")
	body := chatRequest("attempt-cache", "Verify no dispatch on response cache.")
	first := h.ok("POST", "/v1/chat/completions", owner.key, body)
	hit := h.ok("POST", "/v1/chat/completions", owner.key, body)
	if !isCacheHit(hit) || len(h.upstreamCalls()) != 1 {
		t.Fatal("夹具未命中本地响应缓存")
	}
	h.flushSpend()
	rows, err := h.db.Engine.QueryString(`SELECT request_id FROM upstream_attempts WHERE request_id IN (?,?)`, first.header("X-Litellm-Call-Id"), hit.header("X-Litellm-Call-Id"))
	if err != nil || len(rows) != 1 || rows[0]["request_id"] != first.header("X-Litellm-Call-Id") {
		t.Fatal("本地缓存被当作上游尝试", rows, err)
	}
	if _, err = h.db.Engine.Exec(`ALTER TABLE upstream_attempts ADD CONSTRAINT reject_attempt CHECK (FALSE) NOT VALID`); err != nil {
		t.Fatal(err)
	}
	blocked := h.do("POST", "/v1/chat/completions", owner.key, chatRequest("attempt-cache", "Verify durable attempt refusal."))
	if _, err = h.db.Engine.Exec(`ALTER TABLE upstream_attempts DROP CONSTRAINT reject_attempt`); err != nil {
		t.Fatal(err)
	}
	if blocked.status != 503 || len(h.upstreamCalls()) != 1 {
		t.Fatalf("出站标记不可持久化时仍请求供应商: %s", blocked.describe())
	}
	h.ok("POST", "/v1/chat/completions", owner.key, chatRequest("attempt-cache", "Continue after attempt storage recovery."))
	h.flushSpend()
	if len(h.upstreamCalls()) != 2 {
		t.Fatal("尝试持久化恢复后请求仍被阻塞")
	}
	assertUsageQueuesEmpty(t, h, "")
}

// TestReconciliationAttemptSuppliers 验证同一次调用跨供应商回退，以及同会话切换模型后仍以 call/attempt 独立关联。
// 真实管理 API 创建两个凭据和部署，本机上游返回明确上下文 400 后成功；隔离 schema 与服务器自动清理。
func TestReconciliationAttemptSuppliers(t *testing.T) {
	var received atomic.Int32
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		n := received.Add(1)
		w.Header().Set("X-Client-Request-ID", fmt.Sprintf("supplier-request-%d", n))
		if body["model"] == "model-a" {
			w.WriteHeader(400)
			writeJSON(w, map[string]any{"error": map[string]any{"code": "context_length_exceeded", "type": "invalid_request_error", "message": "maximum context length exceeded"}})
			return
		}
		writeJSON(w, map[string]any{"id": "chat_supplier", "object": "chat.completion", "model": "model-b", "choices": []any{map[string]any{"index": 0, "message": map[string]any{"role": "assistant", "content": "Hello."}, "finish_reason": "stop"}}, "usage": map[string]any{"prompt_tokens": 8, "completion_tokens": 2, "total_tokens": 10}})
	}))
	t.Cleanup(up.Close)
	h := newHarness(t)
	admin := h.adminSession()
	owner := h.openScope(t, admin, "attempt-supplier")
	for _, name := range []string{"a", "b"} {
		credential := "attempt-supplier-" + name
		h.ok("POST", "/credentials", admin, map[string]any{"credential_name": credential, "credential_info": map[string]any{"custom_llm_provider": "openai"}, "credential_values": map[string]any{"api_base": up.URL, "api_key": "fixture"}})
		h.ok("POST", "/model/new", admin, map[string]any{"model_name": "attempt-" + name, "litellm_params": map[string]any{"model": "model-" + name, "custom_llm_provider": "openai", "litellm_credential_name": credential, "input_cost_per_token": 0.000001, "output_cost_per_token": 0.000002}, "model_info": map[string]any{"transport": "bypass_openai_chat", "endpoint_types": []string{"chat"}, "pricing_source": "manual"}})
	}
	h.ok("PUT", "/model/fallback", admin, map[string]any{"model_name": "attempt-a", "policy": map[string]any{"context_window_fallbacks": []string{"attempt-b"}}})
	firstBody := chatRequest("attempt-a", "Verify supplier fallback.")
	firstBody["session_id"] = "same-session"
	first := h.ok("POST", "/v1/chat/completions", owner.key, firstBody)
	secondBody := chatRequest("attempt-b", "Verify model switch in one session.")
	secondBody["session_id"] = "same-session"
	second := h.ok("POST", "/v1/chat/completions", owner.key, secondBody)
	h.flushSpend()
	rows, err := h.db.Engine.QueryString(`SELECT request_id,supplier,ordinal,finalized FROM upstream_attempts ORDER BY started_at`)
	if err != nil || len(rows) != 3 || rows[0]["supplier"] != "attempt-supplier-a" || rows[1]["supplier"] != "attempt-supplier-b" || rows[0]["request_id"] != first.header("X-Litellm-Call-Id") || rows[1]["request_id"] != first.header("X-Litellm-Call-Id") || rows[2]["request_id"] != second.header("X-Litellm-Call-Id") || rows[2]["ordinal"] != "1" {
		t.Fatalf("跨供应商或同会话模型切换串账: %+v %v", rows, err)
	}
	source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Only supplier A", "platform": "sub2api", "account_id": "7", "supplier_ids": []string{"attempt-supplier-a"}, "timezone": "UTC"}).json()
	now := time.Now().UTC()
	records := []any{map[string]any{"id": 1, "request_id": "client:supplier-request-1", "user_id": 7, "created_at": now.Format(time.RFC3339Nano), "model": "model-a", "actual_cost": "0"}, map[string]any{"id": 2, "request_id": "client:supplier-request-2", "user_id": 9, "created_at": now.Format(time.RFC3339Nano), "model": "model-b", "actual_cost": "0"}}
	run := h.ok("POST", "/reconciliation/sources/"+source["id"].(string)+"/runs", admin, map[string]any{"from": now.Format("2006-01-02"), "to": now.Format("2006-01-02"), "records": records}).json()
	if run["matched_count"] != float64(1) || run["record_count"] != float64(1) {
		t.Fatalf("供应商范围发生交叉: %+v", run)
	}
	if run["totals"].(map[string]any)["xhub_usd"] != "0" {
		t.Fatal("供应商 A 失败尝试错误归入了 B 的成功费用")
	}
}

// TestReconciliationAttemptSpoolReplay 验证磁盘恢复保留逐尝试事实，账单事务失败时不伪装已完成。
// 独立临时 spool、PG schema 和本机上游自动回收；先人为拒绝最终日志写入，再解除并真实重放两次。
func TestReconciliationAttemptSpoolReplay(t *testing.T) {
	t.Setenv("XHUB_REGRESSION_REDIS_URL", "")
	directory := filepath.Join(t.TempDir(), "spool")
	t.Setenv("XHUB_USAGE_SPOOL_DIR", directory)
	h, owner, admin, _ := historyHarness(t, "messages", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Oneapi-Request-Id", "spool-upstream")
		historyMessagesReply(w, []any{map[string]any{"type": "text", "text": "Hello."}}, false)
	}))
	t.Cleanup(func() { _ = h.gw.CloseUsageSpool() })
	source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Spool supplier", "platform": "newapi", "account_id": "7", "supplier_ids": []string{"history-credential"}, "timezone": "UTC"}).json()
	if _, err := h.db.Engine.Exec(`ALTER TABLE request_logs ADD CONSTRAINT reject_attempt_log CHECK(FALSE) NOT VALID`); err != nil {
		t.Fatal(err)
	}
	response := h.ok("POST", "/v1/messages", owner.key, map[string]any{"model": "history-model", "max_tokens": 8, "messages": []any{map[string]any{"role": "user", "content": "Verify durable attempt recovery."}}})
	rows, err := h.db.Engine.QueryString(`SELECT finalized FROM upstream_attempts WHERE request_id=?`, response.header("X-Litellm-Call-Id"))
	if err != nil || len(rows) != 1 || rows[0]["finalized"] != "false" {
		t.Fatal("账单事务失败却宣称尝试已结清", rows, err)
	}
	now := time.Now().UTC()
	pending := h.ok("POST", "/reconciliation/sources/"+source["id"].(string)+"/runs", admin, map[string]any{"from": now.Format("2006-01-02"), "to": now.Format("2006-01-02"), "quota_per_unit": "500000", "records": []any{}}).json()
	if pending["totals"].(map[string]any)["unknown_amounts"] != float64(1) {
		t.Fatalf("未完成尝试没有报告金额未知: %+v", pending)
	}
	firstFinding := pending["findings"].([]any)[0].(map[string]any)
	if !strings.Contains(fmt.Sprint(firstFinding["reasons"]), "attempt_result_unconfirmed") {
		t.Fatal("结果未知标记遗漏")
	}
	if _, err = h.db.Engine.Exec(`ALTER TABLE request_logs DROP CONSTRAINT reject_attempt_log`); err != nil {
		t.Fatal(err)
	}
	h.flushSpend()
	before := h.moneyOf(t, owner)
	h.flushSpend()
	if after := h.moneyOf(t, owner); !after.same(before) {
		t.Fatal("重复重放重复收费")
	}
	rows, err = h.db.Engine.QueryString(`SELECT a.finalized,a.snapshot->>'newapi_request_id' AS upstream, a.xmin::text=u.xmin::text AS same_transaction FROM upstream_attempts a JOIN usage_events u USING(request_id) WHERE a.request_id=?`, response.header("X-Litellm-Call-Id"))
	if err != nil || len(rows) != 1 || rows[0]["finalized"] != "true" || rows[0]["upstream"] != "spool-upstream" || rows[0]["same_transaction"] != "true" {
		t.Fatal("磁盘恢复没有与账单同事务保留尝试", rows, err)
	}
	assertUsageQueuesEmpty(t, h, directory)
}
