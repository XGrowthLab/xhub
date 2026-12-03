package models

import (
	"encoding/json"
	"errors"
	"math"
	"reflect"
	"strings"
	"testing"

	"github.com/sunqirui1987/xhub/internal/catalog"
	"github.com/sunqirui1987/xhub/internal/config"
)

// referenceFixture 构造精确绑定、含 CNY 原报价的独立当前目录；每次返回新对象，测试无需清理共享数据。
func referenceFixture(t *testing.T) (config.ModelEntry, catalog.PriceDocument) {
	t.Helper()
	var row map[string]any
	if err := json.Unmarshal([]byte(`{"source":"https://api.modelink.ai/v1/market/models","max_input_tokens":100,"max_output_tokens":20,"pricing_rules_v2":[{"input_range":[0,-1],"output_range":[0,-1],"details_v2":{"ncache":{"unit_name":"token","unit_size":1000000,"unit_price_usd":2,"unit_price":14},"output":{"unit_name":"token","unit_size":1000000,"unit_price_usd":6,"unit_price":42},"cache":{"unit_name":"token","unit_size":1000000,"unit_price_usd":0.2},"c_1h_cache":{"unit_name":"token","unit_size":1000000,"unit_price_usd":4}}}]}`), &row); err != nil {
		t.Fatal(err)
	}
	entry := config.ModelEntry{ModelName: "public-alias", ModelInfo: map[string]any{"base_model": "vendor/exact", "pricing_source": "manual"}, LiteLLMParams: map[string]any{"model": "upstream/exact", "api_key": "secret-not-public", "rates": []catalog.Rate{
		{Measure: "token", Side: "input", Variant: "uncached", Window: "all", USD: .000001},
		{Measure: "token", Side: "output", Window: "all", USD: .000012},
		{Measure: "token", Side: "cache_read", Window: "all", USD: .0000002},
		{Measure: "token", Side: "cache_write", Variant: "1h", Window: "all", USD: .000008},
	}}}
	return entry, catalog.PriceDocument{Source: catalog.MarketURL, GeneratedAt: "2026-12-03T00:00:00Z", Models: map[string]map[string]any{"vendor/exact": row}}
}

// fixtureReference 调用正式卡片转换和参考装配，返回可见合同供断言；只读内存配置。
func fixtureReference(entry config.ModelEntry, doc catalog.PriceDocument, err error) (*availablePriceReference, map[string]any) {
	card := availableCard(entry)
	addAvailableReference(entry, card, doc, err)
	return card["price_reference"].(*availablePriceReference), card
}

// TestAvailablePriceReferenceDifferentSides 验证输入、输出和缓存分别计算倍率，原币及精确型号保留，秘密和当前价格均不改变。
// 使用独立内存目录；覆盖正常映射及 JSON 安全字段，测试结束无需数据清理。
func TestAvailablePriceReferenceDifferentSides(t *testing.T) {
	entry, doc := referenceFixture(t)
	before, _ := json.Marshal(entry)
	ref, card := fixtureReference(entry, doc, nil)
	if ref.Status != "available" || ref.Source != catalog.MarketURL || ref.GeneratedAt != doc.GeneratedAt || ref.ModelID != "vendor/exact" {
		t.Fatalf("当前目录来源丢失: %+v", ref)
	}
	for i, want := range []float64{.5, 2, 1, 2} {
		if ref.Rates[i].RelativeMultiplier == nil || *ref.Rates[i].RelativeMultiplier != want {
			t.Fatalf("第 %d 项独立倍率错误: %+v", i, ref.Rates[i])
		}
	}
	if quote := ref.Rates[0].OriginalQuote; quote == nil || quote.Currency != "CNY" || quote.Amount != 14 || quote.UnitSize != 1e6 {
		t.Fatalf("同一来源项原币报价丢失: %+v", quote)
	}
	after, _ := json.Marshal(entry)
	if string(before) != string(after) {
		t.Fatal("展示修改了部署配置")
	}
	raw, err := json.Marshal(card)
	if err != nil || strings.Contains(string(raw), "secret-not-public") || strings.Contains(string(raw), "api_key") {
		t.Fatalf("公开参考泄漏配置或 JSON 无效: %v", err)
	}
}

// TestAvailableReferenceFailureBoundaries 验证缺绑定、来源失败/下架、未知条件、重复、零基价和维度错配均不伪造一倍。
// 每例使用新内存对象；免费现价可比较为零倍，但免费参考不得做除法，无外部副作用。
func TestAvailableReferenceFailureBoundaries(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func(config.ModelEntry, *catalog.PriceDocument)
		reason string
	}{
		{"unmapped", func(e config.ModelEntry, d *catalog.PriceDocument) { delete(e.ModelInfo, "base_model") }, "unmapped_model"},
		{"no-fuzzy-model", func(e config.ModelEntry, d *catalog.PriceDocument) { e.ModelInfo["base_model"] = "exact" }, "unmapped_model"},
		{"unsupported-source", func(e config.ModelEntry, d *catalog.PriceDocument) {
			d.Source = "https://user:secret@example.test/catalog"
		}, "unsupported_source"},
		{"delisted", func(e config.ModelEntry, d *catalog.PriceDocument) {
			d.Models["vendor/exact"]["feed_unavailable"] = true
		}, "reference_unavailable"},
		{"private", func(e config.ModelEntry, d *catalog.PriceDocument) { d.Models["vendor/exact"]["private"] = true }, "reference_unavailable"},
		{"unknown-condition", func(e config.ModelEntry, d *catalog.PriceDocument) {
			d.Models["vendor/exact"]["pricing_rules_v2"].([]any)[0].(map[string]any)["service_tier"] = "fast"
		}, "unsupported_reference"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e, doc := referenceFixture(t)
			tc.change(e, &doc)
			ref, _ := fixtureReference(e, doc, nil)
			if ref.Reason != tc.reason || ref.Status != "unavailable" || len(ref.Rates) != 0 {
				t.Fatalf("不确定来源未正确降级: %+v", ref)
			}
		})
	}
	e, doc := referenceFixture(t)
	ref, card := fixtureReference(e, doc, errors.New("database unavailable"))
	if ref.Reason != "source_unavailable" || len(card["rates"].([]availableRate)) != 4 {
		t.Fatal("来源读取失败吞掉了现价")
	}
	group, _ := referencePriceGroups(doc.Models["vendor/exact"])
	zero := availableRate{Measure: "token", Side: "input", Variant: "uncached", Window: "all", USD: 0}
	got := compareReferenceRates([]availableRate{zero}, &group[0])[0]
	if got.RelativeMultiplier == nil || *got.RelativeMultiplier != 0 {
		t.Fatal("已知免费现价未保留零倍")
	}
	key := referenceRateKey(zero)
	group[0].rates[key][0].USD = 0
	got = compareReferenceRates([]availableRate{zero}, &group[0])[0]
	if got.ReferenceUSD == nil || *got.ReferenceUSD != 0 || got.RelativeMultiplier != nil || got.Reason != "zero_reference_price" {
		t.Fatal("零基价被伪造一倍")
	}
	group[0].rates[key] = append(group[0].rates[key], group[0].rates[key][0])
	if got := compareReferenceRates([]availableRate{zero}, &group[0])[0]; got.Reason != "ambiguous_rate" {
		t.Fatal("重复参考被静默覆盖")
	}
	for _, value := range []float64{-1, math.NaN(), math.Inf(1)} {
		bad := zero
		bad.USD = value
		if compareReferenceRates([]availableRate{bad}, &group[0])[0].Reason != "invalid_current_price" {
			t.Fatal("非法现价参与相除")
		}
	}
	if compareReferenceRates([]availableRate{zero, zero}, &group[0])[0].Reason != "ambiguous_rate" || compareReferenceRates([]availableRate{zero}, nil)[0].Reason != "tier_mismatch" {
		t.Fatal("重复现价或缺档位未拒绝")
	}
}

// TestReferenceKnownIndependentItems 验证 batch/audio/显式缓存与 TTL 不混入普通侧，未知新增字段拒绝且原始报价不被修改。
// 内存 fixture 包含两种缓存不同价，展示可以分别比较但不会修改可执行调价能力。
func TestReferenceKnownIndependentItems(t *testing.T) {
	_, doc := referenceFixture(t)
	row := doc.Models["vendor/exact"]
	details := row["pricing_rules_v2"].([]any)[0].(map[string]any)["details_v2"].(map[string]any)
	for key := range referenceExtraSpec {
		details[key] = map[string]any{"unit_name": "token", "unit_size": 1000., "unit_price_usd": .001, "unit_price": .007}
	}
	before, _ := json.Marshal(row)
	groups, reason := referencePriceGroups(row)
	if reason != "" || len(groups) != 1 || len(groups[0].rates) != 4+len(referenceExtraSpec) {
		t.Fatalf("已知独立项未保留: %s %+v", reason, groups)
	}
	after, _ := json.Marshal(row)
	if string(before) != string(after) {
		t.Fatal("只读展示改写了来源规则")
	}
	for _, invalid := range []map[string]any{
		{"unit_name": "token", "unit_size": 1000., "unit_price_usd": .001, "condition": "fast"},
		{"unit_name": "second", "unit_size": 1000., "unit_price_usd": .001},
		{"unit_name": "token", "unit_size": .5, "unit_price_usd": .001},
		{"unit_name": "token", "unit_size": 1000.},
		{"unit_name": "token", "unit_size": 1000., "unit_price_usd": -1.},
		{"unit_name": "token", "unit_size": 1000., "unit_price_usd": "0.001"},
		{"unit_name": "token", "unit_size": "1000", "unit_price_usd": .001},
	} {
		details["bi_input"] = invalid
		if _, why := referencePriceGroups(row); why == "" {
			t.Fatal("非法附加项未拒绝")
		}
	}
}

// TestReferenceTierAndDeploymentAmbiguity 验证精确输入/输出档位、时段、TTL，缺档不得回退；同名部署价格不同时隐藏统一倍率。
// 纯内存测试覆盖可匹配及错配，不改变原有费率或路由对象。
func TestReferenceTierAndDeploymentAmbiguity(t *testing.T) {
	e, doc := referenceFixture(t)
	row := doc.Models["vendor/exact"]
	first := row["pricing_rules_v2"].([]any)[0].(map[string]any)
	second, _ := referenceJSONClone(first)
	first["input_range"] = []any{0., 50.}
	second["input_range"] = []any{50., 100.}
	row["pricing_rules_v2"] = []any{second, first}
	rates := e.LiteLLMParams["rates"].([]catalog.Rate)
	e.ModelInfo["pricing_source"] = "catalog"
	e.LiteLLMParams["market_tier_semantics"] = "modelink_open_closed_v1"
	e.LiteLLMParams["market_price_tiers"] = []catalog.MarketTier{{InputRange: [2]int{0, 50}, OutputRange: [2]int{0, 20}, Rates: rates}, {InputRange: [2]int{50, 100}, OutputRange: [2]int{0, 20}, Rates: rates}}
	ref, card := fixtureReference(e, doc, nil)
	if ref.Status != "available" || len(ref.Tiers) != 2 {
		t.Fatalf("完整精确档位匹配失败: %+v", ref)
	}
	tiers := e.LiteLLMParams["market_price_tiers"].([]catalog.MarketTier)
	tiers[1].OutputRange[1] = 19
	tiers[0].OutputRange[1] = 19
	ref, _ = fixtureReference(e, doc, nil)
	if ref.Tiers[0].Rates[0].Reason != "tier_mismatch" {
		t.Fatal("错输出档位误配参考")
	}
	e, doc = referenceFixture(t)
	ref, card = fixtureReference(e, doc, nil)
	copy := availableCard(e)
	addAvailableReference(e, copy, doc, nil)
	mergeAvailableReference(card, copy)
	if !reflect.DeepEqual(card["price_reference"], ref) {
		t.Fatal("一致部署被误报冲突")
	}
	copy["input_price"] = 999.
	mergeAvailableReference(card, copy)
	if card["price_reference"].(*availablePriceReference).Reason != "ambiguous_deployments" {
		t.Fatal("同名不同价被统一显示倍率")
	}
	group, _ := referencePriceGroups(doc.Models["vendor/exact"])
	for _, rate := range []availableRate{{Measure: "token", Side: "cache_write", Variant: "30m", Window: "all"}, {Measure: "token", Side: "input", Variant: "uncached", Window: "peak"}, {Measure: "second", Side: "input", Variant: "uncached", Window: "all"}} {
		if compareReferenceRates([]availableRate{rate}, &group[0])[0].Reason != "unmatched_rate" {
			t.Fatal("TTL/时段/单位被模糊匹配")
		}
	}
}

// TestReferencePartialAndEmptyStates 验证单项 TTL 缺参考时仅降为部分可比，缺少现价时不回填目录价。
// 过期、坏原币和非有限附加美元均独立覆盖；全程内存 fixture，无用户配置或持久化副作用。
func TestReferencePartialAndEmptyStates(t *testing.T) {
	e, doc := referenceFixture(t)
	rates := e.LiteLLMParams["rates"].([]catalog.Rate)
	rates[3].Variant = "30m"
	ref, _ := fixtureReference(e, doc, nil)
	if ref.Status != "partial" || ref.Rates[3].RelativeMultiplier != nil || ref.Rates[3].Reason != "unmatched_rate" || ref.Rates[0].RelativeMultiplier == nil {
		t.Fatalf("部分缺参考丢掉其他有效项或被假匹配: %+v", ref)
	}
	e.LiteLLMParams = nil
	ref, _ = fixtureReference(e, doc, nil)
	if ref.Reason != "current_price_unavailable" || len(ref.Rates) != 0 {
		t.Fatal("缺少现价却借目录补出了可比价格")
	}
	doc.Models["vendor/exact"]["retirement_at"] = "2020-01-01T00:00:00Z"
	ref, _ = fixtureReference(e, doc, nil)
	if ref.Reason != "reference_unavailable" {
		t.Fatal("过期参考未拒绝")
	}
	for _, unit := range []map[string]any{
		{"unit_price": "14", "unit_size": 1000., "unit_name": "token"},
		{"unit_price": -1., "unit_size": 1000., "unit_name": "token"},
		{"unit_price": 1., "unit_size": 0., "unit_name": "token"},
		{"unit_price": 1., "unit_size": 1.},
	} {
		if originalReferenceQuote(unit) != nil {
			t.Fatal("非法原币报价被展示或反推")
		}
	}
	for _, value := range []float64{math.Inf(1), math.NaN(), math.SmallestNonzeroFloat64} {
		unit := map[string]any{"unit_name": "token", "unit_size": 1000., "unit_price_usd": value}
		if _, valid := extraReferenceRate("a_input", unit, referenceExtraSpec["a_input"]); valid {
			t.Fatal("非有限/下溢报价被接受")
		}
	}
}
