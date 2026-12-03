package regression

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/sunqirui1987/xhub/internal/catalog"
)

// TestModelContractLegacyModalSnapshotHTTP 验证旧部署只有内置目录回退价时，真实预览允许同价确认并原子补齐持久及内存快照。
// 仅在harness隔离PG剥离本测试模型字段；市场与回退使用同一内置资料，避免用不同数字假装复现旧缺陷。
// 旧预览版本在确认后失效，既有账单保持原文；模型、schema、上游服务及目录均由cleanup清理恢复。
func TestModelContractLegacyModalSnapshotHTTP(t *testing.T) {
	const base = "google/gemini-3.1-flash-lite"
	row, exists := catalog.ModelRow(base)
	if !exists {
		t.Fatal("缺少内置Gemini模态价格夹具")
	}
	before := catalog.PriceDocument{Version: 1, Models: catalog.CostMap(), Providers: catalog.Providers(), Source: catalog.PriceSource(), GeneratedAt: catalog.PriceGeneratedAt()}
	t.Cleanup(func() { _, _ = catalog.ApplyDocument(before) })
	h := newHarness(t)
	admin := h.adminSession()
	tenant := h.provision(t, admin, "legacy-modal")
	feed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, map[string]any{"status": true, "data": []any{map[string]any{"id": base, "issuer": map[string]any{"name": "Google"}, "model_constraints": map[string]any{"context_length": row["max_input_tokens"], "max_completion_tokens": row["max_output_tokens"]}, "pricing_rules_v2": row["pricing_rules_v2"]}}})
	}))
	defer feed.Close()
	t.Setenv("XHUB_PRICE_FEED_URL", feed.URL)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	created := h.ok("POST", "/model/new", admin, map[string]any{"model_name": "legacy-modal-deployment", "litellm_params": map[string]any{"model": "legacy-modal-upstream", "api_base": h.credentialAPIBase(), "api_key": "sk-legacy-modal-fixture", "custom_llm_provider": "openai"}, "model_info": map[string]any{"transport": "bypass_openai_chat", "endpoint_types": []string{"chat"}, "base_model": base, "pricing_source": "catalog"}}).json()
	id := created["model_info"].(map[string]any)["id"].(string)
	t.Cleanup(func() { h.do("POST", "/model/delete", admin, map[string]any{"id": id}) })
	h.usageOverride("legacy-modal-upstream", map[string]any{"prompt_tokens": 40, "completion_tokens": 2, "prompt_tokens_details": map[string]any{"text_tokens": 40}})
	reply := h.ok("POST", "/v1/chat/completions", tenant.key, chatRequest("legacy-modal-deployment", "Preserve this original text bill."))
	if bill := breakdownOf(t, h, admin, reply.header("x-litellm-call-id")); bill["pricing_status"] != "priced" {
		t.Fatalf("原账单夹具没有成功计价: %v", bill)
	}
	var original string
	if err := h.store.DB.QueryRow(`SELECT price_snapshot FROM usage_events WHERE request_id=$1`, reply.header("x-litellm-call-id")).Scan(&original); err != nil {
		t.Fatal(err)
	}
	// 预览直接读取PG；只剥离本测试行以模拟升级前已存在的无快照部署，确认时才更新进程内模型。
	if _, err := h.store.DB.Exec(`UPDATE proxy_models SET litellm_params_json=(litellm_params_json::jsonb-'rates')::text,model_info_json=(model_info_json::jsonb-'market_price_revision')::text WHERE id=$1`, id); err != nil {
		t.Fatal(err)
	}
	preview := func() map[string]any {
		t.Helper()
		for _, item := range listField(h.ok("GET", "/price/deployments", admin, nil).json(), "deployments") {
			if item["id"] == id {
				return item
			}
		}
		t.Fatal("缺少旧模态部署的价格预览")
		return nil
	}
	pending := preview()
	if pending["changed"] != true || pending["reason"] != "" {
		t.Fatalf("目录数字同价但缺快照时不能确认: %v", pending)
	}
	current, proposed := listField(pending, "current"), listField(pending, "proposed")
	if len(current) != 4 || len(proposed) != 4 {
		t.Fatalf("回退与候选都必须含文本/音频/输出/搜索: %v", pending)
	}
	for i := range current {
		for _, field := range []string{"measure", "side", "variant", "window", "usd"} {
			if fmt.Sprint(current[i][field]) != fmt.Sprint(proposed[i][field]) {
				t.Fatalf("夹具价差掩盖了缺冻结快照问题: current=%v proposed=%v", current, proposed)
			}
		}
	}
	selection := map[string]any{"items": []any{map[string]any{"id": id, "version": pending["version"]}}}
	h.ok("POST", "/price/deployments/apply", admin, selection)
	confirmed := preview()
	if confirmed["changed"] != false || confirmed["version"] == pending["version"] {
		t.Fatalf("确认后仍待更新或版本未失效: %v", confirmed)
	}
	if replay := h.do("POST", "/price/deployments/apply", admin, selection); replay.status != 409 {
		t.Fatalf("缺快照旧版本不应在确认后重放: %s", replay.describe())
	}
	var paramsRaw, infoRaw, preserved string
	if err := h.store.DB.QueryRow(`SELECT litellm_params_json,model_info_json FROM proxy_models WHERE id=$1`, id).Scan(&paramsRaw, &infoRaw); err != nil {
		t.Fatal(err)
	}
	var params, info map[string]any
	if json.Unmarshal([]byte(paramsRaw), &params) != nil || json.Unmarshal([]byte(infoRaw), &info) != nil || len(listField(params, "rates")) != 4 || info["market_price_revision"] == nil {
		t.Fatalf("确认没有持久化完整快照: params=%v info=%v", params, info)
	}
	if err := h.store.DB.QueryRow(`SELECT price_snapshot FROM usage_events WHERE request_id=$1`, reply.header("x-litellm-call-id")).Scan(&preserved); err != nil || preserved != original {
		t.Fatalf("补齐价格快照改写了原账单: %v", err)
	}
}

// TestModelContractMarketTextAudioPrices 验证真实管理HTTP、隔离PG与普通/流式推理对单档文本音频目录价的完整闭环。
// 纯文本完整分桶计价，缺事实/非文本仍明确未计价；确认更新前保持冻结报价，音频价始终保留，旧账单不重写。
// 仅使用受控本地市场和上游，模型显式删除，目录恢复及数据库schema/进程由cleanup回收。
func TestModelContractMarketTextAudioPrices(t *testing.T) {
	before := catalog.PriceDocument{Version: 1, Models: catalog.CostMap(), Providers: catalog.Providers(), Source: catalog.PriceSource(), GeneratedAt: catalog.PriceGeneratedAt()}
	t.Cleanup(func() { _, _ = catalog.ApplyDocument(before) })
	h := newHarness(t)
	admin := h.adminSession()
	tenant := h.provision(t, admin, "modal-price")
	var factor atomic.Int64
	factor.Store(1)
	var badAudio atomic.Bool
	feed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		unit := func(value float64) map[string]any {
			return map[string]any{"unit_name": "token", "unit_size": 1000000, "unit_price_usd": value * float64(factor.Load())}
		}
		details := map[string]any{"t_input": unit(.25), "a_input": unit(.5), "output": unit(1.5)}
		if badAudio.Load() {
			details["a_input"].(map[string]any)["unit_name"] = "second"
		}
		rule := map[string]any{"input_range": []int{0, 1000000}, "output_range": []int{0, 64000}, "details_v2": details}
		writeJSON(w, map[string]any{"status": true, "data": []any{map[string]any{"id": "modal-price-base", "issuer": map[string]any{"name": "Google"}, "model_constraints": map[string]any{"context_length": 1000000, "max_completion_tokens": 64000}, "pricing_rules_v2": []any{rule}}}})
	}))
	defer feed.Close()
	t.Setenv("XHUB_PRICE_FEED_URL", feed.URL)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	body := map[string]any{"model_name": "modal-price-deployment", "litellm_params": map[string]any{"model": "modal-price-upstream", "api_base": h.credentialAPIBase(), "api_key": "sk-modal-price-fixture", "custom_llm_provider": "openai"}, "model_info": map[string]any{"transport": "bypass_openai_chat", "endpoint_types": []string{"chat"}, "base_model": "modal-price-base", "pricing_source": "catalog"}}
	created := h.ok("POST", "/model/new", admin, body).json()
	id := created["model_info"].(map[string]any)["id"].(string)
	t.Cleanup(func() { h.do("POST", "/model/delete", admin, map[string]any{"id": id}) })
	if rates := created["litellm_params"].(map[string]any)["rates"].([]any); len(rates) != 3 {
		t.Fatalf("新建部署没有固定完整模态报价: %v", rates)
	}
	// 公开卡片须使用已确认的同一份完整价表，不能展示秘密或用文字单价冒充音频价。
	assertCard := func(multiplier float64) {
		t.Helper()
		response := h.ok("GET", "/model/available", tenant.session, nil)
		if strings.Contains(response.text(), "sk-modal-price-fixture") {
			t.Fatal("价格卡片泄漏上游凭据")
		}
		for _, card := range listField(response.json(), "data") {
			if card["id"] != "modal-price-deployment" {
				continue
			}
			rates := listField(card, "rates")
			if len(rates) != 3 {
				t.Fatalf("公开卡片没有完整三项费率: %v", card)
			}
			seen := map[string]float64{}
			for _, rate := range rates {
				seen[fmt.Sprint(rate["side"])+"/"+fmt.Sprint(rate["variant"])] = numberOrZero(rate["usd"])
			}
			if math.Abs(seen["input/text"]-.25e-6*multiplier) > 1e-15 || math.Abs(seen["input/a"]-.5e-6*multiplier) > 1e-15 {
				t.Fatalf("公开文字/音频价与冻结报价不符: %v", card)
			}
			return
		}
		t.Fatal("缺少刚创建的模型卡片")
	}
	assertCard(1)
	oldSnapshots := map[string]string{}
	sequence := 0
	// 每次发唯一请求并查询真实落盘账单；测试上游只改变用量，不改变模型价格或历史请求。
	call := func(name string, details map[string]any, requestField string, stream bool, want float64) {
		t.Helper()
		sequence++
		usage := map[string]any{"prompt_tokens": 40, "completion_tokens": 2}
		if details != nil {
			usage["prompt_tokens_details"] = details
		}
		h.usageOverride("modal-price-upstream", usage)
		request := chatRequest("modal-price-deployment", fmt.Sprintf("Verify modal pricing %s %d.", name, sequence))
		if requestField == "audio" {
			request["modalities"] = []string{"audio"}
		}
		if requestField == "unknown" {
			request["future_paid_feature"] = true
		}
		if stream {
			request["stream"] = true
			request["stream_options"] = map[string]any{"include_usage": true}
		}
		reply := h.ok("POST", "/v1/chat/completions", tenant.key, request)
		requestID := reply.header("x-litellm-call-id")
		bill := breakdownOf(t, h, admin, requestID)
		status := "priced"
		if want == 0 {
			status = "unpriced"
		}
		if bill["pricing_status"] != status || math.Abs(numberOrZero(bill["total_cost"])-want) > 1e-15 {
			t.Fatalf("%s 模态计费状态/金额错误: %v want=%g", name, bill, want)
		}
		if want > 0 {
			found := false
			for _, rate := range listField(bill, "applied") {
				if rate["side"] == "input" {
					found = rate["variant"] == "text" && rate["source_key"] == "t_input" && numberOrZero(rate["quantity"]) == 40
				}
			}
			if !found {
				t.Fatalf("%s 账单丢失文字费率与用量证据: %v", name, bill)
			}
		} else if reply.header("x-litellm-response-cost") != "" {
			t.Fatalf("未计价不能返回免费金额响应头: %s", reply.describe())
		}
		var saved string
		if err := h.store.DB.QueryRow(`SELECT price_snapshot FROM usage_events WHERE request_id=$1`, requestID).Scan(&saved); err != nil {
			t.Fatal(err)
		}
		oldSnapshots[requestID] = saved
	}
	call("ordinary", map[string]any{"text_tokens": 40}, "", false, .000013)
	call("stream", map[string]any{"text_tokens": 40}, "", true, .000013)
	call("missing details", nil, "", false, 0)
	call("partial text", map[string]any{"text_tokens": 39}, "", false, 0)
	call("audio usage", map[string]any{"text_tokens": 40, "audio_tokens": 1}, "", false, 0)
	call("image usage", map[string]any{"text_tokens": 39, "image_tokens": 1}, "", false, 0)
	call("cache usage", map[string]any{"text_tokens": 40, "cached_tokens": 1}, "", false, 0)
	call("audio request", map[string]any{"text_tokens": 40}, "audio", false, 0)
	call("unknown request", map[string]any{"text_tokens": 40}, "unknown", false, 0)
	factor.Store(2)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	assertCard(1)
	call("before confirmation", map[string]any{"text_tokens": 40}, "", false, .000013)
	var selected map[string]any
	for _, row := range listField(h.ok("GET", "/price/deployments", admin, nil).json(), "deployments") {
		if row["id"] == id {
			if row["changed"] != true || row["reason"] != "" || len(listField(row, "proposed")) != 3 {
				t.Fatalf("模态价更新预览不完整: %v", row)
			}
			selected = map[string]any{"id": id, "version": row["version"]}
		}
	}
	if selected == nil {
		t.Fatal("模态部署缺少可确认的新价预览")
	}
	if denied := h.do("POST", "/price/deployments/apply", tenant.session, map[string]any{"items": []any{selected}}); denied.status != 403 {
		t.Fatalf("普通用户不应确认调价: %s", denied.describe())
	}
	h.ok("POST", "/price/deployments/apply", admin, map[string]any{"items": []any{selected}})
	assertCard(2)
	call("after confirmation", map[string]any{"text_tokens": 40}, "", false, .000026)
	badAudio.Store(true)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	body["model_name"] = "rejected-modal-price"
	if response := h.do("POST", "/model/new", admin, body); response.status != 400 {
		t.Fatalf("坏音频报价不能因测试只含文字而被接受: %s", response.describe())
	}
	for requestID, before := range oldSnapshots {
		var after string
		if err := h.store.DB.QueryRow(`SELECT price_snapshot FROM usage_events WHERE request_id=$1`, requestID).Scan(&after); err != nil || before != after {
			t.Fatalf("调价改写了历史账单 %s: %v", requestID, err)
		}
	}
}
