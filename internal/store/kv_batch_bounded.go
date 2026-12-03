package store

import (
	"context"
	"database/sql"
	"errors"
)

// KVBoundedBatchReader 限定批量正文读取前的单行/总字节预算，防止损坏证据引用先被完整拉入进程。
// 查询只访问明确主键；超过任一预算整体失败，不截断、不返回部分账单。
type KVBoundedBatchReader interface {
	GetKVsBounded(context.Context, string, []string, int, int) (map[string]map[string]any, error)
}

// GetKVsBounded 为共享压缩证据提供 SQL 侧字节检查，参数分别是单行与总 JSON 字节上限；无写入副作用。
func (s *Store) GetKVsBounded(ctx context.Context, kind string, ids []string, valueBytes, totalBytes int) (map[string]map[string]any, error) {
	return readKVsBounded(ctx, s.DB, kind, ids, valueBytes, totalBytes)
}

// GetKVsBounded 在当前短事务内检查预算并读取块，避免借第二条连接；可读取同事务刚写入的证据。
func (s *kvTransaction) GetKVsBounded(ctx context.Context, kind string, ids []string, valueBytes, totalBytes int) (map[string]map[string]any, error) {
	return readKVsBounded(ctx, s.tx, kind, ids, valueBytes, totalBytes)
}

// readKVsBounded 让数据库先统计实际 octet_length，再有条件返回正文；预算不足时正文列为 NULL，不能先分配大字符串。
// 预算硬上限 512 MiB+32 MiB、单行 16 MiB、主键 20000 个；无匹配项返回空映射，供调用方识别缺块。
func readKVsBounded(ctx context.Context, db kvBatchQuerier, kind string, ids []string, valueBytes, totalBytes int) (map[string]map[string]any, error) {
	if valueBytes < 1 || valueBytes > 16<<20 || totalBytes < 1 || totalBytes > 544<<20 || len(ids) > 20000 {
		return nil, errors.New("bounded KV read budget invalid")
	}
	out := map[string]map[string]any{}
	if len(ids) == 0 {
		return out, nil
	}
	rows, err := db.QueryContext(ctx, `SELECT id, CASE WHEN octet_length(body)<=$3 AND sum(octet_length(body)) OVER ()<=$4 THEN body ELSE NULL END FROM kv WHERE kind=$1 AND id=ANY($2::text[])`, kind, ids, valueBytes, totalBytes)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var body sql.NullString
		if err := rows.Scan(&id, &body); err != nil {
			return nil, err
		}
		if !body.Valid {
			return nil, errors.New("bounded KV read exceeds budget")
		}
		out[id] = decodeKVBody(id, body.String)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return out, nil
}
