package store

import (
	"context"
	"database/sql"
	"errors"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/cmd/regression/testsupport"
	"github.com/sunqirui1987/xhub/internal/iam"
)

// TestKVAtomicAudit 验证受限审计与配置修改共用单连接事务，失败回滚文档、成功与导出各留下审计。
// 使用 IAM 初始化的私有 schema；所有连接和数据由夹具清理，失败详情不涉及真实凭据。
func TestKVAtomicAudit(t *testing.T) {
	dsn := testsupport.Postgres(t, "kv_atomic_audit")
	db, err := iam.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	st, err := Open(dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Engine.Close()
	st.DB.SetMaxOpenConns(1)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	event := iam.Audit{Action: "reconciliation.source.update", ObjectType: "reconciliation_source", ObjectID: "source"}
	for _, invalid := range []bool{true, false} {
		err = st.WithKVLock(ctx, "audit-test", func(tx KVStore) error {
			if err := tx.PutKV("fixture", "source", `{"name":"saved"}`); err != nil {
				return err
			}
			input := event
			if invalid {
				input.Detail = map[string]any{"bad": make(chan int)}
			}
			return tx.AppendAudit(ctx, iam.Actor{Kind: "system"}, input)
		})
		if invalid {
			if err == nil {
				t.Fatal("坏审计必须失败")
			}
			if _, readErr := st.GetKV("fixture", "source"); !errors.Is(readErr, sql.ErrNoRows) {
				t.Fatal("审计失败留下半次配置")
			}
		} else if err != nil {
			t.Fatal(err)
		}
	}
	if err = st.AppendAudit(ctx, iam.Actor{Kind: "system"}, event); err != nil {
		t.Fatal("独立读取审计失败", err)
	}
	_, total, err := db.QueryAudit(ctx, iam.AuditFilter{ObjectID: "source"}, 10, 0)
	if err != nil || total != 2 {
		t.Fatalf("仅成功操作应有两条审计: %d %v", total, err)
	}
}

// TestKVLockSingleConnection 验证单连接池内锁、嵌套锁与全部KV操作共享事务，不死锁且提交后可见。
// 前置真实PostgreSQL独立schema；关闭连接并由testsupport删除所有测试数据。
func TestKVLockSingleConnection(t *testing.T) {
	st, e := Open(testsupport.Postgres(t, "kv_lock_one"))
	if e != nil {
		t.Fatal(e)
	}
	defer st.Engine.Close()
	st.DB.SetMaxOpenConns(1)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	e = st.WithKVLock(ctx, "outer", func(tx KVStore) error {
		if e := tx.PutKV("fixture", "one", `{"name":"first"}`); e != nil {
			return e
		}
		row, e := tx.GetKV("fixture", "one")
		if e != nil {
			return e
		}
		if row["name"] != "first" || row["id"] != "one" {
			t.Error("事务读不到自己的写入")
		}
		return tx.WithKVLock(ctx, "inner", func(nested KVStore) error {
			created, e := nested.CreateKVIfAbsent(ctx, "fixture", "one", `{"name":"wrong"}`)
			if e != nil {
				return e
			}
			if created {
				t.Error("幂等新增覆盖了原值")
			}
			if e = nested.PutKV("fixture", "two", `{"name":"second"}`); e != nil {
				return e
			}
			rows, e := nested.ListKV("fixture")
			if e != nil {
				return e
			}
			if len(rows) != 2 {
				t.Error("事务列表不完整")
			}
			if e = nested.DeleteKV("fixture", "two"); e != nil {
				return e
			}
			if e = nested.DeleteKV("fixture", "missing"); !errors.Is(e, sql.ErrNoRows) {
				t.Error("删除缺失文档应返回ErrNoRows")
			}
			return nil
		})
	})
	if e != nil {
		t.Fatalf("单连接短事务失败:%v", e)
	}
	row, e := st.GetKV("fixture", "one")
	if e != nil || row["name"] != "first" {
		t.Fatal("提交记录未持久化")
	}
}

// TestKVLockRollbackAndCancellation 验证回调失败和上下文取消都会回滚文档，异常不会遗留半次配置。
// 使用独立真实schema，无外部网络；测试结束关闭存储并自动清理。
func TestKVLockRollbackAndCancellation(t *testing.T) {
	st, e := Open(testsupport.Postgres(t, "kv_lock_rollback"))
	if e != nil {
		t.Fatal(e)
	}
	defer st.Engine.Close()
	st.DB.SetMaxOpenConns(1)
	sentinel := errors.New("expected-callback-failure")
	e = st.WithKVLock(t.Context(), "lock", func(tx KVStore) error {
		if e := tx.PutKV("fixture", "rollback", `{}`); e != nil {
			return e
		}
		return sentinel
	})
	if !errors.Is(e, sentinel) {
		t.Fatal("回调错误丢失")
	}
	if _, e = st.GetKV("fixture", "rollback"); !errors.Is(e, sql.ErrNoRows) {
		t.Fatal("失败回调仍提交了修改")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	called := false
	if e = st.WithKVLock(ctx, "lock", func(KVStore) error { called = true; return nil }); e == nil || called {
		t.Fatal("已取消事务不应执行回调")
	}
}

// TestKVLockCrossConnectionIsolation 验证不同连接共享advisory锁且未提交文档不可见，等待者取消不会占用锁。
// 两个Store使用同一私有schema；结束释放阻塞通道，关闭连接并删除测试数据。
func TestKVLockCrossConnectionIsolation(t *testing.T) {
	dsn := testsupport.Postgres(t, "kv_lock_shared")
	one, e := Open(dsn)
	if e != nil {
		t.Fatal(e)
	}
	defer one.Engine.Close()
	two, e := Open(dsn)
	if e != nil {
		t.Fatal(e)
	}
	defer two.Engine.Close()
	one.DB.SetMaxOpenConns(1)
	two.DB.SetMaxOpenConns(1)
	started, release, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	released := false
	defer func() {
		if !released {
			close(release)
		}
	}()
	go func() {
		done <- one.WithKVLock(t.Context(), "same", func(tx KVStore) error {
			if e := tx.PutKV("fixture", "pending", `{"state":"committed"}`); e != nil {
				return e
			}
			close(started)
			<-release
			return nil
		})
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("第一事务未开始")
	}
	if _, e = two.GetKV("fixture", "pending"); !errors.Is(e, sql.ErrNoRows) {
		t.Fatal("另一个连接看到了未提交数据")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 80*time.Millisecond)
	defer cancel()
	entered := false
	e = two.WithKVLock(ctx, "same", func(KVStore) error { entered = true; return nil })
	if e == nil || entered {
		t.Fatal("同名锁没有互斥")
	}
	close(release)
	released = true
	if e = <-done; e != nil {
		t.Fatal(e)
	}
	e = two.WithKVLock(t.Context(), "same", func(tx KVStore) error {
		row, e := tx.GetKV("fixture", "pending")
		if e == nil && row["state"] != "committed" {
			t.Error("锁释放后未读取提交值")
		}
		return e
	})
	if e != nil {
		t.Fatal(e)
	}
}
