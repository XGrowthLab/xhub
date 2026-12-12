package reconciliation

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/gateway/reconciliation/pricing"
)

// TestLocalPricingContextFrozenClock 验证本地价表冻结时间优先于稍晚的发送时间，坏/空时刻不能借另一时钟补造。
// 覆盖现代快照、旧无字段、非法对象和纳秒时区；只使用内存账单，无外部清理。
func TestLocalPricingContextFrozenClock(t *testing.T) {
	local, _ := time.Parse(time.RFC3339, "2026-12-01T01:00:01Z")
	for _, tc := range []struct{ name, source, want string }{
		{"legacy", "", "2026-12-01T01:00:01Z"},
		{"legacy without clock", `{}`, "2026-12-01T01:00:01Z"},
		{"frozen before boundary", `{"frozen_at":"2026-12-01T08:59:59.123456789+08:00"}`, "2026-12-01T08:59:59.123456789+08:00"},
		{"bad clock", `{"frozen_at":"not-a-time"}`, ""},
		{"null clock", `{"frozen_at":null}`, ""},
		{"zero clock", `{"frozen_at":"0001-01-01T00:00:00Z"}`, ""},
		{"broken source", `{`, ""},
		{"null source", `null`, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := localPricingContext(LocalRecord{Timestamp: local, PriceSource: json.RawMessage(tc.source)})
			if got.BillingAt != tc.want {
				t.Fatalf("本地冻结时钟选择错误：%q，期望%q", got.BillingAt, tc.want)
			}
		})
	}
}

// TestEvidenceKeepsOtherValidity 验证导入脱敏不抹掉合法空对象，也不把坏JSON变成可试算的零缓存。
// 使用含秘密的损坏文本和真实数字字段；语义类型损坏时保留异常标记，不保存对象原文，纯内存无清理。
func TestEvidenceKeepsOtherValidity(t *testing.T) {
	for _, tc := range []struct {
		name  string
		other any
		valid bool
	}{
		{"explicit", map[string]any{"usage_semantic": "openai"}, true},
		{"invalid boolean", map[string]any{"usage_semantic": false}, false},
		{"invalid number", `{"usage_semantic":123}`, false},
		{"invalid object", `{"usage_semantic":{"private":"must-not-export"}}`, false},
		{"invalid null", `{"usage_semantic":null}`, false},
		{"empty", map[string]any{}, true}, {"zero omitted", `{"model_ratio":1}`, true}, {"broken", `{"secret":"must-not-export"`, false}, {"trailing", `{} {"secret":"must-not-export"}`, false}, {"missing", nil, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			row := map[string]any{"prompt_tokens": 100, "completion_tokens": 10}
			if tc.other != nil {
				row["other"] = tc.other
			}
			clean := evidence(row)
			value, present := clean["other"]
			if present != (tc.other != nil) || (tc.name == "broken" || tc.name == "trailing") && value != nil {
				t.Fatalf("脱敏没有保留缺失与损坏的证据形状：%#v", clean)
			}
			if tc.valid {
				if _, ok := value.(map[string]any); !ok {
					t.Fatalf("合法other对象没有保留：%#v", clean)
				}
			}
			raw, _ := json.Marshal(clean)
			if strings.Contains(string(raw), "must-not-export") {
				t.Fatal("导入失败原文泄漏秘密")
			}
			n := pricing.Normalize("newapi", "newapi_04dfcbb7", "gpt-6.2-sol", clean)
			if (n.Status == "normalized") != tc.valid {
				t.Fatalf("脱敏改变证据有效性: %+v %+v", clean, n)
			}
		})
	}
}

// TestEvidencePreservesUnsupportedModalCounts 验证全部已识别图像/音频字段在各已支持位置脱敏后仍拒绝文本官价试算。
// 输入为纯计数，不携带内容；原行和脱敏行都必须unknown，避免导出记录比原始账单看起来更完整，无需清理。
func TestEvidencePreservesUnsupportedModalCounts(t *testing.T) {
	for _, key := range strings.Fields("image_input_tokens image_output_tokens image_tokens audio_tokens image_count audio_input_tokens audio_output_tokens") {
		for _, path := range []string{"row", "other", "prompt_tokens_details", "completion_tokens_details", "other.prompt_tokens_details", "other.completion_tokens_details"} {
			t.Run(path+"/"+key, func(t *testing.T) {
				other := map[string]any{}
				row := map[string]any{"prompt_tokens": 100, "completion_tokens": 10, "other": other}
				switch path {
				case "row":
					row[key] = 1
				case "other":
					other[key] = 1
				default:
					if strings.HasPrefix(path, "other.") {
						other[strings.TrimPrefix(path, "other.")] = map[string]any{key: 1}
					} else {
						row[path] = map[string]any{key: 1}
					}
				}
				for _, input := range []map[string]any{row, evidence(row)} {
					n := pricing.Normalize("newapi", "newapi_04dfcbb7", "gpt-6.2-sol", input)
					if n.Status != "unknown" || len(n.Reasons) != 1 || n.Reasons[0] != "unsupported_usage_dimension" {
						t.Fatalf("脱敏改变了已识别模态证据：%v %+v", input, n)
					}
				}
			})
		}
	}
}

// TestMatchedPricingUsesOwnContext 验证关联双方跨北京时间峰谷边界时各自使用自己的时刻，供应商执行等级也不能污染本地。
// 日历未持久化则峰时参考保持unknown；非峰时按本地快照试算，零本地时间不能借供应商时间，无外部存储。
func TestMatchedPricingUsesOwnContext(t *testing.T) {
	for _, tc := range []struct{ name, supplierAt, localAt, supplierTier, supplierState, localState string }{
		{"local offpeak supplier peak", "2026-12-01T01:00:01Z", "2026-12-01T00:59:59Z", "", "unknown", "reference_only"},
		{"local peak supplier offpeak", "2026-12-01T00:59:59Z", "2026-12-01T01:00:01Z", "", "reference_only", "unknown"},
		{"supplier priority", "2026-12-01T00:59:59Z", "2026-12-01T00:59:58Z", "priority", "unknown", "reference_only"},
		{"local time missing", "2026-12-01T00:59:59Z", "", "", "reference_only", "unknown"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			src := fixtureSource()
			src.UsageContract = "newapi_04dfcbb7"
			row := fixtureRecord()
			row["created_at"] = tc.supplierAt
			row["model_name"] = "deepseek-flash"
			row["prompt_tokens"] = 1000
			row["completion_tokens"] = 0
			row["other"] = map[string]any{}
			row["service_tier"] = tc.supplierTier
			stamp, _ := time.Parse(time.RFC3339, tc.localAt)
			local := LocalRecord{RequestID: "local", Supplier: "supplier-a", UpstreamID: "upstream-1", Model: "deepseek-flash", Amount: "0.00015", Timestamp: stamp, PriceSnapshot: json.RawMessage(`{"applied":[{"measure":"token","side":"input","usd":0.00000015,"quantity":1000}]}`)}
			from, _ := time.Parse(time.RFC3339, "2026-12-01T00:00:00Z")
			run := compare(src, []map[string]any{row}, []LocalRecord{local}, "500000", from, from.Add(24*time.Hour))
			a := run.Findings[0].PricingAnalysis
			if a.Estimate.Status != tc.supplierState || a.Snapshot == nil || a.Snapshot.Estimate.Status != tc.localState {
				t.Fatalf("双方执行证据混用: %+v", a)
			}
			if tc.localState == "reference_only" && a.Snapshot.Estimate.ReferenceUSD != "0.00015" {
				t.Fatalf("本地非峰价错误: %+v", a.Snapshot)
			}
			if tc.localState == "unknown" && a.Snapshot.Estimate.ReferenceUSD != "" {
				t.Fatal("缺本地时间/日历仍给出确定参考金额")
			}
		})
	}
}
