package iam

import (
	"fmt"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/cmd/regression/testsupport"
)

// BenchmarkPurgeExpiredLogCaptures 接收 Go 基准运行器，计量相同批量在不同用户数下的完整清理事务耗时。
// 在独立 PostgreSQL schema 中预置正文及正确计数，准备数据不计时。每轮须删除整批，退出时关闭连接并清理 schema。
func BenchmarkPurgeExpiredLogCaptures(b *testing.B) {
	for _, owners := range []int{1, 500} {
		b.Run(fmt.Sprintf("owners=%d", owners), func(b *testing.B) {
			db, err := Open(b.Context(), testsupport.Postgres(b, "capturebench"))
			if err != nil {
				b.Fatal(err)
			}
			b.Cleanup(func() { _ = db.Close() })
			now := time.Now().UTC().Truncate(time.Second)
			for b.Loop() {
				b.StopTimer()
				if _, err := db.Engine.Exec(`INSERT INTO request_log_captures
					(request_id, user_id, source, created_at, expires_at, request_document, size_bytes)
					SELECT i::text, 'owner-' || (i % ?), 'personal', now() - interval '31 days', ?, repeat('a', 1024), 1024
					FROM generate_series(1, 500) AS i`, owners, now); err != nil {
					b.Fatal(err)
				}
				if _, err := db.Engine.Exec(`INSERT INTO request_log_capture_quotas(scope, size_bytes)
					SELECT 'user:' || user_id, sum(size_bytes) FROM request_log_captures GROUP BY user_id
					UNION ALL SELECT 'global', sum(size_bytes) FROM request_log_captures
					ON CONFLICT (scope) DO UPDATE SET size_bytes = EXCLUDED.size_bytes`); err != nil {
					b.Fatal(err)
				}
				b.StartTimer()
				if n, err := db.PurgeExpiredLogCaptures(b.Context(), now, 500); err != nil || n != 500 {
					b.Fatalf("应清理 500 条到期正文，实际 %d，错误 %v", n, err)
				}
			}
		})
	}
}
