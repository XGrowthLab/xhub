package regression

import (
	"fmt"
	"math"
	"testing"

	"github.com/sunqirui1987/xhub/internal/catalog"
)

// TestSoftMixedTokenPricesHTTP 验证真实管理接口保存完整混合报价后，标准文字/视觉/缓存均按实时价落盘，未知音频仍未计价。
// 独占PG与内置上游返回精确用量，包含同价缓存和分时冲突失败；删除部署及harness回收schema，保留原费率证据。
func TestSoftMixedTokenPricesHTTP(t *testing.T) {
	h := newHarness(t)
	admin := h.adminSession()
	tenant := h.provision(t, admin, "mixed-token")
	rates := []catalog.Rate{
		{Measure: "token", Side: "input", Variant: "uncached", SourceKey: "ncache", Window: "all", UnitSize: 1000, USD: 1e-6},
		{Measure: "token", Side: "output", SourceKey: "output", Window: "all", UnitSize: 1000, USD: 2e-6},
		{Measure: "token", Side: "cache_read", SourceKey: "cache", Window: "all", UnitSize: 1000, USD: 1e-7},
		{Measure: "token", Side: "cache_read", Variant: "ex", SourceKey: "ex_cache", Window: "all", UnitSize: 1000, USD: 1e-7},
		{Measure: "token", Side: "batch_input", SourceKey: "bi_input", Window: "all", UnitSize: 1000, USD: 5e-7},
		{Measure: "token", Side: "batch_output", SourceKey: "bi_output", Window: "all", UnitSize: 1000, USD: 1e-6},
		{Measure: "token", Side: "input", Variant: "a", SourceKey: "a_input", Window: "all", UnitSize: 1000, USD: 9e-6},
	}
	created := h.ok("POST", "/model/new", admin, map[string]any{"model_name": "mixed-token-price", "litellm_params": map[string]any{"model": "mixed-token-upstream", "api_base": h.credentialAPIBase(), "api_key": "fixture", "custom_llm_provider": "openai", "rates": rates}, "model_info": map[string]any{"transport": "bypass_openai_chat", "endpoint_types": []string{"chat"}, "pricing_source": "manual"}}).json()
	id := created["model_info"].(map[string]any)["id"].(string)
	t.Cleanup(func() { h.do("POST", "/model/delete", admin, map[string]any{"id": id}) })
	for _, tc := range []struct {
		name                        string
		vision, audio, unknownAudio bool
		cached                      int
		want                        float64
	}{
		{"ordinary", false, false, false, 0, .00012},
		{"cache", false, false, false, 20, .000102},
		{"vision", true, false, false, 0, .00012},
		{"reported audio", false, true, false, 0, 0},
		{"audio request without split", false, false, true, 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			details := map[string]any{"cached_tokens": tc.cached}
			if tc.vision {
				details["text_tokens"], details["image_tokens"] = 30, 70
			}
			if tc.audio {
				details["audio_tokens"] = 70
			}
			h.usageOverride("mixed-token-upstream", map[string]any{"prompt_tokens": 100, "completion_tokens": 10, "prompt_tokens_details": details})
			body := chatRequest("mixed-token-price", "Verify "+tc.name+" accounting.")
			if tc.vision {
				body["messages"] = []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": "Describe the image."}, map[string]any{"type": "image_url", "image_url": map[string]any{"url": "data:image/png;base64,AQ=="}}}}}
			}
			if tc.unknownAudio {
				body["modalities"] = []string{"audio"}
			}
			reply := h.ok("POST", "/v1/chat/completions", tenant.key, body)
			bill := breakdownOf(t, h, admin, reply.header("x-litellm-call-id"))
			if math.Abs(numberOrZero(bill["total_cost"])-tc.want) > 1e-12 {
				t.Fatalf("真实混合报价金额错误：%v want=%g", bill, tc.want)
			}
			wantStatus := "priced"
			if tc.want == 0 {
				wantStatus = "unpriced"
			}
			if bill["pricing_status"] != wantStatus {
				t.Fatalf("未定价不能冒充免费：%v", bill)
			}
			for _, applied := range listField(bill, "applied") {
				if applied["variant"] == "a" || applied["variant"] == "ex" || applied["side"] == "batch_input" || applied["side"] == "batch_output" {
					t.Fatalf("非当前维度被收费：%v", applied)
				}
			}
		})
	}
	// 有分时或更高优先缓存价时，不能仅凭全天cache/ex_cache相等折叠。
	for _, variant := range []string{"cache_read", "input_cached"} {
		t.Run("conflict "+variant, func(t *testing.T) {
			extra := catalog.Rate{Measure: "token", Side: "cache_read", Window: "peak", SourceKey: "cache_peak", UnitSize: 1000, USD: 2e-7}
			if variant == "input_cached" {
				extra.Side = "input"
				extra.Variant = "cached"
				extra.Window = "all"
				extra.SourceKey = "legacy_cached"
			}
			h.ok("POST", "/model/update", admin, map[string]any{"id": id, "litellm_params": map[string]any{"rates": append(append([]catalog.Rate{}, rates...), extra)}})
			h.usageOverride("mixed-token-upstream", map[string]any{"prompt_tokens": 100, "completion_tokens": 10, "prompt_tokens_details": map[string]any{"cached_tokens": 20}})
			reply := h.ok("POST", "/v1/chat/completions", tenant.key, chatRequest("mixed-token-price", fmt.Sprintf("Verify conflicting cache %s.", variant)))
			bill := breakdownOf(t, h, admin, reply.header("x-litellm-call-id"))
			if bill["pricing_status"] != "unpriced" {
				t.Fatalf("缓存冲突被猜价：%v", bill)
			}
		})
	}
}
