package usagespool

import (
	"errors"
	"strconv"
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

// TestDefaultSpoolConcurrency 验证默认容量跨过旧的 64 笔上限，同时保留硬上限、完整记录预留与释放语义。
// 参数 t 为测试上下文，无返回值。使用临时磁盘队列，不连接数据库，openSpool 关闭目录并回收数据。
func TestDefaultSpoolConcurrency(t *testing.T) {
	s := openSpool(t, Config{})
	limit, size, _ := s.Limits()
	if limit != 4<<30 || size != 16<<20 {
		t.Fatalf("默认容量或单笔保障错误: %d/%d", limit, size)
	}
	for i := range 256 {
		if _, err := s.ReserveForAdmission(t.Context(), strconv.Itoa(i), limit); err != nil {
			t.Fatalf("默认队列第 %d 笔未获预留: %v", i+1, err)
		}
	}
	if _, err := s.ReserveForAdmission(t.Context(), "full", limit); !errors.Is(err, ErrFull) {
		t.Fatalf("第 257 笔应受磁盘预算限制: %v", err)
	}
	s.Release("0")
	if _, err := s.ReserveForAdmission(t.Context(), "replacement", limit); err != nil {
		t.Fatalf("归还的预留未能复用: %v", err)
	}
	s.Release("replacement")
	for i := 1; i < 256; i++ {
		s.Release(strconv.Itoa(i))
	}
	if state, err := s.Status(); err != nil || state.ReservedBytes != 0 || state.Reserved != 0 {
		t.Fatalf("预留未释放: %+v, %v", state, err)
	}
}
