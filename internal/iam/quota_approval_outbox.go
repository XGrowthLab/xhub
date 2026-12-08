package iam

import (
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"xorm.io/xorm"
)

// quotaEnqueueNotification 为已提交业务生成最小通知事件；消息不携带姓名、额度或原因，打开详情时必须重新验权。
// 此处只写事务性 outbox；真实投递由独立扫描负责，推送服务异常不会回滚已完成审批。
func quotaEnqueueNotification(s *xorm.Session, r *QuotaApprovalRequest, event string, now time.Time) error {
	p, err := quotaReadPolicy(s, r.OrganizationID)
	if err != nil {
		return err
	}
	if !p.NotificationsEnabled {
		return nil
	}
	recipients := map[string]bool{}
	if event == "pending" || event == "reassigned" {
		step := r.Steps[r.CurrentStep]
		recipients[step.ApproverID] = true
		var delegates []QuotaDelegation
		if err = s.Where("organization_id=? AND principal_id=? AND enabled=? AND starts_at<=? AND ends_at>?", r.OrganizationID, step.ApproverID, true, now, now).Find(&delegates); err != nil {
			return err
		}
		for _, d := range delegates {
			if !quotaDelegationMatches(d, step.ApproverID, d.DelegateID, r.TeamID, now) {
				continue
			}
			if _, err = quotaActingDelegation(s, Actor{ID: d.DelegateID, Kind: "session"}, r, step, now); err == nil {
				recipients[d.DelegateID] = true
			} else {
				var e *MonthlyError
				if !errors.As(err, &e) {
					return err
				}
			}
		}
		if event == "reassigned" {
			recipients[r.UserID] = true
		}
	} else {
		recipients[r.UserID] = true
	}
	data, err := json.Marshal(map[string]string{"organization_id": r.OrganizationID, "request_id": r.ID, "event": event, "status": r.Status})
	if err != nil {
		return err
	}
	for recipient := range recipients {
		// 事件版本和接收人组成唯一键，多实例投递和进程重启都不会制造重复站内消息。
		key := fmt.Sprintf("quota:%s:%d:%s:%s", r.ID, r.Revision, event, recipient)
		if _, err = s.Exec(`INSERT INTO quota_approval_outbox(id,organization_id,request_id,recipient_id,event_key,data,created_at,retry_at) VALUES(?,?,?,?,?,?::jsonb,?,?) ON CONFLICT(event_key) DO NOTHING`, newID(), r.OrganizationID, r.ID, recipient, key, string(data), now.UTC(), now.UTC()); err != nil {
			return err
		}
	}
	return nil
}
