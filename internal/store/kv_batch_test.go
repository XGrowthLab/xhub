package store

import (
	"context"
	"database/sql"
	"fmt"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/cmd/regression/testsupport"
)

// countedBatchQuerier 对真实 PostgreSQL 查询计数，不替代数据库返回，用于检测批量读取退化为逐行查询。
type countedBatchQuerier struct {
	*sql.DB
	calls int
}

// QueryContext 统计调用后执行真实 SQL；参数与结果原样传递，错误和取消仍来自实际数据库。
func (q *countedBatchQuerier) QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error) {
	q.calls++
	return q.DB.QueryContext(ctx, query, args...)
}

// TestKVBatchRead 验证一万主键只用一次 SQL，类别和键范围不外溢，缺失键、旧文本和取消保持明确语义。
// 使用真实 PostgreSQL 私有 schema，连接结束关闭且夹具自动删除所有测试文档。
func TestKVBatchRead(t *testing.T) {
	st, err := Open(testsupport.Postgres(t, "kv_batch"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Engine.Close()
	for _, row := range []struct{ kind, key, body string }{{"fixture", "0", `{"name":"first"}`}, {"fixture", "9999", `legacy-text`}, {"other", "0", `{"name":"wrong-kind"}`}, {"fixture", "outside", `{}`}} {
		if err = st.PutKV(row.kind, row.key, row.body); err != nil {
			t.Fatal(err)
		}
	}
	keys := make([]string, 10000)
	for i := range keys {
		keys[i] = fmt.Sprint(i)
	}
	query := &countedBatchQuerier{DB: st.DB}
	rows, err := readKVs(t.Context(), query, "fixture", keys)
	if err != nil || query.calls != 1 || len(rows) != 2 || rows["0"]["name"] != "first" || rows["0"]["id"] != "0" || rows["9999"]["body"] != "legacy-text" {
		t.Fatalf("批量查询范围或复杂度错误：%+v 次数%d err=%v", rows, query.calls, err)
	}
	rows, err = st.GetKVs(t.Context(), "fixture", []string{"0", "0", "missing"})
	if err != nil || len(rows) != 1 {
		t.Fatalf("重复或缺失主键不应增加记录：%+v %v", rows, err)
	}
	rows, err = readKVs(t.Context(), query, "fixture", nil)
	if err != nil || rows == nil || len(rows) != 0 || query.calls != 1 {
		t.Fatal("空键集不应发 SQL 或返回 nil")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if rows, err = st.GetKVs(ctx, "fixture", keys); err == nil || rows != nil {
		t.Fatal("已取消读取不能返回部分成功")
	}
	if _, err = st.DB.ExecContext(t.Context(), `ALTER TABLE kv RENAME TO unavailable_kv`); err != nil {
		t.Fatal(err)
	}
	if rows, err = st.GetKVs(t.Context(), "fixture", keys); err == nil || rows != nil {
		t.Fatal("存储失败不能返回空成功")
	}
}

// TestKVBatchTransaction 验证批量读取在单连接事务中看见尚未提交的写入并可正常提交，避免另借连接死锁。
// 使用短超时和独立数据库 schema；事务结束关闭连接，所有记录随夹具清理。
func TestKVBatchTransaction(t *testing.T) {
	st, err := Open(testsupport.Postgres(t, "kv_batch_tx"))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Engine.Close()
	st.DB.SetMaxOpenConns(1)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	err = st.WithKVLock(ctx, "batch-read", func(tx KVStore) error {
		if err := tx.PutKV("fixture", "inside", `{"name":"uncommitted"}`); err != nil {
			return err
		}
		reader, ok := tx.(KVBatchReader)
		if !ok {
			t.Fatal("事务缺少批量读取能力")
		}
		rows, err := reader.GetKVs(ctx, "fixture", []string{"inside"})
		if err != nil || len(rows) != 1 || rows["inside"]["name"] != "uncommitted" {
			t.Fatalf("事务批量读取看不到自身写入：%+v %v", rows, err)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("单连接批量读取失败或死锁：%v", err)
	}
	rows, err := st.GetKVs(t.Context(), "fixture", []string{"inside"})
	if err != nil || len(rows) != 1 {
		t.Fatalf("事务提交记录未持久化：%+v %v", rows, err)
	}
}
