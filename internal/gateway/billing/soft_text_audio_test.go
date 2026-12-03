package billing

import (
	"encoding/json"
	"math"
	"strings"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/catalog"
)

// textAudioRates 构建与市场快照一致的独立文本/音频价表；返回副本，供软计费及严格预算边界测试，无外部副作用。
func textAudioRates() []catalog.Rate {
	return []catalog.Rate{
		{Measure: "token", Side: "input", Variant: "text", SourceKey: "t_input", Window: "all", UnitSize: 1000000, USD: .25e-6},
		{Measure: "token", Side: "input", Variant: "a", SourceKey: "a_input", Window: "all", UnitSize: 1000000, USD: .5e-6},
		{Measure: "token", Side: "output", SourceKey: "output", Window: "all", UnitSize: 1000000, USD: 1.5e-6},
	}
}

// TestSoftTextAudioPureText 验证三种对话协议的纯文本实测按t_input计费、音频价及已冻结价格保留，严格预算仍拒绝。
// 输入为合成请求与完整usage，不发网络请求；计划和配置均内存副本，无需清理。
func TestSoftTextAudioPureText(t *testing.T) {
	for _, protocol := range []string{"openai-chat", "openai-responses", "anthropic-messages"} {
		t.Run(protocol, func(t *testing.T) {
			dep := strictBudgetDeployment()
			dep.LiteLLMParams["rates"] = textAudioRates()
			body := strictBudgetEncode(t, strictBudgetBody(protocol))
			plan := NewSoftPricePlan(dep, time.Now()).WithRequestContext(protocol, body)
			if !plan.textDialogue || !strings.Contains(string(plan.EvidenceSnapshot()), `"a_input"`) {
				t.Fatal("缺少纯文本请求事实或完整音频报价证据")
			}
			dep.LiteLLMParams["rates"].([]catalog.Rate)[0].USD = 99
			for _, input := range []int{0, 40} {
				raw := map[string]any{"prompt_tokens": input, "completion_tokens": 2, "prompt_tokens_details": map[string]any{"text_tokens": input, "audio_tokens": 0, "image_tokens": 0}}
				charge, err := plan.Charge(raw)
				want := float64(input)*.25e-6 + 2*1.5e-6
				if err != nil || math.Abs(charge.Total-want) > 1e-15 {
					t.Fatalf("已冻结纯文本费用错误: %+v err=%v want=%g", charge, err, want)
				}
				if input > 0 && (charge.Applied[0].Variant != "text" || charge.Applied[0].SourceKey != "t_input") {
					t.Fatalf("账单未保留文本变体: %+v", charge)
				}
			}
			dep.LiteLLMParams["rates"] = textAudioRates()
			if _, _, err := StrictBudgetPlan(dep, body, protocol, time.Now()); err == nil {
				t.Fatal("纯文本软结算意外扩大了严格预算模态能力")
			}
		})
	}
}

// TestSoftTextAudioRejectsMissingFacts 验证缺少/错误模态分桶、音频图像、缓存、未知条件都保留未计价，不选择最低输入价。
// 每例使用独立内存计划；覆盖请求事实与上游违约两层，没有外部资源需要清理。
func TestSoftTextAudioRejectsMissingFacts(t *testing.T) {
	for _, tc := range []struct {
		name string
		edit func(map[string]any, map[string]any)
	}{
		{"missing details", func(_ map[string]any, u map[string]any) { delete(u, "prompt_tokens_details") }},
		{"missing text", func(_ map[string]any, u map[string]any) {
			u["prompt_tokens_details"] = map[string]any{"audio_tokens": 0}
		}},
		{"partial text", func(_ map[string]any, u map[string]any) {
			u["prompt_tokens_details"] = map[string]any{"text_tokens": 39}
		}},
		{"fractional text", func(_ map[string]any, u map[string]any) {
			u["prompt_tokens_details"] = map[string]any{"text_tokens": 40.5}
		}},
		{"string text", func(_ map[string]any, u map[string]any) {
			u["prompt_tokens_details"] = map[string]any{"text_tokens": "40"}
		}},
		{"measured audio", func(_ map[string]any, u map[string]any) {
			u["prompt_tokens_details"].(map[string]any)["audio_tokens"] = 1
		}},
		{"measured image", func(_ map[string]any, u map[string]any) {
			u["prompt_tokens_details"].(map[string]any)["image_tokens"] = 1
		}},
		{"cache read", func(_ map[string]any, u map[string]any) {
			u["prompt_tokens_details"].(map[string]any)["cached_tokens"] = 1
		}},
		{"cache write", func(_ map[string]any, u map[string]any) { u["cache_creation_input_tokens"] = 1 }},
		{"unknown detail", func(_ map[string]any, u map[string]any) {
			u["prompt_tokens_details"].(map[string]any)["future_tokens"] = 1
		}},
		{"conflicting aliases", func(_ map[string]any, u map[string]any) {
			u["input_tokens_details"] = map[string]any{"text_tokens": 39}
		}},
		{"unsupported duration", func(_ map[string]any, u map[string]any) { u["seconds"] = 2 }},
		{"invalid duration", func(_ map[string]any, u map[string]any) { u["seconds"] = "unavailable" }},
		{"output image", func(_ map[string]any, u map[string]any) {
			u["completion_tokens_details"] = map[string]any{"image_tokens": 1}
		}},
		{"unknown output detail", func(_ map[string]any, u map[string]any) {
			u["completion_tokens_details"] = map[string]any{"future_tokens": 1}
		}},
		{"audio request", func(b map[string]any, _ map[string]any) { b["modalities"] = []string{"audio"} }},
		{"unknown request extension", func(b map[string]any, _ map[string]any) { b["future_paid_feature"] = true }},
		{"image request", func(b map[string]any, _ map[string]any) {
			b["messages"] = visionBudgetBody("openai-chat", false)["messages"]
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dep := strictBudgetDeployment()
			dep.LiteLLMParams["rates"] = textAudioRates()
			body := strictBudgetBody("openai-chat")
			usage := map[string]any{"prompt_tokens": 40, "completion_tokens": 2, "prompt_tokens_details": map[string]any{"text_tokens": 40}}
			tc.edit(body, usage)
			plan := NewSoftPricePlan(dep, time.Now()).WithRequestContext("openai-chat", strictBudgetEncode(t, body))
			if charge, err := plan.Charge(usage); err == nil || charge.Total != 0 {
				t.Fatalf("不完整模态事实被计价: charge=%+v err=%v", charge, err)
			}
		})
	}
}

// TestSoftTextAudioAmbiguousPrices 验证文本费率不能与普通输入/缓存/坏音频价混用，旧a变体序列化后仍能正确读取。
// JSON副本模拟既有持久快照；正常、歧义、错误输入均纯内存验证，无需清理。
func TestSoftTextAudioAmbiguousPrices(t *testing.T) {
	for _, tc := range []struct {
		name string
		edit func([]catalog.Rate) []catalog.Rate
		ok   bool
	}{
		{"old a variant", func(r []catalog.Rate) []catalog.Rate { return r }, true},
		{"ordinary input", func(r []catalog.Rate) []catalog.Rate { v := r[0]; v.Variant = "uncached"; return append(r, v) }, false},
		{"cache price", func(r []catalog.Rate) []catalog.Rate {
			v := r[0]
			v.Side = "cache_read"
			v.Variant = ""
			return append(r, v)
		}, false},
		{"invalid audio", func(r []catalog.Rate) []catalog.Rate { r[1].USD = -1; return r }, false},
		{"unknown audio variant", func(r []catalog.Rate) []catalog.Rate { r[1].Variant = "future_audio"; return r }, false},
		{"unknown text origin", func(r []catalog.Rate) []catalog.Rate { r[0].SourceKey = "guessed_text"; return r }, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dep := strictBudgetDeployment()
			raw, _ := json.Marshal(tc.edit(textAudioRates()))
			var rates any
			if err := json.Unmarshal(raw, &rates); err != nil {
				t.Fatal(err)
			}
			dep.LiteLLMParams["rates"] = rates
			plan := NewSoftPricePlan(dep, time.Now()).WithRequestContext("openai-chat", strictBudgetEncode(t, strictBudgetBody("openai-chat")))
			_, err := plan.Charge(map[string]any{"prompt_tokens": 40, "completion_tokens": 2, "prompt_tokens_details": map[string]any{"text_tokens": 40}})
			if (err == nil) != tc.ok {
				t.Fatalf("模态费率边界错误: %v", err)
			}
		})
	}
}
