package billing

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/catalog"
)

// mixedTokenRates 生成普通/缓存/批量/音频并存的独立费率；调用方可改测试副本，无外部目录和清理。
func mixedTokenRates() []catalog.Rate {
	return []catalog.Rate{
		{Measure: "token", Side: "input", Variant: "uncached", SourceKey: "ncache", Window: "all", UnitSize: 1000, USD: 1e-6},
		{Measure: "token", Side: "output", SourceKey: "output", Window: "all", UnitSize: 1000, USD: 2e-6},
		{Measure: "token", Side: "cache_read", SourceKey: "cache", Window: "all", UnitSize: 1000, USD: 1e-7},
		{Measure: "token", Side: "cache_read", Variant: "ex", SourceKey: "ex_cache", Window: "all", UnitSize: 1000, USD: 1e-7},
		{Measure: "token", Side: "batch_input", SourceKey: "bi_input", Window: "all", UnitSize: 1000, USD: 5e-7},
		{Measure: "token", Side: "batch_output", SourceKey: "bi_output", Window: "all", UnitSize: 1000, USD: 1e-6},
		{Measure: "token", Side: "input", Variant: "a", SourceKey: "a_input", Window: "all", UnitSize: 1000, USD: 9e-6},
	}
}

// TestSoftRequestScopedPrices 验证真实请求事实允许排除未使用音频价，同时按实时价收取普通/视觉/缓存而不套batch或重复别名。
// 三协议覆盖文字及视觉，冻结后改价不影响结果；未改变原始报价，严格预算继续拒绝混合变体，纯内存无需清理。
func TestSoftRequestScopedPrices(t *testing.T) {
	for _, protocol := range []string{"openai-chat", "openai-responses", "anthropic-messages"} {
		for _, vision := range []bool{false, true} {
			t.Run(protocol+map[bool]string{true: "/vision", false: "/text"}[vision], func(t *testing.T) {
				dep := strictBudgetDeployment()
				dep.LiteLLMParams["rates"] = mixedTokenRates()
				body := strictBudgetBody(protocol)
				if vision {
					body = visionBudgetBody(protocol, false)
				}
				encoded := strictBudgetEncode(t, body)
				before, _ := json.Marshal(dep)
				plan := NewSoftPricePlan(dep, time.Now()).WithRequestContext(protocol, encoded)
				if !plan.standardDialogue || !strings.Contains(string(plan.EvidenceSnapshot()), `"standard_dialogue_request":true`) || !strings.Contains(string(plan.EvidenceSnapshot()), `"a_input"`) {
					t.Fatal("未冻结请求事实或原始音频报价被丢弃")
				}
				after, _ := json.Marshal(dep)
				if string(before) != string(after) {
					t.Fatal("冻结改变了原部署")
				}
				dep.LiteLLMParams["rates"] = []catalog.Rate{}
				usage := map[string]any{"prompt_tokens": 100, "completion_tokens": 10, "prompt_tokens_details": map[string]any{"cached_tokens": 20}}
				if vision {
					usage["prompt_tokens_details"].(map[string]any)["image_tokens"] = 70
					usage["prompt_tokens_details"].(map[string]any)["text_tokens"] = 30
				}
				charge, err := plan.Charge(usage)
				if err != nil || math.Abs(charge.Total-.000102) > 1e-12 || len(charge.Applied) != 3 {
					t.Fatalf("非音频实时费用错误：%+v %v", charge, err)
				}
				dep.LiteLLMParams["rates"] = mixedTokenRates()
				if _, _, err := StrictBudgetPlan(dep, encoded, protocol, time.Now()); err == nil {
					t.Fatal("本次软计价修复放宽了严格预算")
				}
			})
		}
	}
}

// TestSoftRequestScopeRejectsUnknown 验证音频、未知协议/字段、损坏JSON不能声明标准对话并忽略音频价。
// 输入只用于内存计划，未调用上游；返回计价错误且不补零，测试结束无需清理。
func TestSoftRequestScopeRejectsUnknown(t *testing.T) {
	for _, tc := range []struct{ name, protocol, body string }{
		{"audio", "openai-chat", `{"messages":[{"role":"user","content":[{"type":"input_audio","input_audio":{"data":"AA==","format":"wav"}}]}]}`},
		{"audio output", "openai-chat", `{"messages":[{"role":"user","content":"Hello"}],"modalities":["audio"]}`},
		{"batch", "openai-chat", `{"messages":[{"role":"user","content":"Hello"}],"batch":true}`},
		{"unknown", "gemini", `{"contents":[{"parts":[{"text":"Hello"}]}]}`},
		{"broken", "openai-chat", `{`}, {"trailing", "openai-chat", `{} {}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dep := strictBudgetDeployment()
			dep.LiteLLMParams["rates"] = mixedTokenRates()
			plan := NewSoftPricePlan(dep, time.Now()).WithRequestContext(tc.protocol, []byte(tc.body))
			if plan.standardDialogue {
				t.Fatal("未知请求被当成标准非音频对话")
			}
			if _, err := plan.Charge(map[string]any{"prompt_tokens": 10, "completion_tokens": 1}); err == nil {
				t.Fatal("未知模态忽略了音频价")
			}
		})
	}
}

// TestSoftMeasuredAudioRejected 验证原始实测音视频计量不会在转换时被丢弃；明确零允许，非零/坏值保留未计价。
// 标准请求是前置事实，上游可能违约；只读用量且无需资源清理。
func TestSoftMeasuredAudioRejected(t *testing.T) {
	for _, value := range []any{1, -1, .5, "1", nil, map[string]any{"tokens": 1}} {
		if err := softAudioUsage(map[string]any{"prompt_tokens_details": map[string]any{"audio_tokens": value}}); err == nil {
			t.Fatalf("坏音频证据被忽略：%v", value)
		}
	}
	if err := softAudioUsage(map[string]any{"prompt_tokens_details": map[string]any{"audio_tokens": 0, "image_tokens": 5}, "completion_tokens_details": map[string]any{"reasoning_tokens": 1}}); err != nil {
		t.Fatal(err)
	}
	if err := softAudioUsage(map[string]any{"video_tokens": 1}); err == nil {
		t.Fatal("未知视频计量未被拒绝")
	}
	if err := softAudioUsage(map[string]any{"segments": []any{[]any{map[string]any{"audio_tokens": 1}}}}); err == nil {
		t.Fatal("数组中的未知音频计量未被拒绝")
	}
	dep := strictBudgetDeployment()
	dep.LiteLLMParams["rates"] = mixedTokenRates()
	plan := NewSoftPricePlan(dep, time.Now()).WithRequestContext("openai-chat", strictBudgetEncode(t, strictBudgetBody("openai-chat")))
	if _, err := plan.Charge(map[string]any{"prompt_tokens": 10, "completion_tokens": 1, "prompt_tokens_details": map[string]any{"audio_tokens": 1}}); err == nil {
		t.Fatal("实测音频被按普通Token收费")
	}
}

// TestSoftExplicitCacheAllWindows 验证手工费率别名必须同价且没有优先级更高或分时缓存价，不能只比all一对。
// 正常、零价、微差、缺价、峰谷及input/cached均纯内存验证；失败不能以低价退回，严格预算不变。
func TestSoftExplicitCacheAllWindows(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func([]catalog.Rate) []catalog.Rate
		good   bool
	}{
		{"equal", func(r []catalog.Rate) []catalog.Rate { return r }, true},
		{"zero", func(r []catalog.Rate) []catalog.Rate { r[2].USD = 0; r[3].USD = 0; return r }, true},
		{"different", func(r []catalog.Rate) []catalog.Rate { r[3].USD = 2e-7; return r }, false},
		{"tiny difference", func(r []catalog.Rate) []catalog.Rate { r[3].USD = math.Nextafter(1e-7, 1); return r }, false},
		{"missing cache", func(r []catalog.Rate) []catalog.Rate { return append(r[:2], r[3:]...) }, false},
		{"cache peak", func(r []catalog.Rate) []catalog.Rate { x := r[2]; x.Window = "peak"; return append(r, x) }, false},
		{"cache offpeak", func(r []catalog.Rate) []catalog.Rate { x := r[2]; x.Window = "offpeak"; return append(r, x) }, false},
		{"input cached all", func(r []catalog.Rate) []catalog.Rate { x := r[0]; x.Variant = "cached"; return append(r, x) }, false},
		{"input cached peak", func(r []catalog.Rate) []catalog.Rate {
			x := r[0]
			x.Variant = "cached"
			x.Window = "peak"
			return append(r, x)
		}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dep := strictBudgetDeployment()
			dep.LiteLLMParams["rates"] = tc.change(mixedTokenRates())
			rates, err := budgetRates(dep, nil, true)
			if (err == nil) != tc.good {
				t.Fatalf("缓存时段别名结论错误 good=%v rates=%+v err=%v", tc.good, rates, err)
			}
			if tc.good {
				for _, r := range rates {
					if r.Variant == "ex" || r.Variant == "a" {
						t.Fatal("未去除已证明不重复的执行副本项")
					}
				}
			}
		})
	}
}

// TestSoftAudioTierScope 验证原始分档保留范围并只在明确非音频时忽略合法a_input；坏价格和严格模式继续拒绝。
// 纯内存真实档位解析，无目录变更或外部清理。
func TestSoftAudioTierScope(t *testing.T) {
	details := tierRule(0, 100, 1)["details_v2"].(map[string]any)
	details["a_input"] = tierUnit(9)
	if _, err := budgetTierRates(details, true); err != nil {
		t.Fatal(err)
	}
	if _, err := budgetTierRates(details); err == nil {
		t.Fatal("严格预算不应忽略音频维度")
	}
	details["a_input"].(map[string]any)["unit_name"] = "second"
	if _, err := budgetTierRates(details, true); err == nil {
		t.Fatal("错误单位被忽略")
	}
}
