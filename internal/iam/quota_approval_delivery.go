package iam

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// quotaApprovalDeliveryData 是站内提醒允许保存的最小定位信息；详情和金额只能经当前权限检查后读取。
type quotaApprovalDeliveryData struct {
	OrganizationID string `json:"organization_id"`
	RequestID      string `json:"request_id"`
	Event          string `json:"event"`
	Status         string `json:"status"`
}

// quotaApprovalDelivery 是待投递事实的内部映射；不允许客户端指定收件人或消息内容。
type quotaApprovalDelivery struct {
	ID             string    `xorm:"'id'"`
	OrganizationID string    `xorm:"'organization_id'"`
	RequestID      string    `xorm:"'request_id'"`
	RecipientID    string    `xorm:"'recipient_id'"`
	EventKey       string    `xorm:"'event_key'"`
	DataRaw        string    `xorm:"'data_raw'"`
	CreatedAt      time.Time `xorm:"'created_at'"`
}

// quotaApprovalNotificationData 验证并重建安全消息数据，拒绝额外字段、错误定位及未知状态。
// row 来自事务 outbox；返回可持久化 JSON 或错误，不复制申请原因、姓名、金额和任意跳转 URL。
func quotaApprovalNotificationData(row quotaApprovalDelivery) ([]byte, error) {
	var data quotaApprovalDeliveryData
	decoder := json.NewDecoder(strings.NewReader(row.DataRaw))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&data) != nil || row.OrganizationID == "" || row.RequestID == "" || data.OrganizationID != row.OrganizationID || data.RequestID != row.RequestID {
		return nil, ErrInvalid
	}
	switch data.Event {
	case "pending", "applied", "rejected", "withdrawn", "execution_failed", "reassigned":
	default:
		return nil, ErrInvalid
	}
	switch data.Status {
	case "pending", "execution_failed", "applied", "rejected", "withdrawn", "expired":
	default:
		return nil, ErrInvalid
	}
	return json.Marshal(data)
}

// ScanQuotaApprovalNotifications 后台批量投递已持久化提醒，每次最多 100 条，多个实例不会重复发信。
// ctx 限制运行时间；失败项保留并退避，不回滚审批或额度，返回汇总错误供维护日志记录。
func (db *DB) ScanQuotaApprovalNotifications(ctx context.Context) error {
	return db.scanQuotaApprovalNotifications(ctx, "", "")
}

// DispatchQuotaApprovalNotifications 在 HTTP 已完成业务事务后尽力投递单个申请；参数必须指定组织与资源。
// 失败不应改写已提交的审批结果；后续 Scan 自动补偿，空参数拒绝避免误扫全局。
func (db *DB) DispatchQuotaApprovalNotifications(ctx context.Context, org, requestID string) error {
	if org == "" || requestID == "" {
		return ErrInvalid
	}
	return db.scanQuotaApprovalNotifications(ctx, org, requestID)
}

// scanQuotaApprovalNotifications 读取到期候选后逐条短事务投递，跳过被其他实例锁定的行。
// 可选 org/requestID 仅由可信调用方提供；失败后使用独立事务延后重试，避免坏队头阻挡其他通知。
func (db *DB) scanQuotaApprovalNotifications(ctx context.Context, org, requestID string) error {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	now := db.BudgetCycleNow()
	query := `SELECT id FROM quota_approval_outbox WHERE (retry_at IS NULL OR retry_at<=?)`
	args := []any{now}
	if org != "" {
		query += ` AND organization_id=? AND request_id=?`
		args = append(args, org, requestID)
	}
	// 重试到期顺序同时充当公平队列：持续失败的旧批次移到未尝试事件后，不能每分钟霸占100个名额。
	query += ` ORDER BY retry_at NULLS FIRST,created_at,id LIMIT 100`
	var rows []struct {
		ID string `xorm:"'id'"`
	}
	if err := db.Engine.Context(ctx).SQL(query, args...).Find(&rows); err != nil {
		return err
	}
	failures := 0
	for _, row := range rows {
		if err := db.deliverQuotaApprovalNotification(ctx, row.ID, now); err != nil {
			failures++
			if ctx.Err() != nil {
				return ctx.Err()
			}
			// 已释放行锁和连接才写退避，即使连接池只有一条连接也不会死锁。
			_, _ = db.Engine.Context(ctx).Exec(`UPDATE quota_approval_outbox SET attempts=attempts+1,retry_at=? WHERE id=?`, now.Add(30*time.Second), row.ID)
		}
	}
	if failures > 0 {
		return fmt.Errorf("quota approval notification delivery deferred for %d events", failures)
	}
	return nil
}

// deliverQuotaApprovalNotification 将一条待投递事实与个人消息原子提交，成功才删除 outbox。
// id 来自内部扫描；重启/重复调用由消息唯一键去重，停用或离开组织的收件人不再收到新提醒。
func (db *DB) deliverQuotaApprovalNotification(ctx context.Context, id string, now time.Time) error {
	s := db.Engine.NewSession().Context(ctx)
	defer s.Close()
	if err := s.Begin(); err != nil {
		return err
	}
	defer s.Rollback()
	if _, err := s.Exec(`SET LOCAL statement_timeout='150ms'`); err != nil {
		return err
	}
	var row quotaApprovalDelivery
	found, err := s.SQL(`SELECT id,organization_id,request_id,recipient_id,event_key,data::text AS data_raw,created_at FROM quota_approval_outbox WHERE id=? AND (retry_at IS NULL OR retry_at<=?) FOR UPDATE SKIP LOCKED`, id, now).Get(&row)
	if err != nil {
		return err
	}
	if !found {
		return s.Commit()
	}
	data, err := quotaApprovalNotificationData(row)
	if err != nil {
		return err
	}
	_, err = s.Exec(`INSERT INTO user_notifications(id,user_id,type,event_key,data,created_at)
		SELECT ?,u.id,'quota_approval',?,?::jsonb,? FROM users u
		WHERE u.id=? AND u.status='active' AND EXISTS (SELECT 1 FROM organizations o WHERE o.id=? AND o.status='active')
		AND (u.role='admin' OR EXISTS (SELECT 1 FROM organization_members m WHERE m.organization_id=? AND m.user_id=u.id)
		OR EXISTS (SELECT 1 FROM team_members m JOIN teams t ON t.id=m.team_id WHERE m.user_id=u.id AND t.organization_id=? AND t.status='active'))
		ON CONFLICT(user_id,event_key) DO NOTHING`, newID(), "quota_approval:"+row.EventKey, string(data), row.CreatedAt, row.RecipientID, row.OrganizationID, row.OrganizationID, row.OrganizationID)
	if err != nil {
		return err
	}
	if _, err = s.Exec(`DELETE FROM quota_approval_outbox WHERE id=?`, id); err != nil {
		return err
	}
	return s.Commit()
}
