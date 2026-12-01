package store

import "context"

// WithKVLock 在当前 schema 的配置命名空间串行执行管理操作；用于跨进程来源映射唯一性检查。
// 参数 scope 为内部常量，fn 只可执行短配置读写，禁止网络调用；返回事务或回调错误。
// 使用事务级 advisory lock，取消/失败/进程断开自动释放；不会锁住资金表或推理路径。
func (s *Store) WithKVLock(ctx context.Context, scope string, fn func() error) error {
	tx, e := s.DB.BeginTx(ctx, nil)
	if e != nil {
		return e
	}
	defer tx.Rollback()
	if _, e = tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':' || $1,0))`, scope); e != nil {
		return e
	}
	if e = fn(); e != nil {
		return e
	}
	return tx.Commit()
}
