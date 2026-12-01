package store

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"
)

// TestReconciliationIndexPersistence 验证真实PG摘要脱敏、同事务回滚、重启和纳秒排序；独立schema由夹具清理。
func TestReconciliationIndexPersistence(t *testing.T) {
	st, _ := openModelWeightStores(t)
	ctx := t.Context()
	st.DB.SetMaxOpenConns(1)
	body := `{"id":"a","source_id":"s","created_at":"2026-12-02T00:00:00.000000001Z","source":{"id":"s","credential":"secret","sealed_credential":"sealed","name":"source"},"findings":[{"private":"large evidence"}],"totals":{"xhub_usd":"0.000001"}}`
	if ok, err := st.CreateKVIfAbsent(ctx, "reconciliation_run", "a", body); err != nil || !ok {
		t.Fatal(err)
	}
	rows, err := st.ReadRunSummaries(ctx, RunSummaryQuery{Source: "s", Limit: 2})
	if err != nil || len(rows) != 1 {
		t.Fatal(rows, err)
	}
	encoded, _ := json.Marshal(rows)
	for _, secret := range []string{"findings", "private", "credential", "sealed"} {
		if strings.Contains(string(encoded), secret) {
			t.Fatal("摘要复制了证据或凭据", secret)
		}
	}
	var order string
	if err := st.DB.QueryRow(`SELECT order_key FROM reconciliation_run_index WHERE id='a'`).Scan(&order); err != nil || order != "2026-12-02T00:00:00.000000001Z" {
		t.Fatal("纳秒精度丢失", order, err)
	}
	if err := st.WithKVLock(ctx, "index-test", func(tx KVStore) error {
		ok, err := tx.CreateKVIfAbsent(ctx, "reconciliation_run", "rollback", strings.ReplaceAll(body, `"a"`, `"rollback"`))
		if err != nil || !ok {
			t.Fatal(err)
		}
		return errors.New("force rollback")
	}); err == nil {
		t.Fatal("预期回滚")
	}
	var count int
	if err := st.DB.QueryRow(`SELECT count(*) FROM reconciliation_run_index WHERE id='rollback'`).Scan(&count); err != nil || count != 0 {
		t.Fatal("原Run回滚后摘要仍存在", count, err)
	}
	if err := initReconciliationIndex(ctx, st.DB); err != nil {
		t.Fatal("重启应幂等", err)
	}
	if err := st.DeleteKV("reconciliation_run", "a"); err != nil {
		t.Fatal(err)
	}
	rows, err = st.ReadRunSummaries(ctx, RunSummaryQuery{Limit: 10})
	if err != nil || len(rows) != 0 {
		t.Fatal("删除后摘要残留", rows, err)
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err = st.ReadRunSummaries(canceled, RunSummaryQuery{Limit: 1}); err == nil {
		t.Fatal("取消被吞掉")
	}
	if _, err = st.ReadRunSummaries(ctx, RunSummaryQuery{Limit: 102}); err == nil {
		t.Fatal("超大页没有拒绝")
	}
}

// TestReconciliationIndexBackfillAndCorruption 验证旧数据一次性投影回填、损坏隔离与升级失败仅影响对账；所有DDL在私有schema清理。
func TestReconciliationIndexBackfillAndCorruption(t *testing.T) {
	st, _ := openModelWeightStores(t)
	ctx := t.Context()
	// 模拟升级前数据库：撤掉新索引对象，保留旧 KV 证据。
	reset := `DROP TRIGGER reconciliation_run_index_write ON kv; DROP FUNCTION reconciliation_index_run(); DROP FUNCTION reconciliation_project_run(TEXT,TEXT); DROP TABLE reconciliation_run_index; DROP TABLE reconciliation_run_index_version;`
	if _, err := st.DB.Exec(reset); err != nil {
		t.Fatal(err)
	}
	if err := st.PutKV("reconciliation_run", "legacy", `{"id":"legacy","source_id":"old","created_at":"2026-12-02T08:00:00.999999999+08:00","findings":[{"id":"evidence"}]}`); err != nil {
		t.Fatal(err)
	}
	if err := initReconciliationIndex(ctx, st.DB); err != nil {
		t.Fatal("升级回填失败", err)
	}
	rows, err := st.ReadRunSummaries(ctx, RunSummaryQuery{Source: "old", Limit: 1})
	if err != nil || len(rows) != 1 || rows[0]["findings"] != nil {
		t.Fatal("旧记录回填未投影", rows, err)
	}
	var key string
	_ = st.DB.QueryRow(`SELECT order_key FROM reconciliation_run_index WHERE id='legacy'`).Scan(&key)
	if key != "2026-12-02T00:00:00.999999999Z" {
		t.Fatal("秒末纳秒被PG舍入", key)
	}
	if err := st.PutKV("reconciliation_run", "broken", `{"id":"broken","source_id":"other","created_at":"bad"}`); err != nil {
		t.Fatal(err)
	}
	if _, err := st.ReadRunSummaries(ctx, RunSummaryQuery{Source: "old", Limit: 1}); err != nil {
		t.Fatal("已知其他来源坏行阻断健康来源", err)
	}
	if _, err := st.ReadRunSummaries(ctx, RunSummaryQuery{Source: "other", Limit: 1}); err == nil {
		t.Fatal("坏记录被静默跳过")
	}
	if err := st.PutKV("reconciliation_run", "malformed-source", `{"id":"malformed-source","source_id":"malformed","created_at":"2026-12-02T00:00:00Z","source":[{"credential":"must-not-copy"}]}`); err != nil {
		t.Fatal(err)
	}
	var invalid bool
	var copied bool
	if err := st.DB.QueryRow(`SELECT invalid,summary IS NOT NULL FROM reconciliation_run_index WHERE id='malformed-source'`).Scan(&invalid, &copied); err != nil || !invalid || copied {
		t.Fatal("异常来源对象复制了未脱敏内容", invalid, copied, err)
	}
	if err := st.PutKV("reconciliation_run", "unknown", "not-json"); err != nil {
		t.Fatal(err)
	}
	if _, err := st.ReadRunSummaries(ctx, RunSummaryQuery{Source: "old", Limit: 1}); err == nil {
		t.Fatal("未知范围坏记录被假装不相关")
	}
	if _, err := st.DB.Exec(`DELETE FROM reconciliation_run_index_version`); err != nil {
		t.Fatal(err)
	}
	if err := initReconciliationIndex(ctx, st.DB); err == nil {
		t.Fatal("人为冲突应清晰失败而非写ready")
	}
	if _, err := st.CreateKVIfAbsent(ctx, "reconciliation_run", "invisible", `{}`); err == nil {
		t.Fatal("索引不可用仍新增不可见批次")
	}
	if ok, err := st.CreateKVIfAbsent(ctx, "ordinary", "healthy", `{}`); err != nil || !ok {
		t.Fatal("摘要失败影响其他配置", err)
	}
}

// TestReconciliationIndexBoundedPlan 验证千条大证据仅通过小摘要索引翻页，数据库执行计划不访问原KV；隔离schema自动回收。
func TestReconciliationIndexBoundedPlan(t *testing.T) {
	st, _ := openModelWeightStores(t)
	ctx := t.Context()
	_, err := st.DB.Exec(`INSERT INTO kv(kind,id,body) SELECT 'reconciliation_run','load-'||i,jsonb_build_object('id','load-'||i,'source_id','s','created_at','2026-12-02T00:00:00Z','findings',jsonb_build_array(jsonb_build_object('evidence',repeat('large original bill',1000))))::text FROM generate_series(1,2000)i; ANALYZE reconciliation_run_index;`)
	if err != nil {
		t.Fatal(err)
	}
	rows, err := st.ReadRunSummaries(ctx, RunSummaryQuery{Source: "s", Limit: 11})
	if err != nil || len(rows) != 11 {
		t.Fatal(rows, err)
	}
	raw, _ := json.Marshal(rows)
	if len(raw) > 8192 {
		t.Fatal("一页摘要携带了原证据", len(raw))
	}
	var plan string
	if err := st.DB.QueryRowContext(ctx, `EXPLAIN (ANALYZE,FORMAT JSON) SELECT summary FROM reconciliation_run_index WHERE NOT invalid AND source_id='s' ORDER BY order_key DESC,id DESC LIMIT 11`).Scan(&plan); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(plan, `"Relation Name": "kv"`) || !strings.Contains(plan, "Index Scan") {
		t.Fatal("列表未使用摘要索引", plan)
	}
	t.Log("摘要页字节", len(raw), "完整证据条数", 2000)
}

// TestReconciliationIndexResumeAndConcurrentWrites 验证每批进度持久化、重启续跑和回填时普通KV写入不受阻。
// 真实PG短行锁只冻结一条历史Run，所有连接/事务/schema随夹具释放，不锁线上表。
func TestReconciliationIndexResumeAndConcurrentWrites(t *testing.T) {
	st, _ := openModelWeightStores(t)
	ctx := t.Context()
	st.DB.SetMaxOpenConns(4)
	if _, err := st.DB.Exec(`INSERT INTO kv(kind,id,body) SELECT 'reconciliation_run','legacy-'||lpad(i::text,3,'0'),jsonb_build_object('id','legacy-'||lpad(i::text,3,'0'),'source_id','s','created_at','2026-12-02T00:00:00Z')::text FROM generate_series(1,45)i;DELETE FROM reconciliation_run_index;UPDATE reconciliation_run_index_version SET ready=false,last_id='';`); err != nil {
		t.Fatal(err)
	}
	blocker, err := st.DB.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer blocker.Rollback()
	if _, err = blocker.ExecContext(ctx, `SELECT id FROM kv WHERE kind='reconciliation_run' AND id='legacy-001' FOR UPDATE`); err != nil {
		t.Fatal(err)
	}
	finished := make(chan error, 1)
	go func() {
		done, err := backfillReconciliationBatch(ctx, st.DB)
		if done && err == nil {
			err = errors.New("first batch unexpectedly finished")
		}
		finished <- err
	}()
	deadline := time.Now().Add(time.Second)
	for st.DB.Stats().InUse < 2 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	write, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	if ok, err := st.CreateKVIfAbsent(write, "ordinary", "during-migration", `{}`); err != nil || !ok {
		t.Fatal("回填持有全表写锁", err)
	}
	if err = blocker.Rollback(); err != nil {
		t.Fatal(err)
	}
	if err = <-finished; err != nil {
		t.Fatal(err)
	}
	var last string
	var ready bool
	if err = st.DB.QueryRow(`SELECT last_id,ready FROM reconciliation_run_index_version`).Scan(&last, &ready); err != nil || last != "legacy-020" || ready {
		t.Fatal("短批次进度没有持久化", last, ready, err)
	}
	// 旧实例在当前游标之前新增的Run仍由触发器原子维护，不会因续跑跳过。
	if err = st.PutKV("reconciliation_run", "early-new", `{"id":"early-new","source_id":"s","created_at":"2026-12-02T00:00:01Z"}`); err != nil {
		t.Fatal(err)
	}
	if err = initReconciliationIndex(ctx, st.DB); err != nil {
		t.Fatal("重启未续跑", err)
	}
	rows, err := st.ReadRunSummaries(ctx, RunSummaryQuery{Source: "s", Limit: 100})
	if err != nil || len(rows) != 46 {
		t.Fatal("续跑丢失历史或并发写入", len(rows), err)
	}
}
