package catalog

import (
	"encoding/json"
	"math"
	"os"
	"testing"
)

// TestMarketRatesExplicitCacheAlias 验证同价显式缓存只产生一个可执行读取桶，原始规则不变。
// 正常、零价、不同单位大小及失败条件均用独立内存记录，不访问上游，无需清理。
func TestMarketRatesExplicitCacheAlias(t *testing.T) {
	fixture := `{"pricing_rules_v2":[{"input_range":[0,-1],"output_range":[0,-1],"details_v2":{"ncache":{"unit_name":"token","unit_size":1000000,"unit_price_usd":1},"output":{"unit_name":"token","unit_size":1000000,"unit_price_usd":5},"cache":{"unit_name":"token","unit_size":1000000,"unit_price_usd":0.1},"ex_cache":{"unit_name":"token","unit_size":1000000,"unit_price_usd":0.1}}}]}`
	for _, tc := range []struct {
		name      string
		edit      func(map[string]any)
		supported bool
	}{
		{"same", func(d map[string]any) {}, true},
		{"scaled units", func(d map[string]any) {
			d["ex_cache"].(map[string]any)["unit_size"] = 1000.
			d["ex_cache"].(map[string]any)["unit_price_usd"] = .0001
		}, true},
		{"free", func(d map[string]any) {
			d["cache"].(map[string]any)["unit_price_usd"] = 0.
			d["ex_cache"].(map[string]any)["unit_price_usd"] = 0.
		}, true},
		{"different price", func(d map[string]any) { d["ex_cache"].(map[string]any)["unit_price_usd"] = .2 }, false},
		{"tiny difference", func(d map[string]any) { d["ex_cache"].(map[string]any)["unit_price_usd"] = math.Nextafter(.1, 1) }, false},
		{"missing normal cache", func(d map[string]any) { delete(d, "cache") }, false},
		{"missing USD", func(d map[string]any) { delete(d["ex_cache"].(map[string]any), "unit_price_usd") }, false},
		{"different unit", func(d map[string]any) { d["ex_cache"].(map[string]any)["unit_name"] = "request" }, false},
		{"unknown condition", func(d map[string]any) { d["ex_cache"].(map[string]any)["condition"] = "batch" }, false},
		{"batch still unsupported", func(d map[string]any) { d["bi_input"] = d["ncache"] }, false},
		{"audio still unsupported", func(d map[string]any) { d["a_input"] = d["ncache"] }, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var row map[string]any
			if err := json.Unmarshal([]byte(fixture), &row); err != nil {
				t.Fatal(err)
			}
			details := row["pricing_rules_v2"].([]any)[0].(map[string]any)["details_v2"].(map[string]any)
			tc.edit(details)
			before, _ := json.Marshal(row)
			rates, reason := MarketRates(row)
			if (reason == "") != tc.supported {
				t.Fatalf("同价别名支持边界错误：rates=%+v reason=%q", rates, reason)
			}
			if tc.supported {
				count := 0
				for _, rate := range rates {
					if rate.Side == "cache_read" {
						count++
						if rate.SourceKey != "cache" {
							t.Fatal("执行费率必须保留唯一普通缓存桶")
						}
					}
				}
				if count != 1 {
					t.Fatalf("缓存读取被重复计价，桶数%d", count)
				}
			}
			after, _ := json.Marshal(row)
			if string(before) != string(after) {
				t.Fatal("别名转换修改了原始价格证据")
			}
		})
	}
}

// TestSameTokenUnitPriceInvalid 验证精确比较器拒绝非法计价单位和非有限值，不能通过除法默认值变成免费。
// 纯函数覆盖负值、零单位、非整数单位、NaN和无穷；不需要外部资源清理。
func TestSameTokenUnitPriceInvalid(t *testing.T) {
	valid := feedUnit{UnitName: "token", UnitSize: 1000, UnitPriceUSD: .1}
	for _, bad := range []feedUnit{{UnitName: "token", UnitSize: 0, UnitPriceUSD: 0}, {UnitName: "token", UnitSize: .5, UnitPriceUSD: .1}, {UnitName: "token", UnitSize: 1000, UnitPriceUSD: -1}, {UnitName: "token", UnitSize: math.Inf(1), UnitPriceUSD: .1}, {UnitName: "token", UnitSize: 1000, UnitPriceUSD: math.NaN()}} {
		if SameTokenUnitPrice(valid.UnitPriceUSD, valid.UnitSize, bad.UnitPriceUSD, bad.UnitSize) || SameTokenUnitPrice(bad.UnitPriceUSD, bad.UnitSize, valid.UnitPriceUSD, valid.UnitSize) {
			t.Fatalf("非法缓存报价被当成同价：%+v", bad)
		}
	}
}

// TestMarketExplicitCachePublicFixture 验证真实Modelink公开价卡：Qwen3.8同价可绑定，Qwen3.7不同价和Qwen4的batch仍拒绝。
// fixture为2026-12-02读取的公开定价字段，不含凭据；另用明确合成的同价三档验证完整快照，离线运行无数据清理。
func TestMarketExplicitCachePublicFixture(t *testing.T) {
	raw, err := os.ReadFile("testdata/modelink-explicit-cache.json")
	if err != nil {
		t.Fatal(err)
	}
	doc, err := BuildPriceDocument(raw)
	if err != nil {
		t.Fatal(err)
	}
	row := doc.Models["qwen/qwen3.7-flash"]
	if tiers, reason := MarketTiers(row); reason != "unsupported_pricing" || len(tiers) != 0 {
		t.Fatalf("真实Qwen3.7显式缓存约半价，不能折叠为普通缓存：%+v %s", tiers, reason)
	}
	// 以下是明确合成的同价三档：只在内存副本设置同价，不改真实fixture，不宣称实际Qwen3.7可用。
	rawRow, _ := json.Marshal(row)
	var copied map[string]any
	if err := json.Unmarshal(rawRow, &copied); err != nil {
		t.Fatal(err)
	}
	row = copied
	for _, rawRule := range row["pricing_rules_v2"].([]any) {
		details := rawRule.(map[string]any)["details_v2"].(map[string]any)
		details["ex_cache"].(map[string]any)["unit_price_usd"] = details["cache"].(map[string]any)["unit_price_usd"]
	}
	before, _ := json.Marshal(row)
	tiers, reason := MarketTiers(row)
	if reason != "" || len(tiers) != 3 {
		t.Fatalf("合成同价完整三档绑定失败：%d %s", len(tiers), reason)
	}
	for _, tier := range tiers {
		count := 0
		for _, rate := range tier.Rates {
			if rate.Side == "cache_read" {
				count++
			}
		}
		if count != 1 {
			t.Fatalf("三档缓存重复桶：%+v", tier)
		}
	}
	after, _ := json.Marshal(row)
	if string(before) != string(after) {
		t.Fatal("公开原始报价不应改变")
	}
	if original, _ := json.Marshal(doc.Models["qwen/qwen3.7-flash"]); string(original) != string(rawRow) {
		t.Fatal("合成同价用例修改了公开目录原文")
	}
	if rates, reason := MarketRates(doc.Models["qwen/qwen3.8-flash-next"]); reason != "" || len(rates) != 4 {
		t.Fatalf("Qwen3.8普通/缓存读取/缓存写入/输出单价未保留：%+v %q", rates, reason)
	}
	if _, reason := MarketRates(doc.Models["qwen/qwen4-max"]); reason != "unsupported_pricing" {
		t.Fatalf("本修复不应放宽batch限制：%s", reason)
	}
}

// TestEquivalentExplicitCachePriceWindows 验证分时覆盖不能被全天同价别名掩盖，两个缓存键的完整原文必须可解释。
// 覆盖峰/谷单独存在、完整窗口同价或异价、缺字段和未知条件；纯内存运行，不持久化也无需清理。
func TestEquivalentExplicitCachePriceWindows(t *testing.T) {
	for _, tc := range []struct {
		name    string
		windows []string
		price   float64
	}{
		{"peak equal", []string{"cache_peak"}, .1},
		{"offpeak equal", []string{"cache_offpeak"}, .1},
		{"peak differs", []string{"cache_peak"}, .2},
		{"offpeak differs", []string{"cache_offpeak"}, .2},
		{"both equal remain unsupported", []string{"cache_peak", "cache_offpeak"}, .1},
		{"both differ", []string{"cache_peak", "cache_offpeak"}, .2},
	} {
		t.Run(tc.name, func(t *testing.T) {
			unit := func(price float64) map[string]any {
				return map[string]any{"unit_name": "token", "unit_size": 1000., "unit_price_usd": price}
			}
			details := map[string]any{"ncache": unit(1), "output": unit(5), "cache": unit(.1), "ex_cache": unit(.1)}
			for _, key := range tc.windows {
				details[key] = unit(tc.price)
			}
			if EquivalentExplicitCachePrice(details) {
				t.Fatal("有分时缓存覆盖时不能只凭全天价合并显式缓存")
			}
			row := map[string]any{"pricing_rules_v2": []any{map[string]any{"input_range": []int{0, -1}, "output_range": []int{0, -1}, "details_v2": details}}}
			if _, reason := MarketRates(row); reason != "unsupported_pricing" {
				t.Fatalf("目录分时别名应明确拒绝，got=%q", reason)
			}
		})
	}
	for _, details := range []map[string]any{nil, {}, {"cache": "not an object"}, {"cache": map[string]any{"unit_name": "request"}}, {"cache": map[string]any{"unit_name": "token", "unit_size": 1000., "unit_price_usd": "0.1"}}, {"cache": map[string]any{"unit_name": "token", "unit_size": 1000., "unit_price_usd": .1, "condition": "batch"}}} {
		if EquivalentExplicitCachePrice(details) {
			t.Fatal("不完整/未知缓存报价不能按别名通过")
		}
	}
}
