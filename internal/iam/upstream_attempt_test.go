package iam

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/usageattempt"
)

// TestUpstreamAttemptTransaction 验证真实数据库中未知标记、事务回滚、幂等重放及终态不可覆盖。
// 使用独立 schema 自动清理；失败约束在测试内移除，不触及生产账单或网络。
func TestUpstreamAttemptTransaction(t *testing.T) {
	db := testDB(t)
	ctx := context.Background()
	a := usageattempt.Record{ID: "attempt-1", RequestID: "call-1", Ordinal: 1, Supplier: "supplier-a", StartedAt: time.Now().UTC(), State: "dispatch_started"}
	if err := db.SaveUpstreamAttempt(ctx, a); err != nil {
		t.Fatal(err)
	}
	if err := db.SaveUpstreamAttempt(ctx, a); err != nil {
		t.Fatalf("重复未知标记不幂等: %v", err)
	}
	invalid := a
	invalid.ID = ""
	if err := db.SaveUpstreamAttempt(ctx, invalid); err == nil {
		t.Fatal("接受了缺失尝试身份")
	}
	invalid = a
	invalid.State = "invented_state"
	if err := db.SaveUpstreamAttempt(ctx, invalid); err == nil {
		t.Fatal("接受了未定义尝试状态")
	}
	r := usageRecord(a.RequestID, "", 0)
	a.Finalized = true
	a.StatusCode = 200
	a.State = "response_observed"
	r.UpstreamAttempts = []usageattempt.Record{a}
	if _, err := db.Engine.Exec(`ALTER TABLE request_logs ADD CONSTRAINT attempt_rollback CHECK (request_id<>'call-1')`); err != nil {
		t.Fatal(err)
	}
	if err := db.RecordUsage(ctx, []UsageRecord{r}); err == nil {
		t.Fatal("账单失败未回滚")
	}
	rows, err := db.Engine.QueryString(`SELECT finalized FROM upstream_attempts WHERE id='attempt-1'`)
	if err != nil || len(rows) != 1 || rows[0]["finalized"] != "false" || countEvents(t, db, "call-1") != 0 {
		t.Fatal("终态与账单没有同事务回滚", rows, err)
	}
	if _, err := db.Engine.Exec(`ALTER TABLE request_logs DROP CONSTRAINT attempt_rollback`); err != nil {
		t.Fatal(err)
	}
	if err := db.RecordUsageExact(ctx, []UsageRecord{r}); err != nil {
		t.Fatal(err)
	}
	if err := db.RecordUsageExact(ctx, []UsageRecord{r}); err != nil {
		t.Fatalf("重复结算不幂等: %v", err)
	}
	if countEvents(t, db, "call-1") != 1 {
		t.Fatal("重放重复记账")
	}
	a.Finalized = false
	if err := db.SaveUpstreamAttempt(ctx, a); !errors.Is(err, ErrConflict) {
		t.Fatalf("终态仍可覆盖: %v", err)
	}
	missing := usageRecord("call-missing", "", 0)
	a.RequestID = "call-missing"
	a.ID = "missing"
	a.Finalized = true
	missing.UpstreamAttempts = []usageattempt.Record{a}
	if err := db.RecordUsage(ctx, []UsageRecord{missing}); !errors.Is(err, ErrConflict) || countEvents(t, db, "call-missing") != 0 {
		t.Fatalf("不能补造没有出站标记的尝试: %v", err)
	}
}

// TestUpstreamAttemptJSONBReplay 验证价格经真实 PostgreSQL JSONB 重排/数值规范化后仍按同一快照幂等结算。
// 两次精确写入只产生一笔账单，真实价格变化仍拒绝；testDB 独立 schema 自动清理，无外部供应商调用。
func TestUpstreamAttemptJSONBReplay(t *testing.T) {
	db := testDB(t)
	ctx := context.Background()
	a := usageattempt.Record{ID: "jsonb-attempt", RequestID: "jsonb-call", Ordinal: 1, StartedAt: time.Now().UTC(), State: "dispatch_started", PriceSource: json.RawMessage(`{"z":1e-6,"model":"example","rates":[{"z":2.0,"a":0.123456789012345678901234}]}`)}
	if err := db.SaveUpstreamAttempt(ctx, a); err != nil {
		t.Fatal(err)
	}
	a.Finalized = true
	a.State = "response_observed"
	a.StatusCode = 200
	a.PriceSnapshot = json.RawMessage(`{"output":1e-5,"input":0.0000010}`)
	r := usageRecord(a.RequestID, "", 0)
	r.UpstreamAttempts = []usageattempt.Record{a}
	raw, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := db.Engine.SQL(`SELECT ?::jsonb::text AS payload`, string(raw)).QueryString()
	if err != nil || len(rows) != 1 {
		t.Fatalf("JSONB往返失败: %v", err)
	}
	var restored UsageRecord
	if err = json.Unmarshal([]byte(rows[0]["payload"]), &restored); err != nil {
		t.Fatal(err)
	}
	originalFP, err := usageFingerprint(r)
	if err != nil {
		t.Fatal(err)
	}
	restoredFP, err := usageFingerprint(restored)
	if err != nil || originalFP != restoredFP {
		t.Fatal("JSONB键序变化不应改变冻结账单指纹", err)
	}
	if err = db.RecordUsageExact(ctx, []UsageRecord{r}); err != nil {
		t.Fatal(err)
	}
	if err = db.RecordUsageExact(ctx, []UsageRecord{restored}); err != nil {
		t.Fatalf("JSONB回读重放误判冲突: %v", err)
	}
	if countEvents(t, db, r.RequestID) != 1 {
		t.Fatal("JSONB回读重复收费")
	}
	restored.UpstreamAttempts[0].PriceSnapshot = json.RawMessage(`{"output":2e-5,"input":0.000001}`)
	if err = db.RecordUsageExact(ctx, []UsageRecord{restored}); !errors.Is(err, ErrConflict) {
		t.Fatalf("真实价格变化仍须拒绝: %v", err)
	}
}
