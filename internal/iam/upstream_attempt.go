package iam

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/sunqirui1987/xhub/internal/usageattempt"
	"xorm.io/xorm"
)

// validateAttempt 验证尝试身份和序号；调用方保存前必须使用网关生成的身份，不接受客户端覆盖。
// 返回安全校验错误，不写数据库；时间保留微秒精度而不沿用旧日志的整秒 stamp。
func validateAttempt(a usageattempt.Record) error {
	if a.ID == "" || a.RequestID == "" || a.Ordinal < 1 || a.StartedAt.IsZero() || a.State == "" {
		return fmt.Errorf("invalid upstream attempt identity")
	}
	switch a.State {
	case "dispatch_started", "response_observed", "transport_failed":
		return nil
	default:
		return fmt.Errorf("invalid upstream attempt state")
	}
}

// SaveUpstreamAttempt 在真正 client.Do 前保存未知结果标记，并在重试前保存上一尝试已观察到的证据。
// 参数是无正文快照；返回存储错误时执行器必须停止后续出站，防止没有任何可恢复的尝试证据。
// 已完成的终态不可覆盖，重复相同标记幂等；请求实际发送与数据库之间存在的崩溃窗口始终标为未知。
func (db *DB) SaveUpstreamAttempt(ctx context.Context, a usageattempt.Record) error {
	if err := validateAttempt(a); err != nil {
		return err
	}
	if a.Finalized {
		return ErrInvalid
	}
	raw, err := json.Marshal(a)
	if err != nil {
		return err
	}
	result, err := db.Engine.Context(ctx).Exec(`INSERT INTO upstream_attempts(id,request_id,ordinal,supplier,started_at,snapshot) VALUES(?,?,?,?,?,?::jsonb)
 ON CONFLICT(id) DO UPDATE SET snapshot=EXCLUDED.snapshot WHERE NOT upstream_attempts.finalized AND upstream_attempts.request_id=EXCLUDED.request_id AND upstream_attempts.ordinal=EXCLUDED.ordinal AND upstream_attempts.supplier=EXCLUDED.supplier AND upstream_attempts.started_at=EXCLUDED.started_at`, a.ID, a.RequestID, a.Ordinal, a.Supplier, a.StartedAt, string(raw))
	if err != nil {
		return err
	}
	n, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if n != 1 {
		return ErrConflict
	}
	return nil
}

// putUpstreamAttempts 将终态快照与用户账单同事务确认；出站标记必须存在且身份完全一致。
// r 的队列/磁盘快照已被冻结，任何不一致会回滚整个结算，不补造缺失尝试或修改已完成证据。
func putUpstreamAttempts(s *xorm.Session, r UsageRecord) error {
	for _, a := range r.UpstreamAttempts {
		if err := validateAttempt(a); err != nil {
			return err
		}
		if a.RequestID != r.RequestID || !a.Finalized {
			return ErrInvalid
		}
		raw, err := json.Marshal(a)
		if err != nil {
			return err
		}
		result, err := s.Exec(`UPDATE upstream_attempts SET snapshot=?::jsonb, finalized=TRUE WHERE id=? AND request_id=? AND ordinal=? AND supplier=? AND (NOT finalized OR snapshot=?::jsonb)`, string(raw), a.ID, r.RequestID, a.Ordinal, a.Supplier, string(raw))
		if err != nil {
			return err
		}
		n, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if n != 1 {
			return ErrConflict
		}
	}
	return nil
}
