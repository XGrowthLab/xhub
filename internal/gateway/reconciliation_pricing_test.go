package gateway

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// TestReconciliationPricingHandler 验证独立价格处理器鉴权、只读价卡、固定契约与严格有界JSON；参数t使用隔离PG真实会话。
// 直接调用服务边界覆盖解析失败与未知语义降级；登录服务及数据库由harness自动清理，无供应商访问或账单写入。
func TestReconciliationPricingHandler(t *testing.T) {
	cfg, st, db := testGatewayStores(t)
	s := New(cfg, st, db)
	server := httptest.NewServer(s.Handler())
	t.Cleanup(server.Close)
	admin := loginAdmin(t, server.URL, db)
	for _, path := range []string{"/reconciliation/pricing/profiles", "/reconciliation/pricing/capabilities", "/reconciliation/pricing/coverage"} {
		anonymous := httptest.NewRecorder()
		s.reconciliationPricingHTTP(anonymous, httptest.NewRequest("GET", path, nil))
		if anonymous.Code != http.StatusUnauthorized {
			t.Fatalf("匿名可读取规则: %s %d", path, anonymous.Code)
		}
		r := httptest.NewRequest("GET", path, nil)
		r.Header.Set("Authorization", "Bearer "+admin)
		w := httptest.NewRecorder()
		s.reconciliationPricingHTTP(w, r)
		if w.Code != 200 || !strings.Contains(w.Body.String(), "version") {
			t.Fatalf("价卡/能力返回契约错误: %s", w.Body.String())
		}
	}
	for _, tc := range []struct {
		name, body, contains string
		status               int
	}{
		{"valid", `{"platform":"newapi","usage_contract":"newapi_04dfcbb7","model":"claude-haiku-4-5-20251001","record":{"prompt_tokens":100,"completion_tokens":10,"other":{"usage_semantic":"anthropic"},"secret":"do-not-return"}}`, "0.00015", 200},
		{"unknown", `{"platform":"newapi","usage_contract":"unknown","model":"claude-haiku-4-5-20251001","record":{}}`, "usage_semantics_unknown", 200},
		{"wrong-contract", `{"platform":"newapi","usage_contract":"sub2api_f53641e5","model":"m","record":{}}`, "reconciliation_invalid", 400},
		{"wrong-platform", `{"platform":"invented","model":"m","record":{}}`, "reconciliation_invalid", 400},
		{"missing-record", `{"platform":"newapi","model":"m"}`, "reconciliation_invalid", 400},
		{"unknown-field", `{"platform":"newapi","model":"m","record":{},"extra":1}`, "reconciliation_invalid", 400},
		{"trailing", `{"platform":"newapi","model":"m","record":{}} {}`, "reconciliation_invalid", 400},
		{"oversize", `{"platform":"newapi","model":"m","record":{"value":"` + strings.Repeat("a", 512<<10) + `"}}`, "reconciliation_invalid", 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest("POST", "/reconciliation/pricing/analyze", strings.NewReader(tc.body))
			r.Header.Set("Authorization", "Bearer "+admin)
			w := httptest.NewRecorder()
			s.reconciliationPricingHTTP(w, r)
			if w.Code != tc.status || !strings.Contains(w.Body.String(), tc.contains) || strings.Contains(w.Body.String(), "do-not-return") {
				t.Fatalf("计价处理器契约错误: status=%d body=%s", w.Code, w.Body.String())
			}
		})
	}
}
