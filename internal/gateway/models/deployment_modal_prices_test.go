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
