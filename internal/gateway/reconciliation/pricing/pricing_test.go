package pricing

import (
	"encoding/json"
	"math/big"
	"os"
	"reflect"
	"strings"
	"testing"
)

// TestGatewayOfficialFixtures 将独立Decimal样本送入产品规则，覆盖三条实机日志和 27 条源码合成/负向样本，包括异常语义。
// 原始数据来源种类保留；测试不访问公网或修改资金。期望金额由独立样例提供，不能由产品函数生成。
func TestGatewayOfficialFixtures(t *testing.T) {
	raw, err := os.ReadFile("testdata/gateway-fixtures.json")
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Fixtures []struct {
			ID        string         `json:"id"`
			Platform  string         `json:"platform"`
			Contract  string         `json:"contract"`
			Raw       map[string]any `json:"raw"`
			BillingAt string         `json:"billing_at"`
			Holiday   *bool          `json:"is_chinese_public_holiday"`
			Expected  struct {
				Status   string `json:"status"`
				Usage    Usage  `json:"normalized"`
				Official string `json:"official_usd"`
				Gateway  string `json:"gateway_usd"`
			} `json:"expected"`
		} `json:"fixtures"`
	}
	d := json.NewDecoder(strings.NewReader(string(raw)))
	d.UseNumber()
	if err = d.Decode(&doc); err != nil {
		t.Fatal(err)
	}
	for _, tc := range doc.Fixtures {
		t.Run(tc.ID, func(t *testing.T) {
			model, _ := tc.Raw["model_name"].(string)
			if model == "" {
				model, _ = tc.Raw["model"].(string)
			}
			contract := "newapi_04dfcbb7"
			if tc.Platform == "sub2api" {
				contract = "sub2api_f53641e5"
			}
			if tc.Contract == "unknown_legacy" {
				contract = "unknown"
			}
			result := Analyze(Input{Platform: tc.Platform, UsageContract: contract, Model: model, Record: tc.Raw, ObservedUSD: tc.Expected.Gateway, Context: Context{BillingAt: tc.BillingAt, ContextBand: "short", Holiday: tc.Holiday, CalendarEvidence: "explicit_synthetic_calendar", Channel: "first_party", Region: "global", ServiceTier: "standard"}})
			if tc.Expected.Status != "priced" {
				reasons := append(append([]string{}, result.Normalization.Reasons...), result.Estimate.Reasons...)
				if !containsReason(reasons, tc.Expected.Status) || result.Estimate.ReferenceUSD != "" {
					t.Fatalf("负向样例错误: %+v", result)
				}
				return
			}
			if result.Normalization.Status != "normalized" || !reflect.DeepEqual(*result.Normalization.Usage, tc.Expected.Usage) {
				t.Fatalf("互斥桶错误: %+v want=%+v", result.Normalization, tc.Expected.Usage)
			}
			if result.Estimate.Status != "reference_only" || result.Estimate.ReferenceUSD != strings.TrimRight(strings.TrimRight(tc.Expected.Official, "0"), ".") {
				got, gok := decimal(result.Estimate.ReferenceUSD)
				want, wok := decimal(tc.Expected.Official)
				if !gok || !wok || got.Cmp(want) != 0 {
					t.Fatalf("参考分项费用错误: %+v want=%s", result.Estimate, tc.Expected.Official)
				}
			}
			if !containsReason(result.Estimate.Reasons, "historical_effectivity_unverified") {
				t.Fatal("当前快照被冒充历史官方有效性证明")
			}
			sum := new(big.Rat)
			for _, part := range result.Estimate.Components {
				amount, ok := decimal(part.AmountUSD)
				if !ok {
					t.Fatal(part)
				}
				sum.Add(sum, amount)
			}
			expected, _ := decimal(tc.Expected.Official)
			if sum.Cmp(expected) != 0 {
				t.Fatalf("分项之和=%s, 期望=%s", money(sum), tc.Expected.Official)
			}
		})
	}
}

// containsReason 仅供测试查找稳定原因码；不修改输入或依赖全局状态。
func containsReason(reasons []string, want string) bool {
	for _, reason := range reasons {
		if reason == want {
			return true
		}
	}
	return false
}

// TestNormalizationBoundaries 验证缺失/零/溢出、推理子项及表达式折算不能污染真实用量；纯内存，无清理。
func TestNormalizationBoundaries(t *testing.T) {
	base := map[string]any{"prompt_tokens": json.Number("100"), "completion_tokens": json.Number("10"), "other": map[string]any{"cache_tokens": 20, "billing_tokens": map[string]any{"p": 999999, "cr": 888888, "cc": 777777}}}
	got := Normalize("newapi", "newapi_04dfcbb7", "gpt-6.2-sol", base)
	if got.Usage == nil || got.Usage.OrdinaryInput != 80 {
		t.Fatalf("折算操作数不应当作真usage: %+v", got)
	}
	base["completion_tokens_details"] = map[string]any{"reasoning_tokens": 8}
	got = Normalize("newapi", "newapi_04dfcbb7", "gpt-6.2-sol", base)
	if got.Usage == nil || got.Usage.OutputTotal != 10 || got.Usage.ReasoningTokens == nil || *got.Usage.ReasoningTokens != 8 {
		t.Fatal("推理子项错误累计或遗漏")
	}
	base["completion_tokens_details"] = map[string]any{"reasoning_tokens": 11}
	if got = Normalize("newapi", "newapi_04dfcbb7", "gpt-6.2-sol", base); got.Status != "unknown" {
		t.Fatal("超出输出的推理计量被接受")
	}
	delete(base, "completion_tokens_details")
	for _, bad := range []any{nil, true, -1, 0.5, json.Number("9007199254740992"), "not-a-number"} {
		base["prompt_tokens"] = bad
		if got = Normalize("newapi", "newapi_04dfcbb7", "gpt-6.2-sol", base); got.Status != "unknown" {
			t.Fatalf("非法输入%v被接受", bad)
		}
	}
	base["prompt_tokens"] = 0
	base["other"] = map[string]any{}
	got = Normalize("newapi", "newapi_04dfcbb7", "gpt-6.2-sol", base)
	if got.Usage == nil || got.Usage.TotalInput != 0 {
		t.Fatal("显式零不应视为缺失")
	}
	delete(base, "prompt_tokens")
	if got = Normalize("newapi", "newapi_04dfcbb7", "gpt-6.2-sol", base); !containsReason(got.Reasons, "missing_usage") {
		t.Fatal("缺失被补零")
	}
}

// TestReferenceConditions 验证身份、真实服务条件、缺价和过期前价格均不能误标可核验；日期及币值无外部依赖。
func TestReferenceConditions(t *testing.T) {
	usage := Usage{OrdinaryInput: 100, TotalInput: 100, OutputTotal: 5}
	for _, tc := range []struct {
		name, model, reason string
		ctx                 Context
		usage               Usage
	}{
		{"capacity", "claude-haiku-4-5-20251001", "model_capacity_exceeded", Context{}, Usage{OrdinaryInput: 200000, TotalInput: 200000, OutputTotal: 1}},
		{"output-capacity", "claude-haiku-5-5", "model_capacity_exceeded", Context{}, Usage{OrdinaryInput: 1, TotalInput: 1, OutputTotal: 128001}},
		{"alias", "claude-haiku", "official_model_identity_unknown", Context{}, usage},
		{"fast", "claude-haiku-5-5", "unsupported_service_tier", Context{ServiceTier: "fast"}, usage},
		{"region", "claude-haiku-5-5", "unsupported_region", Context{Region: "us"}, usage},
		{"cloud", "claude-haiku-5-5", "unsupported_billing_platform", Context{Channel: "bedrock"}, usage},
		{"context", "gpt-6.2-sol", "context_band_conflict", Context{ContextBand: "long"}, usage},
		{"before-effective", "claude-3-5-haiku-20241022", "reference_not_effective", Context{BillingAt: "2024-11-01T00:00:00Z"}, usage},
		{"unsupported-ttl", "claude-haiku-5-5", "unsupported_price_dimension:cache_write_12h", Context{}, Usage{CacheWrite12h: 2, TotalInput: 2}},
		{"calendar", "deepseek-flash", "holiday_calendar_unknown", Context{BillingAt: "2026-12-01T01:00:00Z"}, usage},
		{"timestamp", "deepseek-flash", "billing_time_unknown", Context{}, usage},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := Evaluate(tc.model, tc.usage, tc.ctx)
			if got.Status != "unknown" || got.ReferenceUSD != "" || !containsReason(got.Reasons, tc.reason) {
				t.Fatalf("缺条件返回了价格: %+v", got)
			}
		})
	}
	// UTC周五22点已是北京时间周六，不能按UTC星期误判峰时；非峰不要求无关假日证据。
	if got := Evaluate("deepseek-flash", usage, Context{BillingAt: "2026-12-04T22:00:00Z"}); got.ReferenceUSD != "0.000018" {
		t.Fatalf("北京时间周末费用错误: %+v", got)
	}
}

// TestProfilesAndMoney 验证公开规则可审计且副本隔离、精确小额及金额分解守恒；不写外部状态。
func TestProfilesAndMoney(t *testing.T) {
	profiles := Profiles()
	if len(profiles) != 20 || len(Capabilities()) != 2 {
		t.Fatal("能力清单遗漏")
	}
	for _, p := range profiles {
		if p.Reference.Hash == "" || len(p.Reference.SourceURLs) == 0 || p.Currency != "USD" {
			t.Fatal("缺少规则来源")
		}
	}
	profiles[0].Rates["ordinary_input"] = "99"
	fresh, _ := ProfileForModel("claude-3-5-haiku-20241022")
	if fresh.Rates["ordinary_input"] != "0.8" {
		t.Fatal("调用者能污染全局价卡")
	}
	if ValidContract("newapi", "sub2api_f53641e5") || ValidContract("newapi", "future") {
		t.Fatal("错误版本契约可保存")
	}
	exponent, validExponent := decimal("2e-7")
	if !validExponent || money(exponent) != "0.0000002" {
		t.Fatal("真实JSON科学计数法快照单价不能解析")
	}
	tiny, ok := decimal("0.000000000000000000000001")
	if !ok || money(tiny) != "0.000000000000000000000001" {
		t.Fatal("小额精度损失")
	}
	for _, bad := range []string{"NaN", "1/3", "1e999", ""} {
		if _, ok := decimal(bad); ok {
			t.Fatal("非法金额被接受")
		}
	}
	row := map[string]any{"input_tokens": 1000, "output_tokens": 100, "cache_read_tokens": 0}
	result := Analyze(Input{Platform: "sub2api", UsageContract: "sub2api_f53641e5", Model: "claude-haiku-4-5-20251001", Record: row, BaseUSD: "0.0015", ObservedUSD: "0.003"})
	if result.DifferenceUSD != "0.0015" || len(result.Differences) != 2 || result.Differences[0].AmountUSD != "0.0015" || result.Differences[1].AmountUSD != "0" {
		t.Fatalf("基础与实扣差额分解不守恒: %+v", result)
	}
}

// TestSnapshotAudit 验证真实AppliedRate形状的逐维度比较、计费量区别及差额守恒；无数据库或外部服务。
func TestSnapshotAudit(t *testing.T) {
	input := Input{Platform: "sub2api", UsageContract: "sub2api_f53641e5", Model: "claude-haiku-4-5-20251001", Record: map[string]any{"input_tokens": 1000, "output_tokens": 100}, ObservedUSD: "0.003"}
	a := Analyze(input)
	raw := json.RawMessage(`{"applied":[{"measure":"token","side":"input","usd":0.000002,"quantity":1000},{"measure":"token","side":"output","usd":0.00001,"quantity":100}]}`)
	AttachSnapshot(&a, input.Model, raw, "0.003", Context{})
	if a.Snapshot.Status != "billed_reference_only" || a.Snapshot.ArithmeticDifferenceUSD != "0" || a.Snapshot.Estimate.ReferenceUSD != "0.0015" || len(a.Snapshot.RateDifferences) != 2 {
		t.Fatalf("快照复核失败: %+v", a.Snapshot)
	}
	sum := new(big.Rat)
	for _, item := range a.Snapshot.DifferenceComponents {
		v, ok := decimal(item.AmountUSD)
		if !ok {
			t.Fatal(item)
		}
		sum.Add(sum, v)
	}
	if sum.Sign() != 0 {
		t.Fatalf("双方费用相同时分解不能非零: %s", money(sum))
	}
	for _, bad := range []string{`{}`, `{"applied":[{"measure":"token","side":"input","usd":1,"quantity":1,"fallback":true}]}`, `{"applied":[{"measure":"query","side":"input","usd":1,"quantity":1}]}`, `{"applied":[{"measure":"token","side":"input","usd":1,"quantity":1},{"measure":"token","side":"input","usd":1,"quantity":1}]}`, `{"applied":[{"measure":"token","side":"cache_write","usd":1,"quantity":1}]}`} {
		AttachSnapshot(&a, input.Model, json.RawMessage(bad), "0.003", Context{})
		if a.Snapshot.Status != "unknown" {
			t.Fatalf("不完整/歧义快照被接受: %+v", a.Snapshot)
		}
	}
}

// TestOpenAIOfficialContextBoundary 验证官网272K整笔边界，所有缓存桶计入总输入，输入/缓存倍率与输出倍率分开。
// 金额独立手算：272000=0.165，272001=0.329504；不读取网络、不会更改任何价表。
func TestOpenAIOfficialContextBoundary(t *testing.T) {
	for _, tc := range []struct {
		input int64
		want  string
	}{{72000, "0.165"}, {72001, "0.329504"}} {
		usage := Usage{OrdinaryInput: tc.input, CacheRead: 200000, TotalInput: tc.input + 200000, OutputTotal: 100}
		result := Evaluate("gpt-6.2-sol", usage, Context{})
		if result.ReferenceUSD != tc.want {
			t.Fatalf("GPT边界%d价格=%s，期望%s", usage.TotalInput, result.ReferenceUSD, tc.want)
		}
	}
	usage := Usage{OrdinaryInput: 72000, CacheRead: 199900, CacheWrite30m: 100, CacheWrite12h: 1, TotalInput: 272001, OutputTotal: 100}
	if got := Evaluate("gpt-6.2-sol", usage, Context{}); got.ReferenceUSD != "0.32999" {
		t.Fatalf("缓存写入跨阈值错误: %+v", got)
	}
}
