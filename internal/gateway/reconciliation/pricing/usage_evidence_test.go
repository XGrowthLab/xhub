package pricing

import (
	"encoding/json"
	"testing"
)

// TestNewAPIRequiresValidOther 验证缺失或损坏other不能被当作零缓存；合法空对象仍兼容此版本省略零计数的日志。
// 覆盖对象/字符串、null/数组/尾随JSON及真实缓存正常值；纯内存试算必须不给坏证据参考金额，无外部清理。
func TestNewAPIRequiresValidOther(t *testing.T) {
	for _, tc := range []struct {
		name  string
		other any
		valid bool
	}{
		{"missing", nil, false}, {"bad json", `{secret`, false}, {"null", `null`, false},
		{"array", `[]`, false}, {"number", 3, false}, {"trailing object", `{} {}`, false},
		{"empty object", map[string]any{}, true}, {"empty JSON", `{}`, true},
		{"cached JSON", `{"cache_tokens":20,"cache_creation_tokens":0}`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			row := map[string]any{"prompt_tokens": 100, "completion_tokens": 10}
			if tc.other != nil {
				row["other"] = tc.other
			}
			a := Analyze(Input{Platform: "newapi", UsageContract: "newapi_04dfcbb7", Model: "gpt-6.2-sol", Record: row})
			if tc.valid {
				if a.Normalization.Status != "normalized" || a.Estimate.ReferenceUSD == "" {
					t.Fatalf("合法账单未正常试算: %+v", a)
				}
			} else if a.Normalization.Status != "unknown" || a.Normalization.Usage != nil || a.Estimate.ReferenceUSD != "" {
				t.Fatalf("坏缓存证据被当作已知零并给出金额: %+v", a)
			}
		})
	}
	object, ok := DecodeUsageObject(`{"count":9007199254740991}`)
	if !ok || object["count"] != json.Number("9007199254740991") {
		t.Fatal("严格对象解码丢失数字原文")
	}
}

// TestNewAPICacheWriteEitherTTL 验证总写入与任意明确TTL桶可以守恒求出另一桶，缺失全部TTL及矛盾分桶保持未知。
// 合成OpenAI输入含100创建token，不依赖真实平台；精确30m/12h金额及负数失败均由纯函数验证，无需清理。
func TestNewAPICacheWriteEitherTTL(t *testing.T) {
	for _, tc := range []struct {
		name        string
		split       map[string]any
		short, long int64
		valid       bool
	}{
		{"only 30m", map[string]any{"cache_creation_tokens_30m": 100}, 100, 0, true},
		{"30m plus remainder", map[string]any{"cache_creation_tokens_30m": 40}, 40, 60, true},
		{"only 12h", map[string]any{"cache_creation_tokens_12h": 100}, 0, 100, true},
		{"both agree", map[string]any{"cache_creation_tokens_30m": 40, "cache_creation_tokens_12h": 60}, 40, 60, true},
		{"both conflict", map[string]any{"cache_creation_tokens_30m": 40, "cache_creation_tokens_12h": 70}, 0, 0, false},
		{"unknown TTL", map[string]any{}, 0, 0, false},
		{"null TTL", map[string]any{"cache_creation_tokens_30m": nil}, 0, 0, false},
		{"negative", map[string]any{"cache_creation_tokens_30m": -1}, 0, 0, false},
		{"exceeds total", map[string]any{"cache_creation_tokens_30m": 101}, 0, 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			other := map[string]any{"cache_tokens": 0, "cache_creation_tokens": 100, "usage_semantic": "openai"}
			for k, v := range tc.split {
				other[k] = v
			}
			a := Analyze(Input{Platform: "newapi", UsageContract: "newapi_04dfcbb7", Model: "gpt-6.2-sol", Record: map[string]any{"prompt_tokens": 110, "completion_tokens": 0, "other": other}})
			if !tc.valid {
				if a.Normalization.Status != "unknown" || a.Estimate.ReferenceUSD != "" {
					t.Fatalf("矛盾TTL给出了金额: %+v", a)
				}
				return
			}
			u := a.Normalization.Usage
			if u == nil || u.OrdinaryInput != 10 || u.CacheWrite30m != tc.short || u.CacheWrite12h != tc.long || u.TotalInput != 110 {
				t.Fatalf("互斥TTL守恒失败: %+v", a)
			}
			if tc.name == "only 30m" && a.Estimate.ReferenceUSD != "0.00027" {
				t.Fatalf("30m参考价错误: %+v", a.Estimate)
			}
		})
	}
}
