package regression

import (
	"net/http"
	"strings"
	"testing"
)

// TestQuotaReadOutage 在 t 的独立数据库临时改名组织的速率字段，模拟持有有效凭据时组织归属复核中断。
// 真实入口须返回 503 且不调用上游，不泄露 SQL；恢复字段后同一密钥应可计费调用。夹具回收私有库。
func TestQuotaReadOutage(t *testing.T) {
	h := openHarness(t, false)
	admin := h.adminSession()
	member := h.provision(t, admin, "admission-outage")
	const model = "admission-outage-model"
	addPricedModel(t, h, admin, model, tokenRates(0.000002, 0.00001), "chat")
	h.resetUpstream()
	body := chatRequest(model, "Test authorization recovery.")
	if _, err := h.db.Engine.Exec(`ALTER TABLE organizations RENAME COLUMN rpm_limit TO hidden_rpm`); err != nil {
		t.Fatal(err)
	}
	resp := h.do(http.MethodPost, "/v1/chat/completions", member.key, body)
	if _, err := h.db.Engine.Exec(`ALTER TABLE organizations RENAME COLUMN hidden_rpm TO rpm_limit`); err != nil {
		t.Fatal(err)
	}
	if resp.status != 503 || !strings.Contains(string(resp.body), "authz_unavailable") || strings.Contains(string(resp.body), "rpm_limit") || len(h.upstreamCalls()) != 0 {
		t.Fatalf("未核实额度应脱敏拒绝且不发往上游，得到 %s，调用次数 %d", resp.describe(), len(h.upstreamCalls()))
	}
	ok := h.ok(http.MethodPost, "/v1/chat/completions", member.key, body)
	h.flushSpend()
	record := logDetail(t, h, member.session, ok.header("x-litellm-call-id"))
	if spend, _ := record["spend"].(float64); len(h.upstreamCalls()) != 1 || spend <= 0 {
		t.Fatalf("恢复后应当只有一笔上游请求并正常计费，得到 %d 次、%v", len(h.upstreamCalls()), spend)
	}
}
