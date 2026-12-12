package store

import (
	"fmt"
	"strings"
	"testing"

	"github.com/sunqirui1987/xhub/cmd/regression/testsupport"
)

// BenchmarkCompactHistoryIO 用 b 创建独立 PostgreSQL，测量单个长块与多条工具记录的端到端读写和 Go 分配。
// 不计入重新造数与连接成本。每次写入独立键和作用域以实际压缩所有块，每次读取逐字比对，结束后自动清理 schema。
func BenchmarkCompactHistoryIO(b *testing.B) {
	for _, count := range []int{1, 32} {
		b.Run(fmt.Sprintf("blocks=%d", count), func(b *testing.B) {
			s, err := Open(testsupport.Postgres(b, "compactio"))
			if err != nil {
				b.Fatal(err)
			}
			b.Cleanup(func() { _ = s.Engine.Close() })
			parts := make([]string, count)
			for i := range parts {
				parts[i] = fmt.Sprintf(`{"role":"tool","id":"result-%d","text":"%s"}`, i, strings.Repeat("synthetic output ", 16384/count))
			}
			value := "[" + strings.Join(parts, ",") + "]"
			ctx := b.Context()
			if err = s.WriteHistory(ctx, "original", "owner", value, true); err != nil {
				b.Fatal(err)
			}
			b.Run("write", func(b *testing.B) {
				b.ReportAllocs()
				i := 0
				for b.Loop() {
					key := fmt.Sprintf("write-%d", i)
					if err := s.WriteHistory(b.Context(), key, key, value, true); err != nil {
						b.Fatal(err)
					}
					i++
				}
			})
			b.Run("read", func(b *testing.B) {
				b.ReportAllocs()
				for b.Loop() {
					if got, err := s.ReadHistory(b.Context(), "original", "owner"); err != nil || got != value {
						b.Fatal("历史读取未还原原文", err)
					}
				}
			})
		})
	}
}
