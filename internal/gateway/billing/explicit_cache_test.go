package billing

import (
	"encoding/json"
	"math"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/catalog"
)

// TestExplicitCacheAliasFrozenBilling 验证同价显式缓存在真实软/硬预算计划中共用一个读取桶。
// 用内存三档覆盖两条边界及缓存命中；冻结后改原报价不影响账单，原始规则不被转换器修改，无需清理外部数据。
func TestExplicitCacheAliasFrozenBilling(t *testing.T) {
	rules := []map[string]any{tierRule(0, 30, 1), tierRule(30, 60, 2), tierRule(60, 200, 3)}
	for _, rule := range rules {
		details := rule["details_v2"].(map[string]any)
		details["ex_cache"] = details["cache"]
	}
	d := tierDeployment(rules...)
	d.ModelInfo["pricing_source"] = "catalog"
	d.LiteLLMParams["market_tier_semantics"] = "modelink_open_closed_v1"
	before, _ := json.Marshal(d)
	hard := tierPlan(t, d)
	soft := NewSoftPricePlan(d, time.Now())
	after, _ := json.Marshal(d)
	if string(before) != string(after) {
		t.Fatal("创建计费计划修改了原始价格证据")
	}
	rules[0]["details_v2"].(map[string]any)["ex_cache"] = tierUnit(99)
	for _, tc := range []struct {
		input int
		want  float64
	}{{30, .025}, {31, .052}, {60, .110}, {61, .168}} {
		raw := map[string]any{"prompt_tokens": tc.input, "completion_tokens": 2, "prompt_tokens_details": map[string]any{"cached_tokens": 10}}
		a, err := hard.Charge(catalog.Usage{PromptTokens: tc.input, CompletionTokens: 2, CachedTokens: 10})
		b, softErr := soft.Charge(raw)
		if err != nil || softErr != nil || math.Abs(a.Total-tc.want) > 1e-12 || math.Abs(b.Total-tc.want) > 1e-12 {
			t.Fatalf("三档同价缓存应只收费一次 input=%d hard=%+v soft=%+v want=%g err=%v/%v", tc.input, a, b, tc.want, err, softErr)
		}
	}
}

// TestBudgetTierExplicitCacheRejectsAmbiguity 验证执行解析器与目录同样拒绝不同价/缺价/未知条件，不退回首档或免费。
// 正常、等价单位、零价和失败输入独立构造内存报价；无网络、数据库或持久化副作用。
func TestBudgetTierExplicitCacheRejectsAmbiguity(t *testing.T) {
	for _, tc := range []struct {
		name string
		edit func(map[string]any)
		ok   bool
	}{
		{"equal", func(d map[string]any) {}, true},
		{"scaled unit", func(d map[string]any) {
			d["ex_cache"] = map[string]any{"unit_name": "token", "unit_size": 1000000., "unit_price_usd": 100.}
		}, true},
		{"zero", func(d map[string]any) { d["cache"] = tierUnit(0); d["ex_cache"] = tierUnit(0) }, true},
		{"different", func(d map[string]any) { d["ex_cache"] = tierUnit(.00005) }, false},
		{"tiny difference", func(d map[string]any) { d["ex_cache"].(map[string]any)["unit_price_usd"] = math.Nextafter(.1, 1) }, false},
		{"missing cache", func(d map[string]any) { delete(d, "cache") }, false},
		{"missing USD", func(d map[string]any) { delete(d["ex_cache"].(map[string]any), "unit_price_usd") }, false},
		{"missing ordinary USD", func(d map[string]any) { delete(d["cache"].(map[string]any), "unit_price_usd") }, false},
		{"unknown condition", func(d map[string]any) { d["ex_cache"].(map[string]any)["condition"] = "batch" }, false},
		{"ordinary condition", func(d map[string]any) { d["cache"].(map[string]any)["condition"] = "batch" }, false},
		{"wrong unit", func(d map[string]any) { d["ex_cache"].(map[string]any)["unit_name"] = "request" }, false},
		{"peak override", func(d map[string]any) { d["cache_peak"] = tierUnit(.0002); d["cache_offpeak"] = tierUnit(.0001) }, false},
		{"offpeak override", func(d map[string]any) { d["cache_peak"] = tierUnit(.0001); d["cache_offpeak"] = tierUnit(.0002) }, false},
		{"same windows conservative", func(d map[string]any) { d["cache_peak"] = tierUnit(.0001); d["cache_offpeak"] = tierUnit(.0001) }, false},
		{"window alias", func(d map[string]any) { d["ex_cache_peak"] = d["ex_cache"]; delete(d, "ex_cache") }, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			details := tierRule(0, 100, 1)["details_v2"].(map[string]any)
			details["ex_cache"] = tierUnit(.0001)
			tc.edit(details)
			rates, err := budgetTierRates(details)
			if (err == nil) != tc.ok {
				t.Fatalf("执行缓存别名校验与声明边界不符 rates=%+v err=%v", rates, err)
			}
			if tc.ok {
				count := 0
				for _, r := range rates {
					if r.Side == "cache_read" {
						count++
					}
				}
				if count != 1 {
					t.Fatalf("同价缓存应有且只有一个执行桶 got=%d", count)
				}
			}
		})
	}
}
