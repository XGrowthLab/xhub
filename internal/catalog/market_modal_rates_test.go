package catalog

import (
	"encoding/json"
	"math"
	"testing"
)

// modalMarketRow 提供独立的单档文本/音频报价；参数为测试句柄，返回可修改副本，解析失败终止测试。
// 仅使用合成目录，不读取实时市场或产生持久数据。
func modalMarketRow(t *testing.T) map[string]any {
	t.Helper()
	var row map[string]any
	err := json.Unmarshal([]byte(`{"max_input_tokens":1000000,"max_output_tokens":64000,"pricing_rules_v2":[{"input_range":[0,1000000],"output_range":[0,64000],"details_v2":{"t_input":{"unit_name":"token","unit_size":1000000,"unit_price_usd":0.25},"a_input":{"unit_name":"token","unit_size":1000000,"unit_price_usd":0.5},"output":{"unit_name":"token","unit_size":1000000,"unit_price_usd":1.5}}}]}`), &row)
	if err != nil {
		t.Fatal(err)
	}
	return row
}

// TestMarketTextAudioRates 验证单档模态报价完整保留且不接纳缺价、混价和未知维度；所有输入均为内存副本，无需清理。
// 文本与音频仍分别为 text/a，坏音频价不能因本轮只测文字而被忽略，未知多档不得扩大支持范围。
func TestMarketTextAudioRates(t *testing.T) {
	for _, tc := range []struct {
		name string
		edit func(map[string]any)
		ok   bool
	}{
		{"complete", func(map[string]any) {}, true},
		{"zero audio", func(d map[string]any) { d["a_input"].(map[string]any)["unit_price_usd"] = float64(0) }, true},
		{"missing audio", func(d map[string]any) { delete(d, "a_input") }, false},
		{"missing text", func(d map[string]any) { delete(d, "t_input") }, false},
		{"missing output", func(d map[string]any) { delete(d, "output") }, false},
		{"search cannot replace output", func(d map[string]any) {
			delete(d, "output")
			d["web_search_req"] = map[string]any{"unit_name": "time", "unit_size": float64(1), "unit_price_usd": .014}
		}, false},
		{"missing USD", func(d map[string]any) { delete(d["a_input"].(map[string]any), "unit_price_usd") }, false},
		{"negative audio", func(d map[string]any) { d["a_input"].(map[string]any)["unit_price_usd"] = float64(-1) }, false},
		{"audio seconds", func(d map[string]any) { d["a_input"].(map[string]any)["unit_name"] = "second" }, false},
		{"mixed ordinary", func(d map[string]any) { d["input"] = d["t_input"] }, false},
		{"unknown image", func(d map[string]any) { d["i_input"] = d["t_input"] }, false},
		{"unknown condition", func(d map[string]any) { d["a_input"].(map[string]any)["condition"] = "batch" }, false},
		{"ambiguous cache", func(d map[string]any) { d["cache"] = d["t_input"] }, false},
		{"search separately metered", func(d map[string]any) {
			d["web_search_req"] = map[string]any{"unit_name": "time", "unit_size": float64(1), "unit_price_usd": .014}
		}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			row := modalMarketRow(t)
			tc.edit(row["pricing_rules_v2"].([]any)[0].(map[string]any)["details_v2"].(map[string]any))
			rates, reason := MarketRates(row)
			if (reason == "") != tc.ok {
				t.Fatalf("模态市场价支持错误: rates=%+v reason=%s", rates, reason)
			}
			if tc.ok {
				seen := map[string]Rate{}
				for _, rate := range rates {
					seen[rate.SourceKey] = rate
				}
				if seen["t_input"].Variant != "text" || math.Abs(seen["t_input"].USD-.25e-6) > 1e-15 || seen["a_input"].Variant != "a" || seen["a_input"].Side != "input" {
					t.Fatalf("模态价被压平或音频变体与旧快照不兼容: %+v", rates)
				}
			}
		})
	}
}

// TestMarketTextAudioTiersRemainUnsupported 验证新增单档解析不会顺带开放模态与上下文多档组合；纯内存无需清理。
func TestMarketTextAudioTiersRemainUnsupported(t *testing.T) {
	row := modalMarketRow(t)
	row["source"] = MarketURL
	rule := row["pricing_rules_v2"].([]any)[0].(map[string]any)
	rule["input_range"] = []int{0, 100000}
	other := map[string]any{"input_range": []int{100000, 1000000}, "output_range": []int{0, 64000}, "details_v2": rule["details_v2"]}
	row["pricing_rules_v2"] = []any{rule, other}
	if tiers, reason := MarketTiers(row); reason != "unsupported_pricing" || len(tiers) != 0 {
		t.Fatalf("未支持的模态分档被接受: %+v %s", tiers, reason)
	}
}
