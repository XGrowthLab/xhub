package iam

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
)

// AppendAuditTransaction 将安全审计元数据写入调用方已有的 SQL 事务，不另借连接、不提交事务。
// ctx、tx 为配置变更事务，actor 来自已鉴权会话，event 不能含凭据；调用方必须在返回错误时回滚业务变更。
// IAM 继续拥有审计表和身份快照规则；配置库只透传此受限能力，不向业务暴露任意 SQL。
func AppendAuditTransaction(ctx context.Context, tx *sql.Tx, actor Actor, event Audit) error {
	if tx == nil || event.Action == "" || event.ObjectType == "" {
		return ErrInvalid
	}
	kind := actor.Kind
	if kind == "" {
		kind = "system"
	}
	detail := make(map[string]any, len(event.Detail)+2)
	for key, value := range event.Detail {
		detail[key] = value
	}
	if kind == "session" && actor.ID != "" {
		var name, email string
		err := tx.QueryRowContext(ctx, `SELECT name,email FROM users WHERE id=$1`, actor.ID).Scan(&name, &email)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if err == nil {
			detail["actor_name"], detail["actor_email"] = name, email
		}
	}
	body, err := json.Marshal(detail)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO audit_logs (actor_id,actor_kind,action,object_type,object_id,team_id,detail) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`, actor.ID, kind, event.Action, event.ObjectType, event.ObjectID, event.TeamID, string(body))
	return err
}
