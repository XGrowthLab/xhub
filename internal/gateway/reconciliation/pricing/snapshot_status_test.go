package pricing

import (
	"encoding/json"
	"testing"
)

// TestSnapshotUnpricedPrecedesReference 验证未计价是独立账本事实，未知官价不能盖住真实零元未计价原因。
// 覆盖已知/未知模型、无价卡但已定价和损坏快照；保留实记金额、不补参考价，纯内存无需清理。
func TestSnapshotUnpricedPrecedesReference(t *testing.T) {
	for _, tc := range []struct{ name, model, raw, reason string }{
		{"known unpriced", "gpt-6.2-sol", `{"pricing_status":"unpriced","applied":null}`, "price_snapshot_unpriced"},
		{"unknown unpriced", "unknown-model", `{"pricing_status":"unpriced","applied":null}`, "price_snapshot_unpriced"},
		{"unknown priced", "unknown-model", `{"pricing_status":"complete","applied":[]}`, "official_model_identity_unknown"},
		{"broken snapshot", "unknown-model", `{`, "price_snapshot_missing"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a := Analysis{}
			AttachSnapshot(&a, tc.model, json.RawMessage(tc.raw), "0", Context{})
			if a.Snapshot.Status != "unknown" || a.Snapshot.Reasons[0] != tc.reason || a.Snapshot.XHubAmountUSD != "0" || a.Snapshot.RecomputedUSD != "" || a.Snapshot.Estimate.ReferenceUSD != "" {
				t.Fatalf("未计价证据被官价覆盖或补造：%+v", a.Snapshot)
			}
		})
	}
}
