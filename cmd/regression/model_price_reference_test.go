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

// TestModelPriceReferenceRealGateway 验证授权模型的当前参考、独立倍率、市场更新和存储失败降级。
// 真实 HTTP 路由、隔离 PG 与本地上游贯穿价格查询和收费；目录更新只能改变参考，现价及真实调用费用必须不变。
// fixture 目录在 Cleanup 恢复，部署显式删除并验证，harness 回收独占 schema 与服务。
func TestModelPriceReferenceRealGateway(t *testing.T) {
	before := catalog.PriceDocument{Version: 1, Source: catalog.PriceSource(), GeneratedAt: catalog.PriceGeneratedAt(), Models: catalog.CostMap(), Providers: catalog.Providers()}
	t.Cleanup(func() { _, _ = catalog.ApplyDocument(before) })
	h := newHarness(t)
	admin := h.adminSession()
	tenant := h.provision(t, admin, "reference-reader")
	var factor atomic.Int64
	factor.Store(1)
	feed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f := float64(factor.Load())
		unit := func(value float64) map[string]any {
			return map[string]any{"unit_name": "token", "unit_size": 1000000, "unit_price_usd": value * f, "unit_price": value * f * 7}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"status": true, "data": []any{map[string]any{
			"id": "fixture-reference-base", "issuer": map[string]any{"name": "OpenAI"},
			"model_constraints": map[string]any{"context_length": 128000, "max_tokens": 20000},
			"pricing_rules_v2":  []any{map[string]any{"input_range": []int{0, -1}, "output_range": []int{0, -1}, "details_v2": map[string]any{"ncache": unit(2), "output": unit(6)}}},
		}}})
	}))
	defer feed.Close()
	t.Setenv("XHUB_PRICE_FEED_URL", feed.URL)
	// 本地供应商载入的是合成目录；在独占测试库显式装载可信来源 fixture，不能为测试放宽产品的来源校验。
	seedReferenceSource := func() {
		t.Helper()
		result, err := h.store.DB.Exec(`UPDATE proxy_config SET value_json=jsonb_set(value_json::jsonb,'{source}',to_jsonb($1::text))::text WHERE namespace='market_snapshot' AND key='catalog'`, catalog.MarketURL)
		if err != nil {
			t.Fatal(err)
		}
		if rows, _ := result.RowsAffected(); rows != 1 {
			t.Fatal("隔离参考目录 fixture 未装载")
		}
	}
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	seedReferenceSource()
	created := h.ok("POST", "/model/new", admin, map[string]any{
		"model_name": "reference-current", "litellm_params": map[string]any{
			"model": "reference-upstream", "api_base": h.credentialAPIBase(), "api_key": "sk-reference-private", "custom_llm_provider": "openai",
			"input_cost_per_token": .000001, "output_cost_per_token": .000012,
		},
		"model_info": map[string]any{"transport": "bypass_openai_chat", "endpoint_types": []string{"chat"}, "pricing_source": "manual", "base_model": "fixture-reference-base"},
	})
	id := created.json()["model_info"].(map[string]any)["id"].(string)
	t.Cleanup(func() { h.do("POST", "/model/delete", admin, map[string]any{"id": id}) })
	// 用普通租户会话读取真实公开合同，确保只返回安全参考，不暴露供应商凭据。
	visible := func() map[string]any {
		t.Helper()
		response := h.ok("GET", "/model/available", tenant.session, nil)
		if strings.Contains(string(response.body), "sk-reference-private") || strings.Contains(string(response.body), "api_key") {
			t.Fatal("模型参考接口泄漏凭据")
		}
		for _, row := range listField(response.json(), "data") {
			if row["id"] == "reference-current" {
				return row
			}
		}
		t.Fatal("已授权模型未返回")
		return nil
	}
	// 每侧倍率必须从同一次目录快照独立计算；不会用输入倍率覆盖输出或宣称历史官价。
	assertReference := func(inputRatio, outputRatio float64) {
		t.Helper()
		row := visible()
		ref := row["price_reference"].(map[string]any)
		if ref["status"] != "available" || ref["source"] != catalog.MarketURL || ref["model_id"] != "fixture-reference-base" || ref["generated_at"] == "" {
			t.Fatalf("来源合同错误: %+v", ref)
		}
		for _, raw := range ref["rates"].([]any) {
			rate := raw.(map[string]any)
			want := inputRatio
			if rate["side"] == "output" {
				want = outputRatio
			}
			if math.Abs(rate["relative_multiplier"].(float64)-want) > 1e-12 {
				t.Fatalf("倍率错误: %+v want=%g", rate, want)
			}
			if rate["original_quote"].(map[string]any)["currency"] != "CNY" {
				t.Fatal("原币报价丢失")
			}
		}
		if row["input_price"] != float64(1) || row["output_price"] != float64(12) {
			t.Fatalf("参考覆盖了当前单价: %+v", row)
		}
	}
	if denied := h.do("GET", "/model/available", "sk-invalid", nil); denied.status != 401 {
		t.Fatal("价格参考绕过鉴权")
	}
	assertReference(.5, 2)
	sequence := 0
	// 真实数据面使用固定 usage，读取参考和来源变化都不得改变实际收费。
	assertCharge := func() {
		t.Helper()
		sequence++
		response := h.ok("POST", "/v1/chat/completions", tenant.key, chatRequest("reference-current", fmt.Sprintf("Check reference display %d.", sequence)))
		if got := parseFloatOrZero(response.header("x-litellm-response-cost")); math.Abs(got-.000071) > 1e-12 {
			t.Fatalf("只读参考改变实际收费: %g", got)
		}
	}
	assertCharge()
	factor.Store(2)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	seedReferenceSource()
	assertReference(.25, 1)
	assertCharge()
	var raw string
	if err := h.store.DB.QueryRow(`SELECT value_json FROM proxy_config WHERE namespace='market_snapshot' AND key='catalog'`).Scan(&raw); err != nil {
		t.Fatal(err)
	}
	if _, err := h.store.DB.Exec(`UPDATE proxy_config SET value_json='invalid-json' WHERE namespace='market_snapshot' AND key='catalog'`); err != nil {
		t.Fatal(err)
	}
	ref := visible()["price_reference"].(map[string]any)
	if ref["reason"] != "source_unavailable" || ref["status"] != "unavailable" {
		t.Fatalf("坏目录未降级: %+v", ref)
	}
	assertCharge()
	if _, err := h.store.DB.Exec(`UPDATE proxy_config SET value_json=$1 WHERE namespace='market_snapshot' AND key='catalog'`, raw); err != nil {
		t.Fatal(err)
	}
	h.ok("POST", "/model/delete", admin, map[string]any{"id": id})
	for _, row := range listField(h.ok("GET", "/model/available", tenant.session, nil).json(), "data") {
		if row["id"] == "reference-current" {
			t.Fatal("测试部署删除后仍可见")
		}
	}
}
