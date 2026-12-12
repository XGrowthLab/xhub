package regression

import (
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/storageaudit"
)

// TestCaptureRetentionAccounting 由 t 创建真实网关、受控上游及 PostgreSQL，先个人记录再开启全局 45 天。
// 验证只读盘点和实际批清理前后的到期、计数、账单及跨用户权限，夹具负责回收账号、数据和连接。
func TestCaptureRetentionAccounting(t *testing.T) {
	t.Setenv("XHUB_LOG_BODY_GLOBAL_RETENTION_DAYS", "45")
	h := openHarness(t, false)
	admin := h.adminSession()
	user := h.provision(t, admin, "retention-reader")
	other := h.provision(t, admin, "retention-other")
	addPricedModel(t, h, admin, "retention-model", tokenRates(0.000002, 0.00001), "chat")
	h.ok(http.MethodPut, "/account/log-capture", user.session, map[string]any{"enabled": true})
	request := chatRequest("retention-model", "Synthetic metadata retention example.")
	first := h.ok(http.MethodPost, "/v1/chat/completions", user.key, request).header("x-litellm-call-id")
	h.flushSpend()
	fee := logDetail(t, h, user.session, first)["spend"]
	if amount, ok := fee.(float64); !ok || amount <= 0 {
		t.Fatalf("未取得正数费用：%v", fee)
	}
	h.ok(http.MethodPost, "/config/update", admin, map[string]any{"general_settings": map[string]any{"store_prompts_in_spend_logs": true}})
	second := h.ok(http.MethodPost, "/v1/chat/completions", user.key, request).header("x-litellm-call-id")
	h.flushSpend()
	if got := h.do(http.MethodGet, "/spend/logs/ui/"+second, other.session, nil); got.status != 403 && got.status != 404 {
		t.Fatalf("跨用户读取全局正文未被拒绝：%d", got.status)
	}
	// 在测试 schema 平移两份时间戳，模拟已经到期和存满 31 天但仍在管理员期限内的两条正文。
	if _, err := h.store.DB.ExecContext(t.Context(), `UPDATE request_log_captures SET
		created_at=created_at-interval '744 hours',expires_at=expires_at-interval '744 hours'
		WHERE request_id IN ($1,$2)`, first, second); err != nil {
		t.Fatal(err)
	}
	before, err := storageaudit.CaptureRetention(t.Context(), h.store.DB)
	if err != nil || before.Personal.Expired != 1 || before.Personal.TermOver30Days != 0 || before.Personal.ExpiredBytes <= 0 || before.Personal.InvalidTimes != 0 ||
		before.Global.Expired != 0 || before.Global.StoredOver30Days != 1 || before.Global.TermOver30Days != 1 || before.AllSourcesCounter == nil ||
		*before.AllSourcesCounter != before.Personal.Bytes+before.Global.Bytes {
		t.Fatalf("个人与全局采集的期限和计数不符：%+v，错误 %v", before, err)
	}
	if n, err := h.db.PurgeExpiredLogCaptures(t.Context(), time.Now(), 500); err != nil || n != 1 {
		t.Fatalf("实际清理条数应与报告一致：%d，错误 %v", n, err)
	}
	after, err := storageaudit.CaptureRetention(t.Context(), h.store.DB)
	if err != nil || after.Personal != (storageaudit.RetentionGroup{}) || after.Global != before.Global || after.AllSourcesCounter == nil || *after.AllSourcesCounter != before.Global.Bytes {
		t.Fatalf("清理后有残留或误删全局采集：%+v，错误 %v", after, err)
	}
	if got := logDetail(t, h, user.session, first); got["spend"] != fee || strings.Contains(string(mustJSON(got["messages"])), "Synthetic metadata") {
		t.Fatalf("过期清理后费用变化或仍有正文：%v", got["spend"])
	}
	if got := logDetail(t, h, user.session, second); got["body_capture_status"] != "saved" || !strings.Contains(string(mustJSON(got["messages"])), "Synthetic metadata") {
		t.Fatal("未过期全局记录应对本人可读")
	}
}
