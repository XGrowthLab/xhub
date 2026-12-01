package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"time"

	"github.com/sunqirui1987/xhub/internal/iam"
)

// KVStore 限定短配置事务可访问的文档接口；回调必须使用传入实例，不能回到外层连接池再借连接。
// WithKVLock 可在同一事务追加命名锁；调用方负责统一锁顺序，不允许持锁执行网络请求。
type KVStore interface {
	ListKV(string) ([]map[string]any, error)
	GetKV(string, string) (map[string]any, error)
	PutKV(string, string, string) error
	DeleteKV(string, string) error
	CreateKVIfAbsent(context.Context, string, string, string) (bool, error)
	WithKVLock(context.Context, string, func(KVStore) error) error
	AppendAudit(context.Context, iam.Actor, iam.Audit) error
}

// AppendAudit 在独立短事务记录只读敏感操作；变更事务必须使用回调中的绑定实例调用同名方法。
// 审计 SQL 由 IAM 专用函数拥有，参数只能携带受控元数据，失败阻止调用方返回成功。
func (s *Store) AppendAudit(ctx context.Context, actor iam.Actor, event iam.Audit) error {
	return s.WithKVLock(ctx, "reconciliation-audit", func(tx KVStore) error { return tx.AppendAudit(ctx, actor, event) })
}

// AppendAudit 在当前配置事务追加审计；不另借连接，不提交，错误使来源/任务/处理记录一起回滚。
func (s *kvTransaction) AppendAudit(ctx context.Context, actor iam.Actor, event iam.Audit) error {
	return iam.AppendAuditTransaction(ctx, s.tx, actor, event)
}

// kvTransaction 让锁和文档读写共用一个sql.Tx；事务结束后不能继续使用，不暴露任意SQL或资金表操作。
type kvTransaction struct {
	tx    *sql.Tx
	ctx   context.Context
	dirty bool
}

// WithKVLock 开启同schema的短配置事务并取得命名锁；回调失败全部回滚，成功才清理ORM缓存。
// 即使连接池只有一个连接，回调通过绑定KVStore读写也不会再次借连接；网络必须在回调外执行。
func (s *Store) WithKVLock(ctx context.Context, scope string, fn func(KVStore) error) error {
	tx, e := s.DB.BeginTx(ctx, nil)
	if e != nil {
		return e
	}
	defer tx.Rollback()
	bound := &kvTransaction{tx: tx, ctx: ctx}
	if e = bound.WithKVLock(ctx, scope, fn); e != nil {
		return e
	}
	if e = tx.Commit(); e != nil {
		return e
	}
	if bound.dirty {
		s.bust(new(kvRow))
	}
	return nil
}

// WithKVLock 在当前事务追加advisory锁并调用回调；不创建嵌套事务或占用第二条连接。
func (s *kvTransaction) WithKVLock(ctx context.Context, scope string, fn func(KVStore) error) error {
	if _, e := s.tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':' || $1,0))`, scope); e != nil {
		return e
	}
	return fn(s)
}

// decodeKVBody 保持常规KV接口的JSON与旧文本兼容语义，缺失id时补充主键；只用于配置文档。
func decodeKVBody(id, body string) map[string]any {
	var value map[string]any
	if json.Unmarshal([]byte(body), &value) != nil || value == nil {
		value = map[string]any{"id": id, "body": body}
	}
	if value["id"] == nil {
		value["id"] = id
	}
	return value
}

// GetKV 在当前事务读取指定文档；不存在返回sql.ErrNoRows，不使用跨事务ORM缓存。
func (s *kvTransaction) GetKV(kind, id string) (map[string]any, error) {
	var body string
	if e := s.tx.QueryRowContext(s.ctx, `SELECT body FROM kv WHERE kind=$1 AND id=$2`, kind, id).Scan(&body); e != nil {
		return nil, e
	}
	return decodeKVBody(id, body), nil
}

// ListKV 在当前事务读取分类内文档，返回独立JSON对象；行读取错误必须上报，不能截断为成功。
func (s *kvTransaction) ListKV(kind string) ([]map[string]any, error) {
	rows, e := s.tx.QueryContext(s.ctx, `SELECT id,body FROM kv WHERE kind=$1 ORDER BY id`, kind)
	if e != nil {
		return nil, e
	}
	defer rows.Close()
	out := []map[string]any{}
	for rows.Next() {
		var id, body string
		if e = rows.Scan(&id, &body); e != nil {
			return nil, e
		}
		out = append(out, decodeKVBody(id, body))
	}
	return out, rows.Err()
}

// PutKV 在当前事务原子新增或替换文档，更新时间与常规接口一致；提交前修改不可被外部读取。
func (s *kvTransaction) PutKV(kind, id, body string) error {
	_, e := s.tx.ExecContext(s.ctx, `INSERT INTO kv(kind,id,body,created_at) VALUES($1,$2,$3,$4) ON CONFLICT(kind,id) DO UPDATE SET body=EXCLUDED.body,created_at=EXCLUDED.created_at`, kind, id, body, time.Now().UTC().Format(time.RFC3339))
	if e == nil {
		s.dirty = true
	}
	return e
}

// DeleteKV 在当前事务删除一条文档；不存在仍返回sql.ErrNoRows，便于调用方识别并发删除。
func (s *kvTransaction) DeleteKV(kind, id string) error {
	result, e := s.tx.ExecContext(s.ctx, `DELETE FROM kv WHERE kind=$1 AND id=$2`, kind, id)
	if e != nil {
		return e
	}
	n, e := result.RowsAffected()
	if e == nil && n > 0 {
		s.dirty = true
	}
	return rowsAffected(n, e)
}

// CreateKVIfAbsent 在当前事务执行幂等新增；对账摘要未就绪时拒绝新批次，冲突不覆盖已有值，成功仅在外层提交后生效。
func (s *kvTransaction) CreateKVIfAbsent(ctx context.Context, kind, id, body string) (bool, error) {
	if kind == "reconciliation_run" {
		if err := requireRunIndex(ctx, s.tx); err != nil {
			return false, err
		}
	}
	result, e := s.tx.ExecContext(ctx, `INSERT INTO kv(kind,id,body,created_at) VALUES($1,$2,$3,$4) ON CONFLICT(kind,id) DO NOTHING`, kind, id, body, time.Now().UTC().Format(time.RFC3339))
	if e != nil {
		return false, e
	}
	n, e := result.RowsAffected()
	if e == nil && n > 0 {
		s.dirty = true
	}
	return n > 0, e
}
