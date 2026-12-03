package store

import (
	"context"
	"strings"
	"testing"

	"github.com/sunqirui1987/xhub/cmd/regression/testsupport"
)

// TestKVBoundedBatchRead 验证真实 SQL 在返回正文前限制单值/总字节，不泄漏其他类别、重复主键不重复计费，取消及损坏表均失败。
// 使用隔离 PostgreSQL schema，数据与连接由 Cleanup 删除；超限测试不把大量正文传入进程。
func TestKVBoundedBatchRead(t *testing.T) {
	st, err := Open(testsupport.Postgres(t, "kv_bounded"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Engine.Close() })
	for _, key := range []string{"a", "b"} {
		if err := st.PutKV("bounded", key, `{"value":"same"}`); err != nil {
			t.Fatal(err)
		}
	}
	if err := st.PutKV("bounded", "large", `{"value":"`+strings.Repeat("x", 4096)+`"}`); err != nil {
		t.Fatal(err)
	}
	query := &countedBatchQuerier{DB: st.DB}
	rows, err := readKVsBounded(t.Context(), query, "bounded", []string{"a", "a", "b", "absent"}, 16, 32)
	if err != nil || len(rows) != 2 || query.calls != 1 {
		t.Fatal("有界读取未保持一次SQL或精确范围", len(rows), query.calls, err)
	}
	for _, limits := range []struct {
		ids          []string
		value, total int
	}{{[]string{"a", "b"}, 16, 20}, {[]string{"large"}, 100, 10000}, {[]string{"a"}, 0, 1}, {[]string{"a"}, 1, 0}, {[]string{"a"}, (16 << 20) + 1, 1}, {[]string{"a"}, 1, (544 << 20) + 1}, {make([]string, 20001), 1, 1}} {
		if got, err := readKVsBounded(t.Context(), query, "bounded", limits.ids, limits.value, limits.total); err == nil || got != nil {
			t.Fatal("读取超过预算仍返回正文")
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if got, err := st.GetKVsBounded(ctx, "bounded", []string{"a"}, 16, 32); err == nil || got != nil {
		t.Fatal("取消没有整体失败")
	}
	if got, err := st.GetKVsBounded(t.Context(), "other", []string{"large"}, 16, 32); err != nil || len(got) != 0 {
		t.Fatal("读取跨类别外溢", err)
	}
	if got, err := st.GetKVsBounded(t.Context(), "bounded", nil, 16, 32); err != nil || len(got) != 0 {
		t.Fatal("空键集应为空结果", err)
	}
	st.DB.SetMaxOpenConns(1)
	if err := st.WithKVLock(t.Context(), "bounded", func(tx KVStore) error {
		if err := tx.PutKV("bounded", "pending", `{"ok":true}`); err != nil {
			return err
		}
		reader := tx.(KVBoundedBatchReader)
		got, err := reader.GetKVsBounded(t.Context(), "bounded", []string{"pending"}, 20, 20)
		if err != nil || len(got) != 1 {
			t.Fatal("事务读取看不到自身写入", err)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.DB.Exec(`ALTER TABLE kv RENAME TO unavailable_kv`); err != nil {
		t.Fatal(err)
	}
	if got, err := st.GetKVsBounded(t.Context(), "bounded", []string{"a"}, 16, 32); err == nil || got != nil {
		t.Fatal("数据库故障被当空结果")
	}
}
