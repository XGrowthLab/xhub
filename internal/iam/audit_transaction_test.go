package iam

import (
	"context"
	"testing"
)

// TestAppendAuditTransaction 验证既有事务提交/回滚、冻结身份和非法详情失败，不借用第二个连接。
// 前置 testDB 私有 PostgreSQL；限制连接为一条，测试结束自动回收 schema，不触及真实用户。
func TestAppendAuditTransaction(t *testing.T) {
	db := testDB(t)
	ctx := context.Background()
	u, err := db.CreateUser(ctx, Actor{Kind: "system"}, UserInput{Name: "Reconciliation reviewer", Email: "resolution@example.test", Password: "example-password", Role: RoleAdmin})
	if err != nil {
		t.Fatal(err)
	}
	pool := db.Engine.DB().DB
	pool.SetMaxOpenConns(1)
	detail := map[string]any{"object_name": "Historical bill"}
	for _, commit := range []bool{false, true} {
		tx, err := pool.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		if err = AppendAuditTransaction(ctx, tx, Actor{ID: u.ID, Kind: "session"}, Audit{Action: "reconciliation.resolution.accept_difference", ObjectType: "reconciliation_finding", ObjectID: "finding-a", Detail: detail}); err != nil {
			tx.Rollback()
			t.Fatal(err)
		}
		if commit {
			err = tx.Commit()
		} else {
			err = tx.Rollback()
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	rows, total, err := db.QueryAudit(ctx, AuditFilter{ObjectID: "finding-a"}, 10, 0)
	if err != nil || total != 1 || len(rows) != 1 || rows[0].ActorName != u.Name || rows[0].ActorEmail != u.Email {
		t.Fatalf("审计应与事务一致并冻结身份: rows=%+v total=%d err=%v", rows, total, err)
	}
	if _, exists := detail["actor_name"]; exists {
		t.Fatal("不能修改调用方详情")
	}
	tx, err := pool.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if err = AppendAuditTransaction(ctx, tx, Actor{}, Audit{Action: "bad", ObjectType: "test", Detail: map[string]any{"bad": make(chan int)}}); err == nil {
		t.Fatal("不可序列化审计必须失败")
	}
	if err = AppendAuditTransaction(ctx, nil, Actor{}, Audit{}); err == nil {
		t.Fatal("无事务必须失败")
	}
}
