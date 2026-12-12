package regression

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
)

// TestReconciliationPricingHTTP 覆盖真实网关的价卡、权限、语义类型错误、脱敏重放和已入账 AppliedRate 的逐维度对账。
// 使用隔离PostgreSQL与本地Messages上游；harness回收schema，显式删除来源，绝不写客户生产系统。
func TestReconciliationPricingHTTP(t *testing.T) {
	const model = "claude-haiku-4-5-20251001"
	upstream := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Oneapi-Request-Id", "pricing-upstream-id")
		writeJSON(w, map[string]any{"id": "msg_pricing", "type": "message", "role": "assistant", "model": model, "stop_reason": "end_turn", "content": []any{map[string]any{"type": "text", "text": "Hello."}}, "usage": map[string]any{"input_tokens": 100, "output_tokens": 10, "cache_read_input_tokens": 20, "cache_creation_input_tokens": 70, "cache_creation": map[string]any{"ephemeral_5m_input_tokens": 30, "ephemeral_1h_input_tokens": 40}}})
	})
	h, owner, admin, modelID := historyHarness(t, "messages", upstream)
	rates := []any{}
	for _, rate := range []struct {
		side, variant, key string
		usd                float64
	}{{"input", "uncached", "input", .000002}, {"output", "", "output", .00001}, {"cache_read", "", "cache", .0000002}, {"cache_write", "", "c_cache", .0000025}, {"cache_write", "1h", "c_1h_cache", .000004}} {
		rates = append(rates, map[string]any{"measure": "token", "unit_size": 1, "window": "all", "side": rate.side, "variant": rate.variant, "usd": rate.usd, "source_key": rate.key})
	}
	h.ok("POST", "/model/update", admin, map[string]any{"id": modelID, "litellm_params": map[string]any{"model": model, "rates": rates}, "model_info": map[string]any{"pricing_source": "manual"}})
	for _, path := range []string{"/reconciliation/pricing/profiles", "/reconciliation/pricing/capabilities", "/reconciliation/pricing/coverage"} {
		if r := h.do("GET", path, owner.key, nil); r.status != 403 {
			t.Fatalf("普通用户可读管理能力: %s", r.describe())
		}
		h.ok("GET", path, admin, nil)
	}
	coverage := h.ok("GET", "/reconciliation/pricing/coverage", admin, nil)
	if strings.Contains(coverage.text(), "api_key") || strings.Contains(coverage.text(), "api_base") {
		t.Fatal("覆盖盘点泄漏部署秘密字段")
	}
	found := false
	for _, item := range coverage.json()["data"].([]any) {
		row := item.(map[string]any)
		if row["id"] == modelID {
			found = row["status"] == "reference_available" && row["profile_id"] == "haiku45" && len(row["supported_dimensions"].([]any)) == 5
		}
	}
	if !found {
		t.Fatalf("真实部署没有出现在精确型号覆盖盘点: %s", coverage.describe())
	}
	// 更新到未支持身份后必须仍有一行unknown；同名手工计价不得令盘点伪装已支持。
	h.ok("POST", "/model/update", admin, map[string]any{"id": modelID, "litellm_params": map[string]any{"model": "custom-unknown-model"}})
	unknownCoverage := h.ok("GET", "/reconciliation/pricing/coverage", admin, nil)
	found = false
	for _, item := range unknownCoverage.json()["data"].([]any) {
		row := item.(map[string]any)
		if row["id"] == modelID {
			found = row["status"] == "unknown" && len(row["missing_dimensions"].([]any)) == 7
		}
	}
	if !found {
		t.Fatalf("未知型号被隐藏或强行套价: %s", unknownCoverage.describe())
	}
	h.ok("POST", "/model/update", admin, map[string]any{"id": modelID, "litellm_params": map[string]any{"model": model}})
	body := map[string]any{"platform": "newapi", "usage_contract": "newapi_04dfcbb7", "model": model, "record": map[string]any{"prompt_tokens": 100, "completion_tokens": 10, "other": map[string]any{"usage_semantic": "anthropic"}, "api_key": "secret-not-returned"}, "observed_usd": "0.0003"}
	analysis := h.ok("POST", "/reconciliation/pricing/analyze", admin, body)
	if strings.Contains(analysis.text(), "secret-not-returned") || analysis.json()["estimate"].(map[string]any)["reference_usd"] != "0.00015" {
		t.Fatalf("参考试算或脱敏错误: %s", analysis.describe())
	}
	for _, tc := range []struct {
		tokens int
		want   string
	}{{272000, "0.165"}, {272001, "0.329504"}} {
		openAI := h.ok("POST", "/reconciliation/pricing/analyze", admin, map[string]any{"platform": "newapi", "usage_contract": "newapi_04dfcbb7", "model": "gpt-6.2-sol", "record": map[string]any{"prompt_tokens": tc.tokens, "completion_tokens": 100, "other": map[string]any{"cache_tokens": 200000}}}).json()
		if openAI["estimate"].(map[string]any)["reference_usd"] != tc.want {
			t.Fatalf("真实API GPT272K边界错误: %v", openAI)
		}
	}
	// 同一历史型号允许省略标记，但类型异常的显式标记必须阻止试算，同时保留供应商实扣证据。
	malformed := map[string]any{"prompt_tokens": 100, "completion_tokens": 10, "other": map[string]any{"usage_semantic": map[string]any{"detail": "private-semantic-payload"}}}
	bad := h.ok("POST", "/reconciliation/pricing/analyze", admin, map[string]any{"platform": "newapi", "usage_contract": "newapi_04dfcbb7", "model": "gpt-6.2-sol", "record": malformed, "observed_usd": "0.1"})
	if !strings.Contains(bad.text(), "usage_semantics_unknown") || strings.Contains(bad.text(), "private-semantic-payload") || strings.Contains(bad.text(), "reference_usd") || bad.json()["observed_usd"] != "0.1" {
		t.Fatalf("错误语义被套价、泄露正文或丢失实扣：%s", bad.describe())
	}
	body["usage_contract"] = "unrecognized"
	if r := h.do("POST", "/reconciliation/pricing/analyze", admin, body); r.status != 400 {
		t.Fatal(r.describe())
	}
	body["usage_contract"] = "unknown"
	unknown := h.ok("POST", "/reconciliation/pricing/analyze", admin, body).json()
	if unknown["normalization"].(map[string]any)["status"] != "unknown" {
		t.Fatal("未知契约被默认为新版")
	}
	h.ok("POST", "/v1/messages", owner.key, map[string]any{"model": "history-model", "max_tokens": 10, "messages": []any{map[string]any{"role": "user", "content": "Verify pricing reference."}}})
	h.flushSpend()
	before := h.moneyOf(t, owner)
	source := h.ok("POST", "/reconciliation/sources", admin, map[string]any{"name": "Pricing supplier", "platform": "newapi", "usage_contract": "newapi_04dfcbb7", "account_id": "7", "supplier_ids": []string{"history-credential"}, "timezone": "UTC"}).json()
	id := source["id"].(string)
	defer h.do("DELETE", "/reconciliation/sources/"+id, admin, nil)
	now := time.Now().UTC()
	row := map[string]any{"user_id": 7, "token_id": 3, "type": 2, "request_id": "pricing-upstream-id", "created_at": now.Unix(), "model_name": model, "quota": 400, "prompt_tokens": 100, "completion_tokens": 10, "other": map[string]any{"usage_semantic": "anthropic", "cache_tokens": 20, "cache_creation_tokens": 70, "cache_creation_tokens_5m": 30, "cache_creation_tokens_1h": 40}}
	run := h.ok("POST", "/reconciliation/sources/"+id+"/runs", admin, map[string]any{"from": now.Format("2006-01-02"), "to": now.Format("2006-01-02"), "quota_per_unit": "1000000", "records": []any{row}}).json()
	finding := run["findings"].([]any)[0].(map[string]any)
	a := finding["pricing_analysis"].(map[string]any)
	if a["estimate"].(map[string]any)["reference_usd"] != "0.0002695" {
		t.Fatalf("含5m/1h缓存的参考价错误: %v", a)
	}
	snapshot := a["xhub_snapshot"].(map[string]any)
	if snapshot["status"] != "billed_reference_only" || len(snapshot["rate_differences"].([]any)) != 5 || len(snapshot["difference_components"].([]any)) != 3 {
		t.Fatalf("真实记账快照未形成完整维度分解: %v", snapshot)
	}
	if snapshot["recomputed_usd"] != "0.000539" {
		t.Fatalf("XHub实际费率重算错误: %v", snapshot)
	}
	exported := h.ok("GET", "/reconciliation/runs/"+run["id"].(string)+"/export", admin, nil)
	if !strings.Contains(exported.text(), "supplier_usage_minus_xhub_billed_reference") {
		t.Fatal("导出丢失差额依据")
	}
	// 导入相同损坏证据两次只生成一个新批次，原批次不变。重新导出不可丢掉异常标记或暴露错误对象。
	for key, value := range map[string]any{"request_id": "malformed-semantic", "user_id": 7, "type": 2, "token_id": 3, "created_at": now.Unix(), "model_name": "gpt-6.2-sol", "quota": 100000} {
		malformed[key] = value
	}
	importBody := map[string]any{"from": now.Format("2006-01-02"), "to": now.Format("2006-01-02"), "quota_per_unit": "1000000", "records": []any{malformed}}
	invalidRun := h.ok("POST", "/reconciliation/sources/"+id+"/runs", admin, importBody).json()
	if invalidRun["id"] == run["id"] || h.ok("POST", "/reconciliation/sources/"+id+"/runs", admin, importBody).json()["id"] != invalidRun["id"] {
		t.Fatal("损坏语义批次未独立幂等保存")
	}
	exportInvalid := h.ok("GET", "/reconciliation/runs/"+strField(invalidRun, "id")+"/export", admin, nil)
	var marked bool
	for _, entry := range listField(exportInvalid.json(), "findings") {
		if entry["request_id"] != "malformed-semantic" {
			continue
		}
		record, _ := entry["supplier_record"].(map[string]any)
		other, _ := record["other"].(map[string]any)
		semantic, exists := other["usage_semantic"]
		marked = exists && semantic == nil
	}
	if strings.Contains(exportInvalid.text(), "private-semantic-payload") || !strings.Contains(exportInvalid.text(), "usage_semantics_unknown") || !marked {
		t.Fatal("导出泄露语义原文或丢失异常标记")
	}
	after := h.moneyOf(t, owner)
	b, _ := json.Marshal(before)
	aRaw, _ := json.Marshal(after)
	if string(b) != string(aRaw) {
		t.Fatal("对账改变了已入账资金")
	}
}
