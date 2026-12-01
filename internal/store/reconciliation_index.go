package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strconv"
)

// initReconciliationIndex 一次性建立对账批次的轻量摘要索引并回填旧证据；只在配置库初始化调用。
// DDL 先短事务提交，随后每批20条投影并持久化进度；失败重启续跑，不长期持有 KV 的 DDL 写锁。
func initReconciliationIndex(ctx context.Context, db *sql.DB) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':reconciliation-index-v1',0))`); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS reconciliation_run_index_version (version INTEGER PRIMARY KEY, ready BOOLEAN NOT NULL DEFAULT false, last_id TEXT NOT NULL DEFAULT '')`); err != nil {
		return err
	}
	var ready bool
	initialized := true
	err = tx.QueryRowContext(ctx, `SELECT ready FROM reconciliation_run_index_version WHERE version=1`).Scan(&ready)
	if errors.Is(err, sql.ErrNoRows) {
		initialized = false
	} else if err != nil {
		return err
	}
	if initialized {
		if err = tx.Commit(); err != nil {
			return err
		}
		if ready {
			return nil
		}
		return backfillReconciliationIndex(ctx, db)
	}
	// 摘要只保留公开 Run/Source 字段。解析错误保留原 KV 并标 invalid，不能静默漏掉历史批次。
	const schema = `
 CREATE TABLE reconciliation_run_index (
  id TEXT PRIMARY KEY, source_id TEXT, order_key TEXT COLLATE "C", summary JSONB, invalid BOOLEAN NOT NULL
 );
 CREATE FUNCTION reconciliation_project_run(record_id TEXT, raw_body TEXT)
 RETURNS TABLE(source_id TEXT, order_key TEXT, summary JSONB, invalid BOOLEAN)
 LANGUAGE plpgsql AS $fn$
 DECLARE doc JSONB; raw_time TEXT; second_time TIMESTAMPTZ; fraction TEXT;
 BEGIN
  invalid:=false;
  BEGIN doc:=raw_body::jsonb;
  EXCEPTION WHEN invalid_text_representation THEN invalid:=true; RETURN NEXT; RETURN; END;
  IF jsonb_typeof(doc)<>'object' OR doc->>'id' IS DISTINCT FROM record_id THEN invalid:=true; RETURN NEXT; RETURN; END IF;
  IF jsonb_typeof(doc->'source_id')='string' THEN source_id:=doc->>'source_id'; END IF;
  IF source_id IS NULL OR source_id='' THEN invalid:=true; RETURN NEXT; RETURN; END IF;
  IF doc ? 'source' AND jsonb_typeof(doc->'source')<>'object' THEN invalid:=true; RETURN NEXT; RETURN; END IF;
  raw_time:=doc->>'created_at';
  IF raw_time IS NULL OR raw_time !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$' THEN invalid:=true; RETURN NEXT; RETURN; END IF;
  BEGIN second_time:=regexp_replace(raw_time,'\.\d+','')::timestamptz;
  EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN invalid:=true; RETURN NEXT; RETURN; END;
  fraction:=coalesce(substring(raw_time FROM '\.(\d+)'),'');
  -- 单独保留九位小数，避免 PostgreSQL 微秒舍入改变同一秒内的次序。
  order_key:=to_char(second_time AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS') || '.' || rpad(fraction,9,'0') || 'Z';
  SELECT jsonb_object_agg(key,value) INTO summary FROM jsonb_each(doc)
   WHERE key=ANY(ARRAY['id','source_id','created_at','from','to','status','collection_complete','record_count','matched_count','source','totals','limitations']);
  IF jsonb_typeof(doc->'source')='object' THEN
   summary:=jsonb_set(summary,'{source}',coalesce((SELECT jsonb_object_agg(key,value) FROM jsonb_each(doc->'source')
    WHERE key=ANY(ARRAY['usage_contract','id','name','platform','base_url','account_id','upstream_key_ids','supplier_ids','supplier_names','timezone','has_credential','has_refresh_token','authorization_status','created_at','updated_at'])),'{}'::jsonb));
  END IF;
  RETURN NEXT;
 END $fn$;
 CREATE FUNCTION reconciliation_index_run() RETURNS trigger LANGUAGE plpgsql AS $fn$
 BEGIN
  IF TG_OP IN ('DELETE','UPDATE') AND OLD.kind='reconciliation_run' THEN DELETE FROM reconciliation_run_index WHERE id=OLD.id; END IF;
  IF TG_OP IN ('INSERT','UPDATE') AND NEW.kind='reconciliation_run' THEN
   INSERT INTO reconciliation_run_index SELECT NEW.id,p.* FROM reconciliation_project_run(NEW.id,NEW.body) p;
  END IF;
  RETURN NULL;
 END $fn$;
 CREATE TRIGGER reconciliation_run_index_write AFTER INSERT OR UPDATE OR DELETE ON kv
 FOR EACH ROW EXECUTE FUNCTION reconciliation_index_run();
 CREATE INDEX reconciliation_run_index_source ON reconciliation_run_index(source_id,order_key DESC,id DESC) WHERE NOT invalid;
 CREATE INDEX reconciliation_run_index_latest ON reconciliation_run_index(order_key DESC,id DESC) WHERE NOT invalid;
 CREATE INDEX reconciliation_run_index_invalid ON reconciliation_run_index(source_id) WHERE invalid;
 INSERT INTO reconciliation_run_index_version(version,ready) VALUES(1,false);`
	if _, err = tx.ExecContext(ctx, schema); err != nil {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
	}
	return backfillReconciliationIndex(ctx, db)
}

// backfillReconciliationIndex 分批投影升级前的 Run；每次事务保存最后主键，可重启、多实例串行续跑。
// 原记录短行锁避免与删除交错生成孤立摘要，ON CONFLICT 保留新触发器已维护的最新投影；不读证据到 Go。
func backfillReconciliationIndex(ctx context.Context, db *sql.DB) error {
	for {
		done, err := backfillReconciliationBatch(ctx, db)
		if err != nil {
			return err
		}
		if done {
			return nil
		}
	}
}

// backfillReconciliationBatch 在单个短事务内投影最多20条历史证据；成功返回是否完成，失败整批回滚且不推进游标。
func backfillReconciliationBatch(ctx context.Context, db *sql.DB) (bool, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':reconciliation-index-v1',0))`); err != nil {
		return false, err
	}
	var ready bool
	var last string
	if err = tx.QueryRowContext(ctx, `SELECT ready,last_id FROM reconciliation_run_index_version WHERE version=1`).Scan(&ready, &last); err != nil {
		return false, err
	}
	if ready {
		return true, tx.Commit()
	}
	var next sql.NullString
	var count int
	const query = `WITH chunk AS MATERIALIZED (
 SELECT id,body FROM kv WHERE kind='reconciliation_run' AND id>$1 ORDER BY id LIMIT 20 FOR KEY SHARE
 ), inserted AS (
 INSERT INTO reconciliation_run_index SELECT k.id,p.* FROM chunk k
 CROSS JOIN LATERAL reconciliation_project_run(k.id,k.body) p ON CONFLICT(id) DO NOTHING RETURNING id
 ) SELECT max(id),count(*) FROM chunk`
	if err = tx.QueryRowContext(ctx, query, last).Scan(&next, &count); err != nil {
		return false, err
	}
	if count > 0 {
		last = next.String
	}
	if _, err = tx.ExecContext(ctx, `UPDATE reconciliation_run_index_version SET last_id=$1,ready=$2 WHERE version=1`, last, count == 0); err != nil {
		return false, err
	}
	return count == 0, tx.Commit()
}

// RunSummaryQuery 描述稳定游标页；参数已由管理服务验证，Limit 含探测下一页的一条，最多 101。
type RunSummaryQuery struct {
	Source, BeforeTime, BeforeID string
	Limit                        int
}

// summaryQuerier 将连接池与事务限定为相同只读 SQL 边界，避免事务内额外借连接。
type summaryQuerier interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

// requireRunIndex 拒绝在摘要索引初始化失败时新增不可见批次；仅对账写入调用，不阻断推理和其他配置。
func requireRunIndex(ctx context.Context, db summaryQuerier) error {
	var ready bool
	if err := db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM reconciliation_run_index_version WHERE version=1 AND ready)`).Scan(&ready); err != nil {
		return err
	}
	if !ready {
		return errors.New("reconciliation summary index unavailable")
	}
	return nil
}

// ReadRunSummaries 读取按真实时间和 ID 降序的有界摘要，数据库不会返回 findings；管理列表调用，不改账本。
func (s *Store) ReadRunSummaries(ctx context.Context, q RunSummaryQuery) ([]map[string]any, error) {
	if s == nil || s.DB == nil {
		return nil, errors.New("reconciliation summary storage unavailable")
	}
	return readRunSummaries(ctx, s.DB, q)
}

// ReadRunSummaries 在已有事务内读取同一摘要投影；不占用第二条连接，供事务绑定服务使用。
func (s *kvTransaction) ReadRunSummaries(ctx context.Context, q RunSummaryQuery) ([]map[string]any, error) {
	return readRunSummaries(ctx, s.tx, q)
}

// readRunSummaries 执行参数化、索引支持的键集分页；损坏元数据明确失败，不把漏行当完整历史。
func readRunSummaries(ctx context.Context, db summaryQuerier, q RunSummaryQuery) ([]map[string]any, error) {
	if q.Limit < 1 || q.Limit > 101 {
		return nil, errors.New("invalid reconciliation summary limit")
	}
	if err := requireRunIndex(ctx, db); err != nil {
		return nil, err
	}
	var broken bool
	if err := db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM reconciliation_run_index WHERE invalid AND ($1='' OR source_id=$1 OR source_id IS NULL))`, q.Source).Scan(&broken); err != nil {
		return nil, err
	}
	if broken {
		return nil, errors.New("invalid reconciliation summary")
	}
	query := `SELECT summary FROM reconciliation_run_index WHERE NOT invalid`
	args := []any{}
	if q.Source != "" {
		args = append(args, q.Source)
		query += ` AND source_id=$1`
	}
	if q.BeforeTime != "" {
		args = append(args, q.BeforeTime, q.BeforeID)
		query += ` AND (order_key,id)<($` + strconv.Itoa(len(args)-1) + `,$` + strconv.Itoa(len(args)) + `)`
	}
	args = append(args, q.Limit)
	query += ` ORDER BY order_key DESC,id DESC LIMIT $` + strconv.Itoa(len(args))
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var raw []byte
		if err = rows.Scan(&raw); err != nil {
			return nil, err
		}
		var row map[string]any
		if err = json.Unmarshal(raw, &row); err != nil || row == nil {
			return nil, errors.New("invalid reconciliation summary JSON")
		}
		out = append(out, row)
	}
	return out, rows.Err()
}
