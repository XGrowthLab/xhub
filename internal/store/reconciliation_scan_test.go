package store

import (
	"github.com/sunqirui1987/xhub/cmd/regression/testsupport"
	"github.com/sunqirui1987/xhub/internal/iam"
	"testing"
)

// TestReconciliationScanAcrossInstances 验证调度/任务扫描能看见另一实例的修改、新增和删除，不能复用进程缓存。
// 两个真实Store共享独立PG schema，先暖读再由另一连接修改；连接与schema由t.Cleanup释放。
func TestReconciliationScanAcrossInstances(t *testing.T) {
	dsn := testsupport.Postgres(t, "reconciliation_scan")
	identity, err := iam.Open(t.Context(), dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = identity.Close() })
	reader, err := Open(dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = reader.Engine.Close() })
	writer, err := Open(dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = writer.Engine.Close() })
	for _, kind := range []string{"reconciliation_schedule", "reconciliation_job"} {
		t.Run(kind, func(t *testing.T) {
			if err := reader.PutKV(kind, "one", `{"id":"one","state":"old"}`); err != nil {
				t.Fatal(err)
			}
			if rows, err := reader.ListKV(kind); err != nil || len(rows) != 1 {
				t.Fatal(rows, err)
			}
			if err := writer.PutKV(kind, "one", `{"id":"one","state":"new"}`); err != nil {
				t.Fatal(err)
			}
			if rows, err := reader.ListKV(kind); err != nil || len(rows) != 1 || rows[0]["state"] != "new" {
				t.Fatal("扫描没有看到其他实例更新", rows, err)
			}
			if err := writer.PutKV(kind, "two", `{"id":"two","state":"new"}`); err != nil {
				t.Fatal(err)
			}
			if rows, err := reader.ListKV(kind); err != nil || len(rows) != 2 {
				t.Fatal("扫描遗漏其他实例新增", rows, err)
			}
			if err := writer.DeleteKV(kind, "one"); err != nil {
				t.Fatal(err)
			}
			if rows, err := reader.ListKV(kind); err != nil || len(rows) != 1 || rows[0]["id"] != "two" {
				t.Fatal("扫描继续返回已删除记录", rows, err)
			}
		})
	}
	if err := reader.Engine.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := reader.ListKV("reconciliation_schedule"); err == nil {
		t.Fatal("关闭存储后不应返回缓存成功")
	}
	var absent *Store
	if rows, err := absent.ListKV("reconciliation_schedule"); err != nil || rows != nil {
		t.Fatal("nil存储的兼容边界改变", rows, err)
	}
}
