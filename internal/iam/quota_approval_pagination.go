package iam

import (
	"context"
	"slices"
	"time"

	"xorm.io/xorm"
)

// QuotaApprovalRequestPage 是稳定游标分页响应；NextCursor 为空才表示结束，游标按申请创建时间和ID排序。
type QuotaApprovalRequestPage struct {
	Requests   []QuotaApprovalRequest `json:"requests"`
	NextCursor string                 `json:"next_cursor"`
}

// quotaRequestQuery 将本人、管理范围或当前待办节点下推到SQL；未来/已办节点不能挤占待办页，代理必须匹配有效期和团队。
// after 是已扫描边界，用创建时间和ID而非offset避免新申请插入导致翻页重复；调用者完成结果的实时细粒度验权。
func quotaRequestQuery(s *xorm.Session, by Actor, a *monthlyAccess, org, view string, after *QuotaApprovalRequest, now time.Time) (*xorm.Session, error) {
	q := s.Where("organization_id=?", org)
	switch view {
	case "mine":
		q.And("user_id=?", by.ID)
	case "managed":
		all, ids := a.scope("quota.reassign")
		if !all && len(ids) == 0 {
			return nil, monthlyError("monthly_forbidden", "quota.reassign")
		}
		if !all {
			q.In("team_id", ids)
		}
	case "inbox":
		q.And("status IN (?,?) AND period_end>?", "pending", "execution_failed", now).And(`((steps->current_step->>'approver_id')=? OR EXISTS(SELECT 1 FROM quota_approval_delegations d WHERE d.organization_id=? AND d.delegate_id=? AND d.enabled=true AND d.starts_at<=? AND d.ends_at>? AND d.principal_id=(steps->current_step->>'approver_id') AND (jsonb_array_length(d.team_ids)=0 OR d.team_ids @> jsonb_build_array(quota_approval_requests.team_id))))`, by.ID, org, by.ID, now, now)
	default:
		return nil, monthlyError("monthly_invalid", "view")
	}
	if after != nil {
		q.And("(created_at<? OR (created_at=? AND id<?))", after.CreatedAt, after.CreatedAt, after.ID)
	}
	return q.Desc("created_at", "id"), nil
}

// ListQuotaApprovalRequestsPage 按100条可见记录分页；游标必须属于本组织并仍可见，撤权或跨组织游标返回404。
// 候选因细粒度授权被过滤时继续扫描，直到找到下一条可见记录或数据耗尽，不能把空候选页误报为没有后续。
func (db *DB) ListQuotaApprovalRequestsPage(ctx context.Context, by Actor, org, view, before string, now time.Time) (*QuotaApprovalRequestPage, error) {
	if !slices.Contains([]string{"mine", "inbox", "managed"}, view) {
		return nil, monthlyError("monthly_invalid", "view")
	}
	s := db.session(ctx)
	defer s.Close()
	a, err := quotaActorAccess(s, by, org, "", "")
	if err != nil {
		return nil, err
	}
	var after *QuotaApprovalRequest
	if before != "" {
		r, err := quotaReadRequest(s, org, before)
		if err != nil {
			return nil, err
		}
		visible, err := quotaVisible(s, by, a, r, now)
		if err != nil {
			return nil, err
		}
		if !visible || (view == "mine" && r.UserID != by.ID) {
			return nil, monthlyError("monthly_not_found", "before")
		}
		after = r
	}
	out := &QuotaApprovalRequestPage{Requests: []QuotaApprovalRequest{}}
	for {
		q, err := quotaRequestQuery(s, by, a, org, view, after, now)
		if err != nil {
			return nil, err
		}
		rows := []QuotaApprovalRequest{}
		if err = q.Limit(100).Find(&rows); err != nil {
			return nil, err
		}
		for _, r := range rows {
			visible, err := quotaVisible(s, by, a, &r, now)
			if err != nil {
				return nil, err
			}
			if !visible {
				continue
			}
			if err = quotaDecorateRequest(s, by, a, &r, now); err != nil {
				return nil, err
			}
			if view == "inbox" && !slices.Contains(r.Permissions, "approve") && !slices.Contains(r.Permissions, "retry") {
				continue
			}
			if len(out.Requests) == 100 {
				out.NextCursor = out.Requests[99].ID
				return out, nil
			}
			out.Requests = append(out.Requests, r)
		}
		if len(rows) < 100 {
			return out, nil
		}
		last := rows[len(rows)-1]
		after = &last
	}
}
