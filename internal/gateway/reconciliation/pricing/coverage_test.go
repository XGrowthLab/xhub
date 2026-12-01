package pricing

import (
	"reflect"
	"testing"
)

// TestCoveragePreservesUnknownDeployments 验证已知、未知/别名、空身份及停用部署全部保留；计价名不能替代真实上游身份。
// 纯输入不写存储，无需清理；同时校验支持维度与缺项不混为免费。
func TestCoveragePreservesUnknownDeployments(t *testing.T) {
	input := []DeploymentIdentity{
		{ID: "known", Name: "B", UpstreamModel: "claude-opus-5-5", Supplier: "supplier-a"},
		{ID: "alias", Name: "A", UpstreamModel: "claude-haiku-4-5", PricingModel: "claude-haiku-4-5-20251001", Disabled: true},
		{ID: "empty", Name: "C", PricingModel: "gpt-6.2-sol"},
	}
	got := Coverage(input)
	if len(got) != 3 || got[0].ID != "alias" || got[0].Status != "unknown" || !got[0].Disabled || len(got[0].MissingDimensions) != 7 {
		t.Fatalf("未知别名或停用部署被隐藏/猜价: %+v", got)
	}
	if got[1].Status != "reference_available" || got[1].ProfileID != "opus55" || len(got[1].SupportedDimensions) != 5 || !reflect.DeepEqual(got[1].MissingDimensions, []string{"cache_write_30m", "cache_write_12h"}) {
		t.Fatalf("维度范围错误: %+v", got[1])
	}
	if got[2].Status != "unknown" || input[0].ID != "known" {
		t.Fatal("空上游身份被计价名覆盖或修改调用方排序")
	}
	if rows := Coverage(nil); rows == nil || len(rows) != 0 {
		t.Fatalf("空覆盖应返回数组: %#v", rows)
	}
}

// TestExpandedClaudeReferences 对14个新增官网精确型号校验独立费率和容量；特别避免缓存读取统一乘0.1造成新型号高估。
// 正常混合缓存、超容量及动态别名均覆盖；仅纯函数，无需清理。
func TestExpandedClaudeReferences(t *testing.T) {
	for _, tc := range []struct {
		model, read, want string
		max               int64
	}{
		{"claude-fable-5-2", "0.2", "0.002144", 128000},
		{"claude-opus-5-5", "0.2", "0.001074", 128000},
		{"claude-sonnet-5-5", "0.1", "0.000537", 128000},
		{"claude-mythos-5-2", "0.2", "0.002144", 128000},
		{"claude-fable-5-1", "0.25", "0.00268", 128000},
		{"claude-mythos-5-1", "0.25", "0.00268", 128000},
		{"claude-fable-5", "1", "0.002695", 128000},
		{"claude-mythos-5", "1", "0.002695", 128000},
		{"claude-opus-5", "0.5", "0.0013475", 128000},
		{"claude-opus-4-8", "0.5", "0.0013475", 128000},
		{"claude-opus-4-7", "0.5", "0.0013475", 128000},
		{"claude-opus-4-6", "0.5", "0.0013475", 128000},
		{"claude-opus-4-5-20251101", "0.5", "0.0013475", 64000},
		{"claude-sonnet-5", "0.2", "0.000539", 128000},
	} {
		t.Run(tc.model, func(t *testing.T) {
			p, ok := ProfileForModel(tc.model)
			if !ok || p.Rates["cache_read"] != tc.read || len(p.Reference.SourceURLs) < 2 {
				t.Fatalf("型号官价证据不完整: %+v", p)
			}
			u := Usage{OrdinaryInput: 100, CacheRead: 20, CacheWrite5m: 30, CacheWrite1h: 40, TotalInput: 190, OutputTotal: 10}
			got := Evaluate(tc.model, u, Context{})
			if got.ReferenceUSD != tc.want {
				t.Fatalf("混合TTL参考价want=%s got=%+v", tc.want, got)
			}
			u.OutputTotal = tc.max + 1
			if got := Evaluate(tc.model, u, Context{}); got.Status != "unknown" {
				t.Fatalf("超过输出容量仍给金额: %+v", got)
			}
		})
	}
	if _, ok := ProfileForModel("claude-opus-4-5"); ok {
		t.Fatal("动态alias冒充固定版本")
	}
}
