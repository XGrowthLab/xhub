package store

import (
	"context"
	"database/sql"
)

// KVBatchReader 提供按明确主键批量读取的可选能力；结果只包含存在的键，不扫描其他账号或历史文档。
// 对账批次摘要使用此接口避免逐 finding 查询；任何数据库或行解码错误必须整体返回失败。
type KVBatchReader interface {
	GetKVs(context.Context, string, []string) (map[string]map[string]any, error)
}

// kvBatchQuerier 限定批量读取所需的 SQL 方法，使连接池与事务共用实现而不另借连接。
type kvBatchQuerier interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

// GetKVs 从当前 schema 按 kind 和 ids 读取最新文档；空键集返回空对象，缺失键不补零。
// 调用方为对账处理摘要等有界查询；直接读数据库而不使用 ORM 缓存，取消和行读取错误原样上报。
func (s *Store) GetKVs(ctx context.Context, kind string, ids []string) (map[string]map[string]any, error) {
	return readKVs(ctx, s.DB, kind, ids)
}

// GetKVs 在当前短事务内读取指定键集合，可观察同事务写入；不持有新连接也不提交事务。
func (s *kvTransaction) GetKVs(ctx context.Context, kind string, ids []string) (map[string]map[string]any, error) {
	return readKVs(ctx, s.tx, kind, ids)
}

// readKVs 用单条数组参数查询限定文档范围，返回主键到独立 JSON 对象的映射。
// ids 由调用方提供并决定可读范围；数组避免大批次参数个数上限，任何失败均不返回部分成功。
func readKVs(ctx context.Context, db kvBatchQuerier, kind string, ids []string) (map[string]map[string]any, error) {
	out := map[string]map[string]any{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := db.QueryContext(ctx, `SELECT id,body FROM kv WHERE kind=$1 AND id=ANY($2::text[])`, kind, ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id, body string
		if err = rows.Scan(&id, &body); err != nil {
			return nil, err
		}
		out[id] = decodeKVBody(id, body)
	}
	if err = rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}
