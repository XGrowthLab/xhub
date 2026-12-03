// reconciliation-compact 预览或有界转换对账证据存储；默认不写入，不执行 DDL、清理账本或 VACUUM。
package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"time"

	_ "github.com/jackc/pgx/v5/stdlib"
	"github.com/sunqirui1987/xhub/internal/gateway/reconciliation"
	"github.com/sunqirui1987/xhub/internal/store"
)

// batchReport 只输出成功处理的 Run 容量、公开证据哈希和下一页主键，不输出连接串或任何原始账单。
type batchReport struct {
	Execute bool                              `json:"execute"`
	Restore bool                              `json:"restore"`
	Results []reconciliation.RunStorageChange `json:"results"`
	Next    string                            `json:"next,omitempty"`
}

// run 读取环境注入的 DSN 并转换至多 100 条记录；默认预览，执行要求显式确认所有网关已支持新格式。
// --restore 用于停写后降级还原；各 Run 独立事务，失败返回已完成报告及最后游标，重跑不会重复写证据。
func run(ctx context.Context, args []string, dsn string) ([]byte, error) {
	f := flag.NewFlagSet("reconciliation-compact", flag.ContinueOnError)
	f.SetOutput(io.Discard)
	execute := f.Bool("execute", false, "commit verified storage changes")
	confirmed := f.Bool("confirm-compatible-readers", false, "confirm every reader supports compact evidence")
	restore := f.Bool("restore", false, "restore inline evidence before downgrading")
	stopped := f.Bool("confirm-writers-stopped", false, "confirm compact writers are stopped before downgrade")
	limit := f.Int("limit", 20, "maximum runs (1-100)")
	after := f.String("after", "", "resume after this run ID")
	only := f.String("run-id", "", "process one exact run ID")
	if f.Parse(args) != nil || f.NArg() != 0 || dsn == "" || *limit < 1 || *limit > 100 || len(*after) > 512 || len(*only) > 512 || (*after != "" && *only != "") {
		return nil, errors.New("invalid arguments or missing XHUB_DATABASE_URL")
	}
	if *execute && ((!*restore && !*confirmed) || (*restore && !*stopped)) {
		return nil, errors.New("execute requires compatible-reader confirmation; restore requires stopped-writer confirmation")
	}
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		return nil, errors.New("database configuration unavailable")
	}
	defer db.Close()
	// 只连接现有 schema：不能用 store.Open，预览不得触发其自动建表/升级。
	rows, err := db.QueryContext(ctx, `SELECT id FROM kv WHERE kind='reconciliation_run' AND id COLLATE "C" > $1 COLLATE "C" AND ($2='' OR id=$2) ORDER BY id COLLATE "C" LIMIT $3`, *after, *only, *limit)
	if err != nil {
		return nil, errors.New("existing reconciliation storage unavailable")
	}
	keys := []string{}
	for rows.Next() {
		var key string
		if err = rows.Scan(&key); err != nil {
			break
		}
		keys = append(keys, key)
	}
	if err == nil {
		err = rows.Err()
	}
	rows.Close()
	if err != nil {
		return nil, errors.New("could not read bounded run list")
	}
	if *only != "" && len(keys) != 1 {
		return nil, errors.New("run not found")
	}
	svc := reconciliation.Service{Store: &store.Store{DB: db}, Actor: reconciliation.ResolutionActor{ID: "reconciliation-compact", Kind: "system"}}
	report := batchReport{Execute: *execute, Restore: *restore, Results: []reconciliation.RunStorageChange{}, Next: *after}
	for _, key := range keys {
		change, err := svc.RewriteRunStorage(ctx, key, *restore, *execute)
		if err != nil {
			raw, _ := json.Marshal(report)
			return raw, errors.New("run verification or transaction failed; resume after last confirmed next cursor")
		}
		report.Results = append(report.Results, change)
		report.Next = key
	}
	return json.Marshal(report)
}

// main 为单次有界维护设置两分钟超时，连接串只从环境读取；输出安全 JSON，失败用非零退出码保留续跑边界。
func main() {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	out, err := run(ctx, os.Args[1:], os.Getenv("XHUB_DATABASE_URL"))
	if len(out) > 0 {
		fmt.Println(string(out))
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
