package regression

import (
	"net/http"
	"sync/atomic"
	"testing"
)

// haikuPriceRule 构造官方美元分档的合成部署配置；参数为含首尾的输入区间及五项百万 Token 费率。
// 用于真实网关回归，返回管理 API 原始价目形状，不写目录或访问供应商。
func haikuPriceRule(low, high int, prices [5]float64) map[string]any {
	details := map[string]any{}
	for i, side := range []string{"ncache", "output", "cache", "c_cache", "c_1h_cache"} {
		details[side] = map[string]any{"unit_name": "token", "unit_size": 1_000_000, "unit_price_usd": prices[i]}
	}
	return map[string]any{"input_range": []int{low, high}, "output_range": []int{0, 128_000}, "details_v2": details}
}

// TestHaikuIntegerTiersMessages 验证管理员保存的手工分档，在标准和 bypass Messages 上按总输入选择官方价。
// 参数 t 为测试上下文；本地上游返回带缓存的实测用量，核对 HTTP、持久化费用明细与单次扣费；
// 两套入口使用独立 schema，完成后删除模型和凭据及用量数据。
func TestHaikuIntegerTiersMessages(t *testing.T) {
	for _, endpoint := range []string{"/v1/messages", "/bypass/anthropic/v1/messages"} {
		t.Run(endpoint, func(t *testing.T) {
			var input atomic.Int64
			var calls atomic.Int64
			upstream := http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				calls.Add(1)
				if req.URL.Path != "/v1/messages" || req.Header.Get("x-api-key") != "local-key" {
					t.Errorf("价格变更不应改变原生 Messages 路径或凭据: %s", req.URL.Path)
				}
				usage := map[string]any{"input_tokens": input.Load(), "output_tokens": 8, "cache_read_input_tokens": 60_000, "cache_creation_input_tokens": 20_000,
					"cache_creation": map[string]any{"ephemeral_5m_input_tokens": 12_000, "ephemeral_1h_input_tokens": 8_000}}
				reply := map[string]any{"id": "msg_fixture", "type": "message", "role": "assistant", "model": "fixture", "stop_reason": "end_turn",
					"content": []any{map[string]any{"type": "text", "text": "Hello."}}, "usage": usage}
				writeJSON(w, reply)
			})
			h, owner, admin, id := historyHarness(t, "messages", upstream)
			t.Cleanup(func() { h.ok(http.MethodPost, "/model/delete", admin, map[string]any{"id": id}) })
			params := map[string]any{"pricing_rules_v2": []any{
				haikuPriceRule(0, 100_000, [5]float64{.10, .50, .01, .125, .20}),
				haikuPriceRule(100_001, 1_000_000, [5]float64{.50, 2.50, .05, .625, 1.00}),
			}}
			h.ok(http.MethodPost, "/model/update", admin, map[string]any{"id": id, "litellm_params": params})
			for _, tc := range []struct {
				name               string
				ordinary           int64
				total, read, write float64
			}{
				{"Below", 19_999, .0057039, .0006, .0031},
				{"At", 20_000, .005704, .0006, .0031},
				{"Above", 20_001, .0285205, .003, .0155},
			} {
				t.Run(tc.name, func(t *testing.T) {
					input.Store(tc.ordinary)
					balance, previousCalls := h.moneyOf(t, owner), calls.Load()
					body := map[string]any{"model": "history-model", "max_tokens": 8, "messages": []any{map[string]any{"role": "user", "content": tc.name + " the boundary."}}}
					got := h.ok(http.MethodPost, endpoint, owner.key, body)
					if calls.Load() != previousCalls+1 || !h.moneyOf(t, owner).grewBy(balance, tc.total) {
						t.Fatalf("分档应只请求和结算一次，期望费用 %.9f: %s", tc.total, got.describe())
					}
					h.flushSpend()
					log := h.ok(http.MethodGet, "/spend/logs/ui/"+got.header("X-LiteLLM-Call-Id"), admin, nil).json()
					bill := log["metadata"].(map[string]any)["cost_breakdown"].(map[string]any)
					for k, want := range map[string]float64{"total_cost": tc.total, "cache_read_cost": tc.read, "cache_creation_cost": tc.write} {
						if n, ok := floatField(bill, k); !ok || !nearlyEqual(n, want) {
							t.Fatalf("分档账单 %s 期望 %.9f: %+v", k, want, bill)
						}
					}
					if bill["pricing_status"] != "priced" {
						t.Fatalf("合法档位未结算: %+v", bill)
					}
				})
			}
		})
	}
}
