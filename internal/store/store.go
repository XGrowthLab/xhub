// Package store persists the gateway's framework records: key-value documents,
// dashboard-saved proxy models, and namespaced configuration. It accepts
// PostgreSQL only and rejects sqlite and an empty database_url.
//
// Identity, membership, keys, usage and the audit log are not here; they belong
// to internal/iam, which owns their schema and their constraints.
package store

import (
	"context"
	"database/sql"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"github.com/sunqirui1987/xhub/internal/util"
	"xorm.io/xorm"
)

// Store is the PostgreSQL storage. Reads and writes go through the cached xorm engine. DB is only for connectivity checks and test fixtures.
type Store struct {
	Engine *xorm.Engine
	DB     *sql.DB
	stmts  *int64
}

var logTraceOnceStore sync.Once

// Open opens storage. sqlite, file:, and an empty URL are rejected. Only postgres:// and postgresql:// are accepted.
// 参数 databaseURL（string）：打开使用的database地址。空串表示调用方没有提供这项。
// 返回 *Store（*Store）：打开的配置库；error（error）：失败原因，nil 表示成功。
// 调用：gateway/server.go、iam/db.go、live/redis.go、store/engine.go
// 测试：authz_test.go、builtin_providers_test.go、chains_test.go
func Open(databaseURL string) (*Store, error) {
	logTraceOnceStore.Do(func() { util.Trace("enter store.Open") })

	u := strings.ToLower(strings.TrimSpace(databaseURL))
	switch {
	case u == "", strings.HasPrefix(u, "sqlite:"), strings.HasPrefix(u, "file:"):
		return nil, fmt.Errorf("sqlite is not supported; set general_settings.database_url to a postgres:// URL")
	case strings.HasPrefix(u, "postgres://"), strings.HasPrefix(u, "postgresql://"):
		engine, db, stmts, err := openEngine(databaseURL)
		if err != nil {
			return nil, err
		}
		if err := initHistoryTables(context.Background(), db); err != nil {
			engine.Close()
			return nil, err
		}
		// 对账摘要升级失败只关闭对账列表/新增批次，保留推理和已存在详情；失败批次已回滚，已提交进度保留供重启续跑。
		indexContext, cancelIndex := context.WithTimeout(context.Background(), 30*time.Second)
		indexErr := initReconciliationIndex(indexContext, db)
		cancelIndex()
		if indexErr != nil {
			slog.Error("reconciliation summary index initialization failed; reconciliation listing unavailable", "code", "reconciliation_storage")
		}
		return &Store{Engine: engine, DB: db, stmts: stmts}, nil
	default:
		return nil, fmt.Errorf("database_url must be postgres:// or postgresql://")
	}
}
