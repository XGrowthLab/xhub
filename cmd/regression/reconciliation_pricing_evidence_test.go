package regression

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

// TestReconciliationUnpricedUnknownModelHTTP 验证真实请求遇到不支持费率后，零元账单必须明确未计价，不能被缺少官方价卡遮盖。
// 使用独占PG与本地上游，来源显式删除、harness清理schema；不补价、不修改原实记零元或余额。
func TestReconciliationUnpricedUnknownModelHTTP(t *testing.T) {
	upstream := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Oneapi-Request-Id", "unpriced-upstream")
		writeJSON(w, map[string]any{"id": "unpriced", "choices": []any{map[string]any{"message": map[string]any{"role": "assistant", "content": "Done."}, "finish_reason": "stop"}}, "usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 1, "total_tokens": 11}})
	})
	h, owner, admin, modelID := historyHarness(t, "chat", upstream)
	rates := []any{map[string]any{"measure": "token", "side": "input", "variant": "unsupported-fixture", "window": "all", "unit_size": 1, "usd": .000001}, map[string]any{"measure": "token", "side": "output", "window": "all", "unit_size": 1, "usd": .000002}}
	h.ok("POST", "/model/update", admin, map[string]any{"id": modelID, "litellm_params": map[string]any{"model": "unknown-unpriced-model", "rates": rates}, "model_info": map[string]any{"pricing_source": "manual"}})
	reply := h.ok("POST", "/v1/chat/completions", owner.key, chatRequest("history-model", "Verify unpriced evidence."))
	if reply.header("X-LiteLLM-Response-Cost") != "" {
		t.Fatalf("夹具没有触发真实未计价：%s", reply.describe())
	}
	h.flushSpend()
	source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Unpriced supplier", "platform": "newapi", "usage_contract": "newapi_04dfcbb7", "account_id": "7", "supplier_ids": []string{"history-credential"}, "timezone": "UTC"}).json()
	id := source["id"].(string)
	defer h.do("DELETE", "/reconciliation/sources/"+id, admin, nil)
	now := time.Now().UTC()
	row := map[string]any{"user_id": 7, "token_id": 3, "type": 2, "request_id": "unpriced-upstream", "created_at": now.Format(time.RFC3339Nano), "model_name": "unknown-unpriced-model", "quota": 10, "prompt_tokens": 10, "completion_tokens": 1, "other": map[string]any{}}
	run := h.ok("POST", "/reconciliation/sources/"+id+"/runs", admin, map[string]any{"from": now.Add(-time.Hour).Format(time.RFC3339Nano), "to": now.Add(time.Hour).Format(time.RFC3339Nano), "quota_per_unit": "500000", "records": []any{row}}).json()
	if run["matched_count"] != float64(1) {
		t.Fatalf("未计价请求没有关联：%v", run)
	}
	f := run["findings"].([]any)[0].(map[string]any)
	s := f["pricing_analysis"].(map[string]any)["xhub_snapshot"].(map[string]any)
	if s["xhub_amount_usd"] != "0" || s["reasons"].([]any)[0] != "price_snapshot_unpriced" || s["recomputed_usd"] != nil {
		t.Fatalf("真实未计价零元被当成免费或只显示未知官价：%v", s)
	}
}

// TestReconciliationPricingEvidenceHTTP 验证真实HTTP归一化接口对坏other、缺证据和明确30m桶的金额行为。
// 管理员使用独占PG；错误证据返回200+unknown而不补金额，完整30m写入可正常计价，harness自动清理schema。
func TestReconciliationPricingEvidenceHTTP(t *testing.T) {
	h := newHarness(t)
	admin := h.adminSession()
	for _, tc := range []struct {
		name  string
		other any
		want  string
	}{
		{"missing", nil, ""}, {"broken", `{"credential":"private-evidence"`, ""}, {"audio", map[string]any{"audio_tokens": 1}, ""}, {"empty", map[string]any{}, "0.00022"}, {"only30m", map[string]any{"cache_creation_tokens": 100, "cache_creation_tokens_30m": 100}, "0.00027"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			record := map[string]any{"prompt_tokens": 110, "completion_tokens": 0}
			if tc.other != nil {
				record["other"] = tc.other
			}
			response := h.ok("POST", "/reconciliation/pricing/analyze", admin, map[string]any{"platform": "newapi", "usage_contract": "newapi_04dfcbb7", "model": "gpt-6.2-sol", "record": record})
			body := response.json()
			estimate := body["estimate"].(map[string]any)
			if strings.Contains(response.text(), "private-evidence") {
				t.Fatal("坏账单原文泄漏到试算响应")
			}
			got, _ := estimate["reference_usd"].(string)
			if got != tc.want {
				t.Fatalf("参考金额=%q，期望%q：%s", got, tc.want, response.describe())
			}
			if tc.want == "" && body["normalization"].(map[string]any)["status"] != "unknown" {
				t.Fatal("缺证据没有显示unknown")
			}
		})
	}
}

// TestReconciliationPricingSeparateTimesHTTP 验证真实推理记账后，以独占历史夹具跨峰谷导入供应商账单时不混用执行时间。
// 先调整本测试尝试的发送/冻结时间，再移除尝试复现升级前日志；实际价表、金额和资金不变，来源显式删除、schema自动清理。
func TestReconciliationPricingSeparateTimesHTTP(t *testing.T) {
	upstream := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Oneapi-Request-Id", "separate-time-upstream")
		writeJSON(w, map[string]any{"id": "time-fixture", "object": "chat.completion", "model": "deepseek-flash", "choices": []any{map[string]any{"index": 0, "message": map[string]any{"role": "assistant", "content": "Done."}, "finish_reason": "stop"}}, "usage": map[string]any{"prompt_tokens": 1000, "completion_tokens": 0, "total_tokens": 1000}})
	})
	h, owner, admin, modelID := historyHarness(t, "chat", upstream)
	h.ok("POST", "/model/update", admin, map[string]any{"id": modelID, "litellm_params": map[string]any{"model": "deepseek-flash", "input_cost_per_token": .00000015, "output_cost_per_token": .0000006}, "model_info": map[string]any{"pricing_source": "manual"}})
	reply := h.ok("POST", "/v1/chat/completions", owner.key, chatRequest("history-model", "Verify independent billing timestamps."))
	h.flushSpend()
	requestID := reply.header("X-LiteLLM-Call-Id")
	before, _ := json.Marshal(h.moneyOf(t, owner))
	source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Separate timestamp supplier", "platform": "newapi", "usage_contract": "newapi_04dfcbb7", "account_id": "7", "supplier_ids": []string{"history-credential"}, "timezone": "UTC"}).json()
	id := source["id"].(string)
	defer h.do("DELETE", "/reconciliation/sources/"+id, admin, nil)
	for _, tc := range []struct{ name, frozenAt, want string }{
		{"frozen before send boundary", "2026-12-01T00:59:59.999999Z", "reference_only"},
		{"invalid frozen clock", "invalid-clock", "unknown"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			at, _ := time.Parse(time.RFC3339, "2026-12-01T01:00:01Z")
			// 只变更独占测试记录：真实价格冻结在非峰时，发送与供应商完成在峰时；坏冻结证据不能用发送时钟替代。
			if _, err := h.db.Engine.Exec(`UPDATE upstream_attempts SET started_at=?, snapshot=jsonb_set(jsonb_set(snapshot,'{started_at}',to_jsonb(?::text)),'{price_source,frozen_at}',to_jsonb(?::text)) WHERE request_id=?`, at, at.Format(time.RFC3339), tc.frozenAt, requestID); err != nil {
				t.Fatal(err)
			}
			row := map[string]any{"user_id": 7, "token_id": 3, "type": 2, "request_id": "separate-time-upstream", "created_at": at.Format(time.RFC3339), "model_name": "deepseek-flash", "quota": 75, "prompt_tokens": 1000, "completion_tokens": 0, "other": map[string]any{}}
			run := h.ok("POST", "/reconciliation/sources/"+id+"/runs", admin, map[string]any{"from": "2026-12-01", "to": "2026-12-01", "quota_per_unit": "500000", "records": []any{row}}).json()
			if run["matched_count"] != float64(1) {
				t.Fatalf("现代尝试没有关联：%v", run)
			}
			f := run["findings"].([]any)[0].(map[string]any)
			a := f["pricing_analysis"].(map[string]any)
			s := a["xhub_snapshot"].(map[string]any)
			if a["estimate"].(map[string]any)["status"] != "unknown" || s["estimate"].(map[string]any)["status"] != tc.want || s["recomputed_usd"] != "0.00015" {
				t.Fatalf("现代尝试未使用实际冻结时间：%v", a)
			}
		})
	}
	if _, err := h.db.Engine.Exec("DELETE FROM upstream_attempts WHERE request_id=?", requestID); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ name, localAt, supplierAt, localState, supplierState string }{
		{"local before boundary", "2026-12-01T00:59:59Z", "2026-12-01T01:00:01Z", "reference_only", "unknown"},
		{"local after boundary", "2026-12-01T01:00:01Z", "2026-12-01T00:59:59Z", "unknown", "reference_only"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stamp, err := time.Parse(time.RFC3339, tc.localAt)
			if err != nil {
				t.Fatal(err)
			}
			if _, err = h.db.Engine.Exec("UPDATE usage_events SET ts=? WHERE request_id=?", stamp, requestID); err != nil {
				t.Fatal(err)
			}
			row := map[string]any{"user_id": 7, "token_id": 3, "type": 2, "request_id": "separate-time-upstream", "created_at": tc.supplierAt, "model_name": "deepseek-flash", "quota": 75, "prompt_tokens": 1000, "completion_tokens": 0, "other": map[string]any{}}
			run := h.ok("POST", "/reconciliation/sources/"+id+"/runs", admin, map[string]any{"from": "2026-12-01", "to": "2026-12-01", "quota_per_unit": "500000", "records": []any{row}}).json()
			if run["matched_count"] != float64(1) {
				t.Fatalf("历史本地账单没有真实关联：%v", run)
			}
			f := run["findings"].([]any)[0].(map[string]any)
			a := f["pricing_analysis"].(map[string]any)
			s := a["xhub_snapshot"].(map[string]any)
			if a["estimate"].(map[string]any)["status"] != tc.supplierState || s["estimate"].(map[string]any)["status"] != tc.localState {
				t.Fatalf("真实PG双方账单时间串用：%v", a)
			}
			if s["recomputed_usd"] != "0.00015" {
				t.Fatalf("参考检查改变了实际账单算术：%v", s)
			}
			exported := h.ok("GET", "/reconciliation/runs/"+run["id"].(string)+"/export", admin, nil)
			exportedFinding := exported.json()["findings"].([]any)[0].(map[string]any)
			exportedAt, parseErr := time.Parse(time.RFC3339Nano, exportedFinding["xhub_record"].(map[string]any)["timestamp"].(string))
			if parseErr != nil || !exportedAt.Equal(stamp) {
				t.Fatalf("导出未保留真实本地时间证据：%v，期望%v，错误%v", exportedAt, stamp, parseErr)
			}
		})
	}
	after, _ := json.Marshal(h.moneyOf(t, owner))
	if string(before) != string(after) {
		t.Fatal("对账试算修改了入账资金")
	}
}
