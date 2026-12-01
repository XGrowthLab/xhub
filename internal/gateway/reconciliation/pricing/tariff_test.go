package pricing

import (
	"testing"
	"time"
)

// haikuTariffFixture 构造独立已知的五维度标准报价，用于纯比较器测试；返回新切片避免相互污染，无存储。
func haikuTariffFixture() []TariffBand {
	return []TariffBand{{InputRange: [2]int64{0, -1}, OutputRange: [2]int64{0, -1}, Rates: []TariffRate{
		{Measure: "token", Side: "input", Window: "all", USDPerToken: "0.000001"},
		{Measure: "token", Side: "output", Window: "all", USDPerToken: "0.000005"},
		{Measure: "token", Side: "cache_read", Window: "all", USDPerToken: "0.0000001"},
		{Measure: "token", Side: "cache_write", SourceKey: "c_cache", Window: "all", USDPerToken: "0.00000125"},
		{Measure: "token", Side: "cache_write", Variant: "1h", Window: "all", USDPerToken: "0.000002"},
	}}}
}

// TestTariffReferenceGate 覆盖完整匹配、独立缺价/时间窗/TTL/非整数范围等拒绝及核验时效边界；固定时钟避免随运行日漂移。
// 每例修改全新候选或价卡，不改全局目录或生产配置，无需清理。
func TestTariffReferenceGate(t *testing.T) {
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	for _, tc := range []struct {
		name, status, reason string
		mutate               func(*Profile, *[]TariffBand, *time.Time)
	}{
		{"match", "verified", "", func(*Profile, *[]TariffBand, *time.Time) {}},
		{"difference", "conflict", "official_rate_difference", func(_ *Profile, b *[]TariffBand, _ *time.Time) { (*b)[0].Rates[2].USDPerToken = "0.0000002" }},
		{"missing-ttl", "unknown", "official_dimensions_missing", func(_ *Profile, b *[]TariffBand, _ *time.Time) { (*b)[0].Rates = (*b)[0].Rates[:4] }},
		{"ambiguous-ttl", "unknown", "official_rate_dimension_unknown", func(_ *Profile, b *[]TariffBand, _ *time.Time) { (*b)[0].Rates[3].SourceKey = "unknown" }},
		{"duplicate", "unknown", "snapshot_duplicate_dimension", func(_ *Profile, b *[]TariffBand, _ *time.Time) {
			(*b)[0].Rates = append((*b)[0].Rates, (*b)[0].Rates[0])
		}},
		{"non-token", "unknown", "official_rate_dimension_unknown", func(_ *Profile, b *[]TariffBand, _ *time.Time) { (*b)[0].Rates[0].Measure = "picture" }},
		{"peak", "unknown", "official_rate_dimension_unknown", func(_ *Profile, b *[]TariffBand, _ *time.Time) { (*b)[0].Rates[0].Window = "peak" }},
		{"negative", "unknown", "official_rate_dimension_unknown", func(_ *Profile, b *[]TariffBand, _ *time.Time) { (*b)[0].Rates[0].USDPerToken = "-1" }},
		{"gap", "unknown", "official_range_incomplete", func(_ *Profile, b *[]TariffBand, _ *time.Time) { (*b)[0].InputRange[0] = 1 }},
		{"partial", "unknown", "official_range_incomplete", func(_ *Profile, b *[]TariffBand, _ *time.Time) { (*b)[0].InputRange[1] = 100 }},
		{"output-conditional", "unknown", "official_output_range_unverified", func(_ *Profile, b *[]TariffBand, _ *time.Time) { (*b)[0].OutputRange = [2]int64{1, -1} }},
		{"unsupported-ttl", "unknown", "unsupported_price_dimension:cache_write_12h", func(_ *Profile, b *[]TariffBand, _ *time.Time) { (*b)[0].Rates[4].Variant = "12h" }},
		{"expired-boundary", "expired", "official_reference_expired", func(_ *Profile, _ *[]TariffBand, n *time.Time) { *n = time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC) }},
		{"future-review", "unknown", "official_reference_unverified", func(p *Profile, _ *[]TariffBand, _ *time.Time) { p.Reference.CheckedAt = "2026-12-02" }},
		{"invalid-date", "unknown", "official_reference_unverified", func(p *Profile, _ *[]TariffBand, _ *time.Time) { p.Reference.CheckedAt = "invalid" }},
		{"historical", "unknown", "historical_model_reference", func(p *Profile, _ *[]TariffBand, _ *time.Time) { p.Reference.Historical = true }},
		{"ended-price", "unknown", "reference_not_effective", func(p *Profile, _ *[]TariffBand, _ *time.Time) { p.Reference.EffectiveTo = "2026-12-01T00:00:00Z" }},
		{"missing-source", "unknown", "official_reference_unverified", func(p *Profile, _ *[]TariffBand, _ *time.Time) { p.Reference.SourceURLs = nil }},
		{"time-policy", "unknown", "official_time_policy_unverified", func(p *Profile, _ *[]TariffBand, _ *time.Time) { p.TimePolicy = "requires-holiday-evidence" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, _ := ProfileForModel("claude-haiku-4-5-20251001")
			bands := haikuTariffFixture()
			at := now
			tc.mutate(&p, &bands, &at)
			got := CompareTariffWithProfile(p, bands, at)
			if got.Status != tc.status {
				t.Fatalf("门禁状态=%s want=%s %+v", got.Status, tc.status, got)
			}
			if tc.reason != "" && (len(got.Reasons) == 0 || got.Reasons[0] != tc.reason) {
				t.Fatalf("原因缺失: %+v", got)
			}
			if tc.name == "match" && (got.ReviewExpiresAt != "2026-12-08T00:00:00Z" || len(got.Differences) != 5 || got.Reference.EffectiveTo != "") {
				t.Fatalf("核验时效伪造官价有效期或漏维度: %+v", got)
			}
		})
	}
	if got := CompareTariff("claude-haiku-4-5", haikuTariffFixture(), now); got.Status != "unknown" || len(got.MissingDimensions) != 7 {
		t.Fatalf("动态别名被补猜: %+v", got)
	}
}

// TestTariffThresholdConservation 验证总输入阈值左右边界按整笔费率比较；覆盖混合TTL并确保错位分档产生明确价差。
// 两档来自独立已知Haiku5.5五倍价格，固定时钟、无数据库副作用。
func TestTariffThresholdConservation(t *testing.T) {
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	bands := haikuTariffFixture()
	bands[0].InputRange = [2]int64{0, 100000}
	prices := []string{"1e-7", "5e-7", "1e-8", "1.25e-7", "2e-7"}
	for i := range prices {
		bands[0].Rates[i].USDPerToken = prices[i]
	}
	high := bands[0]
	high.InputRange = [2]int64{100000, -1}
	high.Rates = append([]TariffRate(nil), bands[0].Rates...)
	for i, s := range []string{"5e-7", "2.5e-6", "5e-8", "6.25e-7", "1e-6"} {
		high.Rates[i].USDPerToken = s
	}
	bands = append(bands, high)
	if got := CompareTariff("claude-haiku-5-5", bands, now); got.Status != "verified" || len(got.Differences) != 10 {
		t.Fatalf("完整分档未通过: %+v", got)
	}
	bands[0].InputRange[1] = 100001
	bands[1].InputRange[0] = 100001
	got := CompareTariff("claude-haiku-5-5", bands, now)
	if got.Status != "conflict" {
		t.Fatalf("100001边界错位被忽略: %+v", got)
	}
	found := false
	for _, d := range got.Differences {
		if d.InputRange == [2]int64{100000, 100001} && d.Dimension == "ordinary_input" && d.Difference == "-0.4" {
			found = true
		}
	}
	if !found {
		t.Fatalf("缺少错位区间的精确价差: %+v", got)
	}
}

// TestTariffOpenAIShortCacheAlias 验证 c_cache/30m 同价兼容声明只允许各一次；未知、矛盾或交替重复不会被自动吞掉。
// 使用固定官网规则与时钟，并将完整长文档位也列出，纯函数无持久化副作用。
func TestTariffOpenAIShortCacheAlias(t *testing.T) {
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	low := TariffBand{InputRange: [2]int64{0, 272000}, OutputRange: [2]int64{0, -1}, Rates: []TariffRate{
		{Measure: "token", Side: "input", Window: "all", USDPerToken: "0.000002"},
		{Measure: "token", Side: "output", Window: "all", USDPerToken: "0.00001"},
		{Measure: "token", Side: "cache_read", Window: "all", USDPerToken: "0.0000001"},
		{Measure: "token", Side: "cache_write", SourceKey: "c_cache", Window: "all", USDPerToken: "0.0000025"},
		{Measure: "token", Side: "cache_write", SourceKey: "c_30m_cache", Variant: "30m", Window: "all", USDPerToken: "0.0000025"},
		{Measure: "token", Side: "cache_write", Variant: "12h", Window: "all", USDPerToken: "0.000005"},
	}}
	high := low
	high.InputRange = [2]int64{272000, -1}
	high.Rates = append([]TariffRate(nil), low.Rates...)
	for i, s := range []string{"0.000004", "0.000015", "0.0000002", "0.000005", "0.000005", "0.00001"} {
		high.Rates[i].USDPerToken = s
	}
	for _, tc := range []struct {
		name     string
		extra    bool
		conflict bool
		want     string
	}{{"alias-match", false, false, "verified"}, {"alias-conflict", false, true, "unknown"}, {"third-alias", true, false, "unknown"}} {
		t.Run(tc.name, func(t *testing.T) {
			b := low
			b.Rates = append([]TariffRate(nil), low.Rates...)
			if tc.extra {
				b.Rates = append(b.Rates, b.Rates[3])
			}
			if tc.conflict {
				b.Rates[4].USDPerToken = "0.01"
			}
			got := CompareTariff("gpt-6.2-sol", []TariffBand{b, high}, now)
			if got.Status != tc.want {
				t.Fatalf("别名检查=%+v want=%s", got, tc.want)
			}
		})
	}
}
