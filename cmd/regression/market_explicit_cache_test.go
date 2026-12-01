package regression

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/sunqirui1987/xhub/internal/catalog"
)

// TestModelContractMarketExplicitCacheAlias 验证真实管理路由、PG快照和实际账单里的同价显式缓存三档。
// 合成目录明确同价，原文保留ex_cache，执行只计一次；改成不同价后拒绝新绑定，旧快照账单保持；harness清理schema/服务。
func TestModelContractMarketExplicitCacheAlias(t *testing.T) {
	before := catalog.PriceDocument{Version: 1, Models: catalog.CostMap(), Providers: catalog.Providers(), Source: catalog.PriceSource(), GeneratedAt: catalog.PriceGeneratedAt()}
	t.Cleanup(func() { _, _ = catalog.ApplyDocument(before) })
	h := newHarness(t)
	admin := h.adminSession()
	tenant := h.provision(t, admin, "explicit-cache")
	var different atomic.Bool
	var temporal atomic.Bool
	// 每档缓存普通价和显式价同价；原子开关用于失败路径，不改变已有冻结报价。
	feed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		unit := func(value float64) map[string]any {
			return map[string]any{"unit_name": "token", "unit_size": 1000000, "unit_price_usd": value}
		}
		rules := []any{}
		for i, bounds := range [][2]int{{0, 10}, {10, 20}, {20, -1}} {
			f := float64(i + 1)
			explicit := .1 * f
			if different.Load() {
				explicit *= .5
			}
			details := map[string]any{"ncache": unit(f), "output": unit(5), "cache": unit(.1 * f), "ex_cache": unit(explicit)}
			if temporal.Load() {
				details["cache_peak"], details["cache_offpeak"] = unit(.2*f), unit(.1*f)
			}
			rules = append(rules, map[string]any{"input_range": bounds, "output_range": []int{0, -1}, "details_v2": details})
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"status": true, "data": []any{map[string]any{"id": "explicit-cache-base", "issuer": map[string]any{"name": "OpenAI"}, "model_constraints": map[string]any{"context_length": 100, "max_completion_tokens": 20}, "pricing_rules_v2": rules}}})
	}))
	defer feed.Close()
	t.Setenv("XHUB_PRICE_FEED_URL", feed.URL)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	request := map[string]any{"model_name": "explicit-cache-deployment", "litellm_params": map[string]any{"model": "explicit-cache-upstream", "api_base": h.credentialAPIBase(), "api_key": "sk-synthetic-cache", "custom_llm_provider": "openai"}, "model_info": map[string]any{"transport": "bypass_openai_chat", "endpoint_types": []string{"chat"}, "base_model": "explicit-cache-base"}}
	created := h.ok("POST", "/model/new", admin, request).json()
	id := created["model_info"].(map[string]any)["id"].(string)
	t.Cleanup(func() { h.do("POST", "/model/delete", admin, map[string]any{"id": id}) })
	params := created["litellm_params"].(map[string]any)
	tiers := params["market_price_tiers"].([]any)
	if len(tiers) != 3 {
		t.Fatalf("三档不能截断：%v", tiers)
	}
	for _, raw := range params["pricing_rules_v2"].([]any) {
		if raw.(map[string]any)["details_v2"].(map[string]any)["ex_cache"] == nil {
			t.Fatal("冻结原文丢失显式缓存价证据")
		}
	}
	for _, raw := range tiers {
		count := 0
		for _, r := range raw.(map[string]any)["rates"].([]any) {
			if r.(map[string]any)["side"] == "cache_read" {
				count++
			}
		}
		if count != 1 {
			t.Fatalf("缓存重复执行桶：%v", raw)
		}
	}
	// 实际用量跨两条边界且带缓存命中，响应费用和持久化账单都不能重复加显式缓存。
	call := func(input int, want float64) {
		t.Helper()
		h.usageOverride("explicit-cache-upstream", map[string]any{"prompt_tokens": input, "completion_tokens": 1, "prompt_tokens_details": map[string]any{"cached_tokens": 5}})
		r := h.ok("POST", "/v1/chat/completions", tenant.key, chatRequest("explicit-cache-deployment", fmt.Sprintf("Verify explicit cache accounting at %d tokens.", input)))
		if got := parseFloatOrZero(r.header("x-litellm-response-cost")); math.Abs(got-want) > 1e-12 {
			t.Fatalf("三档缓存账单input=%d got=%g want=%g", input, got, want)
		}
		bill := breakdownOf(t, h, admin, r.header("x-litellm-call-id"))
		if got := numberOrZero(bill["total_cost"]); math.Abs(got-want) > 1e-12 {
			t.Fatalf("落盘缓存账单input=%d got=%g want=%g bill=%v", input, got, want, bill)
		}
		cacheBuckets := 0
		for _, item := range listField(bill, "applied") {
			if item["side"] == "cache_read" {
				cacheBuckets++
				if numberOrZero(item["quantity"]) != 5 {
					t.Fatalf("缓存命中用量不应重复：%v", item)
				}
			}
		}
		if cacheBuckets != 1 {
			t.Fatalf("持久化账单必须仅有一个缓存读取桶：%v", bill)
		}
	}
	call(10, .0000105)
	call(11, .000018)
	call(21, .0000545)
	different.Store(true)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	request["model_name"] = "rejected-explicit-cache-deployment"
	if r := h.do("POST", "/model/new", admin, request); r.status != 400 {
		t.Fatalf("不同价缺少独立计量时不应接受：%s", r.describe())
	}
	found := false
	for _, p := range listField(h.ok("GET", "/price/deployments", admin, nil).json(), "deployments") {
		if p["id"] == id {
			found = true
			if p["reason"] != "unsupported_pricing" {
				t.Fatalf("不兼容新报价应明确提示：%v", p)
			}
		}
	}
	if !found {
		t.Fatal("价格预览遗漏了待核对部署，不能当作不兼容断言通过")
	}
	// 全天cache与ex_cache同价但峰时覆盖异价时，真实创建接口仍必须拒绝，旧账单冻结不变。
	different.Store(false)
	temporal.Store(true)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	if r := h.do("POST", "/model/new", admin, request); r.status != 400 {
		t.Fatalf("分时缓存覆盖不能凭全天同价接受：%s", r.describe())
	}
	call(22, .0000575)
}
