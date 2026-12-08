package runtime

import (
	"encoding/json"
	"math"
	"net"
	"os/exec"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/cmd/regression/testsupport"
	"github.com/sunqirui1987/xhub/internal/iam"
	"github.com/sunqirui1987/xhub/internal/live"
)

// cycleQueueRedis 为账单恢复测试启动独享Redis进程，返回客户端；无共享状态，cleanup关闭连接并回收进程。
func cycleQueueRedis(t *testing.T) *live.Client {
	t.Helper()
	binary, err := exec.LookPath("redis-server")
	if err != nil {
		t.Fatal("账单队列验收需要本地redis-server")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	address := ln.Addr().String()
	_ = ln.Close()
	_, port, _ := net.SplitHostPort(address)
	process := exec.Command(binary, "--bind", "127.0.0.1", "--port", port, "--save", "", "--appendonly", "no")
	if err = process.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = process.Process.Kill(); _ = process.Wait() })
	var client *live.Client
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); {
		client, err = live.Open("redis://" + address + "/0")
		if err == nil {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err != nil {
		t.Fatalf("私有Redis未启动: %v", err)
	}
	t.Cleanup(func() { _ = client.Close() })
	return client
}

// TestBudgetCycleQueueInvalidStart 保留缺失、非法或零起点的旧账单，合法前后账单仍真实入库且按原周期扣费。
// 覆盖普通和已确认快照；私有PG与Redis核对原文、热费用、旧期账单和当前消费，重复Flush不误扣或丢失。
func TestBudgetCycleQueueInvalidStart(t *testing.T) {

	for _, tc := range []struct {
		name, start, snapshot string
		confirmed             bool
	}{
		{"missing", "", "", false}, {"invalid", "invalid", "", false}, {"zero", "0001-01-01T00:00:00Z", "", false},
		{"confirmed_missing", "", "", true}, {"confirmed_invalid", "invalid", "", true}, {"confirmed_zero", "0001-01-01T00:00:00Z", "", true},
		{"snapshot_zero", "", "zero", true}, {"snapshot_mismatch", "", "mismatch", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			redis := cycleQueueRedis(t)
			db, err := iam.Open(t.Context(), testsupport.Postgres(t, "cycle_queue"))
			if err != nil {
				t.Fatal(err)
			}
			defer db.Close()
			user, err := db.CreateUser(t.Context(), iam.Actor{}, iam.UserInput{Email: "cycle-queue@example.invalid", Password: "isolated-password"})
			if err != nil {
				t.Fatal(err)
			}
			boundary := time.Now().UTC().Truncate(time.Microsecond)
			if _, err = db.Engine.Exec("UPDATE users SET budget_period_start=? WHERE id=?", boundary, user.ID); err != nil {
				t.Fatal(err)
			}
			old := live.SpendLog{RequestID: "good-old", UserID: user.ID, OwnerType: iam.OwnerPersonal, Model: "cycle-test", CallType: "chat", Status: "success", HTTPStatus: 200, Start: boundary.Add(-time.Hour).Format(time.RFC3339Nano), Spend: .1, SpendValid: true}
			bad := old
			bad.RequestID = "invalid-start"
			bad.Start = tc.start
			bad.Spend = .25
			current := old
			current.RequestID = "good-current"
			current.Start = boundary.Format(time.RFC3339Nano)
			if tc.confirmed {
				snapshot := iam.UsageRecord{RequestID: bad.RequestID, UserID: user.ID, OwnerType: iam.OwnerPersonal, Model: bad.Model, CallType: "chat", Status: "success", HTTPStatus: 200, TS: boundary, Cost: .25}
				if err = db.PrepareDelivery(t.Context(), snapshot, time.Now().Add(time.Hour)); err != nil {
					t.Fatal(err)
				}
				if tc.snapshot != "" {
					bad.Start = boundary.Format(time.RFC3339Nano)
					if tc.snapshot == "zero" {
						snapshot.TS = time.Time{}
					} else {
						snapshot.TS = boundary.Add(-time.Hour)
					}
				}
				raw, _ := json.Marshal(snapshot)
				bad.DeliverySnapshot = string(raw)
			}
			for _, row := range []live.SpendLog{old, bad, current} {
				if err = redis.EnqueueSpend(row); err != nil {
					t.Fatal(err)
				}
			}
			_, before := redis.PeekLogs(5)
			original := before[1]
			for range 5 {
				Flush(&deliveryRuntime{db: db, redis: redis})
			}
			rows, raw := redis.PeekLogs(5)
			if len(rows) != 1 || raw[0] != original || rows[0].RequestID != bad.RequestID || math.Abs(redis.HotSpend("user/"+user.ID)-.25) > 1e-9 {
				t.Fatalf("损坏起点证据/热费用被修改: rows=%+v hot=%g", rows, redis.HotSpend("user/"+user.ID))
			}
			got, err := db.GetUser(t.Context(), user.ID)
			if err != nil || math.Abs(got.Spend-.1) > 1e-9 {
				t.Fatalf("旧账或非法起点费用污染当前周期: spend=%g err=%v", got.Spend, err)
			}
			for _, id := range []string{old.RequestID, current.RequestID} {
				event, err := db.GetUsageEvent(t.Context(), iam.UsageQuery{}, id)
				if err != nil || event.Cost != .1 {
					t.Fatalf("合法前后账单未结算: id=%s event=%+v err=%v", id, event, err)
				}
			}
			count, err := db.Engine.Table("usage_events").Where("request_id=?", bad.RequestID).Count()
			if err != nil || count != 0 {
				t.Fatalf("损坏起点误入账: count=%d err=%v", count, err)
			}
		})
	}
}
