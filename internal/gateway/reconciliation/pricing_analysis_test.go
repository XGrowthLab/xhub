package reconciliation

import (
	"context"
	"testing"
	"time"
)

// TestPricingInputAndSourceContract 验证显式版本授权持久化、平台不符拒绝及账单执行条件只取实际证据；内存存储随测试回收。
func TestPricingInputAndSourceContract(t *testing.T) {
	svc := Service{Store: memoryStore{}, Key: "test"}
	src := fixtureSource()
	src.UsageContract = "newapi_04dfcbb7"
	saved, err := svc.Save(context.Background(), "", src)
	if err != nil || saved.UsageContract != src.UsageContract {
		t.Fatalf("契约未保存: %+v %v", saved, err)
	}
	saved.UsageContract = "sub2api_f53641e5"
	if _, err = svc.Save(context.Background(), saved.ID, saved); err == nil {
		t.Fatal("错误平台契约可保存")
	}
	row := fixtureRecord()
	row["model_name"] = "claude-haiku-4-5-20251001"
	row["service_tier"] = "default"
	in := pricingInput(src, row, "0.001")
	if in.Context.ServiceTier != "" || in.Context.BillingAt == "" || in.UsageContract != src.UsageContract {
		t.Fatalf("上下文错误: %+v", in)
	}
	row["prompt_tokens"] = 100
	row["completion_tokens"] = 10
	row["other"] = map[string]any{"usage_semantic": "anthropic"}
	now, _ := time.Parse(time.RFC3339, row["created_at"].(string))
	result := compare(src, []map[string]any{row}, nil, "500000", now.Add(-time.Hour), now.Add(time.Hour))
	if len(result.Findings) != 1 || result.Findings[0].PricingAnalysis == nil || result.Findings[0].PricingAnalysis.Normalization.Status != "normalized" {
		t.Fatalf("账单未接入参考分析: %+v", result)
	}
}
