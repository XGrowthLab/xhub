package models

import (
	"encoding/json"
	"github.com/sunqirui1987/xhub/internal/catalog"
	"github.com/sunqirui1987/xhub/internal/config"
	"testing"
)

// TestAutomaticPriceState 验证自动调价授权、官方冲突、缺价/下架和已一致等决策；使用纯内存部署，无需清理。
// 正常更新仅在绑定未变且候选完整时允许，修改实际路由或费率会暂停，说明和秘密轮换不影响计价绑定。
func TestAutomaticPriceState(t *testing.T) {
	dep := config.ModelEntry{ModelName: "fixture", LiteLLMParams: map[string]any{"model": "provider/model", "input_cost_per_token": .000001}, ModelInfo: map[string]any{"id": "id", "base_model": "base", "pricing_source": "manual"}}
	policy := deploymentPricePolicy{Mode: "auto_modelink", Guard: priceBindingVersion(dep)}
	for _, tc := range []struct {
		name, reason, reference, want string
		changed                       bool
	}{
		{"complete", "", "verified", "updated", true}, {"matched", "", "verified", "unchanged", false},
		{"unknown", "", "unknown", "official_unknown", true}, {"unverified", "", "unverified", "official_unknown", false}, {"expired", "", "expired", "official_expired", true},
		{"official conflict", "", "conflict", "official_conflict", true}, {"incomplete", "incomplete_pricing", "unverified", "incomplete_pricing", true},
		{"delisted", "delisted", "unverified", "delisted", false}, {"unsupported", "unsupported_pricing", "unverified", "unsupported_pricing", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := automaticPriceState(policy, dep, deploymentPrice{Reason: tc.reason, Changed: tc.changed}, tc.reference); got != tc.want {
				t.Fatalf("自动策略决定=%s，期望 %s", got, tc.want)
			}
		})
	}
	dep.LiteLLMParams["api_key"] = "synthetic-rotation"
	dep.ModelInfo["description"] = "Description edited"
	if policy.Guard != priceBindingVersion(dep) {
		t.Fatal("无关说明/秘密轮换不应撤销价格授权")
	}
	dep.LiteLLMParams["model"] = "provider/other"
	if got := automaticPriceState(policy, dep, deploymentPrice{Changed: true}, "unverified"); got != "deployment_changed" {
		t.Fatal("路由修改后仍自动覆盖旧授权")
	}
}

// TestApplyPriceSnapshot 验证手动/自动共用变换保留完整分档和TTL，切回单价清除过期分档；只用独占内存，无外部副作用。
func TestApplyPriceSnapshot(t *testing.T) {
	row := marketTierPreviewFixture(t)
	for _, raw := range row["pricing_rules_v2"].([]any) {
		details := raw.(map[string]any)["details_v2"].(map[string]any)
		details["c_cache"] = map[string]any{"unit_name": "token", "unit_size": 1000000, "unit_price_usd": 1.25}
		details["c_1h_cache"] = map[string]any{"unit_name": "token", "unit_size": 1000000, "unit_price_usd": 2.0}
	}
	tiers, reason := catalog.MarketTiers(row)
	if reason != "" {
		t.Fatal(reason)
	}
	dep := config.ModelEntry{LiteLLMParams: map[string]any{"input_cost_per_token": 99}, ModelInfo: map[string]any{}}
	applyPriceSnapshot(&dep, deploymentPrice{Base: "base", ProposedTiers: tiers}, catalog.PriceDocument{Models: map[string]map[string]any{"base": row}})
	if dep.LiteLLMParams["input_cost_per_token"] != nil || dep.LiteLLMParams["market_price_tiers"] == nil || dep.ModelInfo["pricing_source"] != "catalog" {
		t.Fatal("完整分档未冻结或旧价未清除")
	}
	for _, tier := range dep.LiteLLMParams["market_price_tiers"].([]catalog.MarketTier) {
		found := false
		for _, rate := range tier.Rates {
			if rate.Side == "cache_write" && rate.Variant == "1h" && rate.USD == .000002 {
				found = true
			}
		}
		if !found {
			t.Fatal("自动/人工共用快照丢失 1 小时缓存写入计价")
		}
	}
	rates := []catalog.Rate{{Measure: "token", Side: "input", USD: .000002}}
	applyPriceSnapshot(&dep, deploymentPrice{Proposed: rates}, catalog.PriceDocument{})
	if dep.LiteLLMParams["market_price_tiers"] != nil || dep.LiteLLMParams["rates"] == nil {
		t.Fatal("切换单价仍保留旧分档")
	}
}

// TestPriceBindingRoundTrip 验证同一费率经过 JSON 持久化不改变授权摘要，真实路由/价差仍会改变。
// 输入结构体档位与反序列化 map；纯函数测试，不创建数据库或遗留数据。
func TestPriceBindingRoundTrip(t *testing.T) {
	row := marketTierPreviewFixture(t)
	doc := catalog.PriceDocument{Models: map[string]map[string]any{"base": row}}
	dep := config.ModelEntry{LiteLLMParams: map[string]any{}, ModelInfo: map[string]any{"id": "id", "base_model": "base", "db_model": true}}
	applyPriceSnapshot(&dep, pricePreview(dep, doc), doc)
	before := priceBindingVersion(dep)
	raw, err := json.Marshal(dep)
	if err != nil {
		t.Fatal(err)
	}
	var restored config.ModelEntry
	if err = json.Unmarshal(raw, &restored); err != nil {
		t.Fatal(err)
	}
	if priceBindingVersion(restored) != before {
		t.Fatal("JSON 落库改变同一价格的授权摘要")
	}
	previewVersion := pricePreview(restored, doc).Version
	restored.LiteLLMParams["api_base"] = "https://different.example/v1"
	if priceBindingVersion(restored) == before {
		t.Fatal("更换上游地址未失效授权")
	}
	if pricePreview(restored, doc).Version == previewVersion {
		t.Fatal("更换上游地址未失效旧确认窗口")
	}
}

// TestValidReferenceURL 覆盖 HTTPS 来源正常值、无主机/凭据/空白失败输入；不进行网络请求和持久化。
func TestValidReferenceURL(t *testing.T) {
	for _, tc := range []struct {
		source string
		valid  bool
	}{{"https://provider.example/pricing", true}, {"http://provider.example", false}, {"https://", false}, {"https://user:password@provider.example", false}, {"https://provider.example/a b", false}} {
		if validReferenceURL(tc.source) != tc.valid {
			t.Errorf("来源校验不符: %q", tc.source)
		}
	}
}

// TestPriceReferenceRevision 验证无记录和完整原文的版本稳定性，以及纳秒时间、状态和证据变化都会失效旧授权。
// 输入仅为内存 JSON；覆盖空记录边界和不可解析原文（读取器负责报错），不访问数据库，无需清理。
func TestPriceReferenceRevision(t *testing.T) {
	if got := priceReferenceRevision(""); len(got) != 64 || got != priceVersion("no_reference_record") {
		t.Fatalf("无记录版本必须稳定且非空: %q", got)
	}
	raw := `{"status":"conflict","checked_at":"2026-12-02T00:00:00.000000001Z","reasons":["Review"]}`
	if got := priceReferenceRevision(raw); got != priceVersion(raw) || got != priceReferenceRevision(raw) {
		t.Fatal("同次读取的完整原文没有生成稳定版本")
	}
	for _, changed := range []string{
		`{"status":"conflict","checked_at":"2026-12-02T00:00:00.000000002Z","reasons":["Review"]}`,
		`{"status":"cleared","checked_at":"2026-12-02T00:00:00.000000001Z","reasons":["Review"]}`,
		`{"status":"conflict","checked_at":"2026-12-02T00:00:00.000000001Z","reasons":["Other evidence"]}`,
		`{"invalid":`,
	} {
		if priceReferenceRevision(changed) == priceReferenceRevision(raw) {
			t.Fatalf("核验原文变化仍可复用旧版本: %s", changed)
		}
	}
}
