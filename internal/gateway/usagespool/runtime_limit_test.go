package usagespool

import (
	"errors"
	"testing"
)

// TestRuntimeAdmissionLimit 验证扩容放行、缩容阻止新准入但旧预留仍可写账单、释放后恢复。
// 前置临时真实磁盘队列；文件由 t.TempDir 与 openSpool 清理，不依赖数据库或外部凭据。
func TestRuntimeAdmissionLimit(t *testing.T) {
	const size = 4096
	s := openSpool(t, Config{MaxBytes: size, MaxRecordBytes: size})
	if _, err := s.ReserveWithLimit("old", size); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ReserveWithLimit("new", size); !errors.Is(err, ErrFull) {
		t.Fatalf("容量耗尽应拒绝: %v", err)
	}
	if _, err := s.ReserveWithLimit("new", 2*size); err != nil {
		t.Fatalf("扩容应立即放行: %v", err)
	}
	if _, err := s.ReserveWithLimit("third", size); !errors.Is(err, ErrFull) {
		t.Fatalf("缩容应阻止新请求: %v", err)
	}
	if _, err := s.ReserveWithLimit("invalid", size-1); !errors.Is(err, ErrFull) {
		t.Fatalf("小于单笔预留的配置未拒绝: %v", err)
	}
	record := spoolRecord("old")
	if err := s.Put(record); err != nil {
		t.Fatalf("缩容不能破坏已预留账单: %v", err)
	}
	if err := s.Acknowledge(record); err != nil {
		t.Fatal(err)
	}
	s.Release("old")
	s.Release("new")
	if _, err := s.ReserveWithLimit("third", size); err != nil {
		t.Fatalf("释放后应恢复: %v", err)
	}
	initial, perRecord, entries := s.Limits()
	if initial != size || perRecord != size || entries != DefaultEntries {
		t.Fatalf("启动容量不应被在线覆盖污染: %d %d %d", initial, perRecord, entries)
	}
}

// TestRuntimeLimitAdmissionDuringSettlement 用真实临时队列的最后一个槽模拟结算持锁。
// 网关按 Limits、ReserveWithLimit 的顺序读取启动值并取票，应能在等待目录锁时开始验盘，
// 回锁仍须拒绝超额请求。defer 释放目录锁并等待请求退出，openSpool 和 t 回收队列与文件。
func TestRuntimeLimitAdmissionDuringSettlement(t *testing.T) {
	const size = 4096
	s := openSpool(t, Config{MaxBytes: size, MaxRecordBytes: size})
	if _, err := s.ReserveWithLimit("in-flight", size); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	done := make(chan error)
	go func() {
		limit, _, _ := s.Limits()
		_, err := s.ReserveWithLimit("next", limit)
		done <- err
	}()
	defer func() {
		s.mu.Unlock()
		if err := <-done; !errors.Is(err, ErrFull) {
			t.Errorf("回锁后应按已占用的容量拒绝下一笔请求，得到 %v", err)
		}
	}()
	// 取票后才能和持锁中的结算重叠进行探针写盘，不依赖本机磁盘具体耗时。
	awaitAdmissionTickets(t, s, 2)
}
