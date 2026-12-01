package gateway

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/sunqirui1987/xhub/cmd/regression/testsupport"
	"github.com/sunqirui1987/xhub/internal/config"
	dpcontract "github.com/sunqirui1987/xhub/internal/dataplane/contract"
	dpdiagnostics "github.com/sunqirui1987/xhub/internal/dataplane/diagnostics"
	"github.com/sunqirui1987/xhub/internal/iam"
)

// TestTrackedUpstreamAttempts 验证真实持久化出站标记与多供应商诊断互不覆盖，取消前零出站且内存及时清理。
// 独立数据库 schema 自动删除；所有部署为内存夹具，不发送外网请求或保存密钥。
func TestTrackedUpstreamAttempts(t *testing.T) {
	db, err := iam.Open(context.Background(), testsupport.Postgres(t, "attempt-unit"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	s := &Server{IAM: db}
	dep := config.ModelEntry{ModelName: "public", LiteLLMParams: map[string]any{"model": "model-a", "litellm_credential_name": "supplier-a", "api_key": "private"}}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := s.BeginUpstreamAttempt(ctx, "canceled", dep, "anthropic", "/v1/messages"); err == nil {
		t.Fatal("已取消请求仍进入出站")
	}
	first, err := s.BeginUpstreamAttempt(context.Background(), "call", dep, "anthropic", "/v1/messages")
	if err != nil {
		t.Fatal(err)
	}
	diagnostic := &dpdiagnostics.UpstreamDiagnostics{StatusCode: 500, Headers: http.Header{"X-Oneapi-Request-Id": []string{"first"}}}
	s.AnnotateCall("call", dpcontract.CallNote{Upstream: diagnostic})
	dep.LiteLLMParams["model"] = "model-b"
	dep.LiteLLMParams["litellm_credential_name"] = "supplier-b"
	second, err := s.BeginUpstreamAttempt(context.Background(), "call", dep, "openai-responses", "/v1/responses")
	if err != nil {
		t.Fatal(err)
	}
	s.AnnotateCall("call", dpcontract.CallNote{Upstream: &dpdiagnostics.UpstreamDiagnostics{StatusCode: 200, Headers: http.Header{"X-Client-Request-Id": []string{"second"}}, UsageReported: true, Usage: map[string]any{"input_tokens": 8, "output_tokens": 2, "token_secret": "never-save"}}})
	got := s.takeUpstreamAttempts("call", map[string]any{"input_tokens": 8, "output_tokens": 2}, `{"priced":true}`)
	if first == second || len(got) != 2 || got[0].Supplier != "supplier-a" || got[1].Supplier != "supplier-b" || got[0].StatusCode != 500 || got[1].StatusCode != 200 || got[0].NewAPIRequestID != "first" || got[1].ClientRequestID != "second" || got[1].Ordinal != 2 || !got[1].Finalized {
		t.Fatalf("逐尝试记录覆盖或身份错误: %+v", got)
	}
	if strings.Contains(string(got[0].PriceSource), "private") || got[1].Usage["token_secret"] != nil {
		t.Fatal("尝试证据含敏感数据")
	}
	if len(s.takeUpstreamAttempts("call", nil, "")) != 0 {
		t.Fatal("取走后尝试内存未清理")
	}
	if got[0].StartedAt.IsZero() || !got[1].StartedAt.After(got[0].StartedAt) {
		t.Fatal("尝试开始时间未实际记录")
	}
}
