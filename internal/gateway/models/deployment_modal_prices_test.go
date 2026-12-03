package models

import (
	"encoding/json"
	"testing"

	"github.com/sunqirui1987/xhub/internal/catalog"
	"github.com/sunqirui1987/xhub/internal/config"
)

// TestDeploymentTextAudioPricePreview 验证市场模态价可完整预览与公开、接受后不再误报待更新；未知维度仍不可应用。
// 合成部署及报价均在内存，保留音频费率不显示成通用输入，不修改目录或数据库，无需清理。
func TestDeploymentTextAudioPricePreview(t *testing.T) {
	var row map[string]any
	if err := json.Unmarshal([]byte(`{"pricing_rules_v2":[{"details_v2":{"t_input":{"unit_name":"token","unit_size":1000000,"unit_price_usd":0.25},"a_input":{"unit_name":"token","unit_size":1000000,"unit_price_usd":0.5},"output":{"unit_name":"token","unit_size":1000000,"unit_price_usd":1.5}}}]}`), &row); err != nil {
		t.Fatal(err)
	}
	dep := config.ModelEntry{ModelName: "modal", LiteLLMParams: map[string]any{}, ModelInfo: map[string]any{"id": "modal-id", "db_model": true, "base_model": "modal-base", "pricing_source": "catalog"}}
	doc := catalog.PriceDocument{Models: map[string]map[string]any{"modal-base": row}}
	preview := pricePreview(dep, doc)
	if preview.Reason != "" || !preview.Changed || len(preview.Proposed) != 3 {
		t.Fatalf("完整模态价格不能被确认: %+v", preview)
	}
	dep.LiteLLMParams["rates"] = preview.Proposed
	if p := pricePreview(dep, doc); p.Changed || p.Reason != "" {
		t.Fatalf("已接受的完整模态价仍报告变化: %+v", p)
	}
	card := map[string]any{}
	addAvailablePrices(dep, card)
	rates, ok := card["rates"].([]availableRate)
	if !ok || len(rates) != 3 || rates[0].Variant != "a" || rates[2].Variant != "text" {
		t.Fatalf("公开价格没有保留文本和音频两个输入维度: %+v", card)
	}
	details := row["pricing_rules_v2"].([]any)[0].(map[string]any)["details_v2"].(map[string]any)
	details["i_input"] = details["t_input"]
	if p := pricePreview(dep, doc); p.Reason != "unsupported_pricing" || p.Changed {
		t.Fatalf("未知输入维度仍可快捷调价: %+v", p)
	}
}

// TestLegacyModalSnapshotPreview 验证内置目录回退数字同价但缺冻结快照时仍可确认，确认后版本改变且不再待更新。
// 使用内置Gemini资料的只读副本，手工/平价/分档/非法现有表不冒充旧目录迁移；纯内存无需清理。
func TestLegacyModalSnapshotPreview(t *testing.T) {
	const base = "google/gemini-3.1-flash-lite"
	row, exists := catalog.ModelRow(base)
	if !exists {
		t.Fatal("缺少用于旧目录兼容验证的内置Gemini资料")
	}
	doc := catalog.PriceDocument{Models: map[string]map[string]any{base: row}}
	dep := config.ModelEntry{ModelName: "legacy-modal", LiteLLMParams: map[string]any{"model": base}, ModelInfo: map[string]any{"id": "legacy", "db_model": true, "base_model": base, "pricing_source": "catalog"}}
	preview := pricePreview(dep, doc)
	if !samePrices(preview.Current, preview.Proposed) || !preview.Changed || preview.Reason != "" {
		t.Fatalf("同价但未冻结的旧模态部署无法确认: %+v", preview)
	}
	dep.LiteLLMParams["rates"] = preview.Proposed
	after := pricePreview(dep, doc)
	if after.Changed || after.Version == preview.Version {
		t.Fatalf("冻结后仍待更新或旧预览版本未失效: before=%+v after=%+v", preview, after)
	}
	for _, tc := range []struct {
		name, source string
		params       map[string]any
		want         bool
	}{
		{"absent", "catalog", nil, true},
		{"null cleared", "catalog", map[string]any{"rates": nil, "input_cost_per_token": nil}, true},
		{"manual", "manual", nil, false},
		{"implicit source", "", nil, false},
		{"frozen", "catalog", map[string]any{"rates": preview.Proposed}, false},
		{"invalid explicit rates", "catalog", map[string]any{"rates": []any{}}, false},
		{"explicit flat", "catalog", map[string]any{"input_cost_per_token": 0}, false},
		{"raw tiers", "catalog", map[string]any{"pricing_rules_v2": []any{}}, false},
		{"frozen tiers", "catalog", map[string]any{"market_price_tiers": []any{}}, false},
		{"tier semantics", "catalog", map[string]any{"market_tier_semantics": "unknown"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			item := config.ModelEntry{LiteLLMParams: tc.params, ModelInfo: map[string]any{"pricing_source": tc.source}}
			if got := needsModalPriceSnapshot(item, preview.Proposed); got != tc.want {
				t.Fatalf("旧目录迁移判定错误: got=%v want=%v", got, tc.want)
			}
		})
	}
	if needsModalPriceSnapshot(config.ModelEntry{ModelInfo: map[string]any{"pricing_source": "catalog"}}, nil) {
		t.Fatal("不可用候选不应产生可确认迁移")
	}
}
