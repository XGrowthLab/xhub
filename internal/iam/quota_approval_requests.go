package iam

import (
	"context"
	"errors"
	"slices"
	"time"

	"xorm.io/xorm"
)

// quotaApprovalCommand 保存已成功接受命令的指纹；与业务事实同事务写入，避免超时重发重复调额。
type quotaApprovalCommand struct {
	OrganizationID string `xorm:"pk 'organization_id'"`
	IdempotencyKey string `xorm:"pk 'idempotency_key'"`
	ActorID        string `xorm:"'actor_id'"`
	RequestID      string `xorm:"'request_id'"`
	Fingerprint    string
	CreatedAt      time.Time `xorm:"'created_at'"`
}

// TableName 返回命令去重表名，供 xorm 查询和写入，无副作用。
func (quotaApprovalCommand) TableName() string { return "quota_approval_commands" }

// quotaPreviousCommand 查找已提交命令，返回资源 ID；相同键必须属于同一操作者和完全相同的输入。
func quotaPreviousCommand(s *xorm.Session, by Actor, org, key, fingerprint string) (string, error) {
	var c quotaApprovalCommand
	ok, err := s.Where("organization_id=? AND idempotency_key=?", org, key).Get(&c)
	if err != nil {
		return "", err
	}
	if !ok {
		return "", nil
	}
	if c.ActorID != by.ID || c.Fingerprint != fingerprint {
		return "", monthlyError("quota_approval_conflict", "idempotency_key")
	}
	return c.RequestID, nil
}

// quotaRecordCommand 原子保存去重事实；仅在实际状态写入后调用，事务失败不会消耗幂等键。
func quotaRecordCommand(s *xorm.Session, by Actor, org, key, fingerprint, id string, now time.Time) error {
	_, err := s.Insert(&quotaApprovalCommand{OrganizationID: org, IdempotencyKey: key, ActorID: by.ID, RequestID: id, Fingerprint: fingerprint, CreatedAt: now.UTC()})
	return err
}

// quotaReadRequest 读取指定组织内的申请；不跨组织透露是否存在，调用者继续执行实时可见性检查。
func quotaReadRequest(s *xorm.Session, org, id string) (*QuotaApprovalRequest, error) {
	var r QuotaApprovalRequest
	ok, err := s.ID(id).Get(&r)
	if err != nil {
		return nil, err
	}
	if !ok || r.OrganizationID != org {
		return nil, monthlyError("monthly_not_found", "request_id")
	}
	return &r, nil
}

// quotaEvent 固定操作时身份和原因；调用于已授权事务，不读取或修改额度。
func quotaEvent(s *xorm.Session, by Actor, action, reason, step string, now time.Time) (QuotaApprovalEvent, error) {
	var u User
	_, err := s.ID(by.ID).Get(&u)
	return QuotaApprovalEvent{Action: action, ActorID: by.ID, ActorName: u.Name, Reason: reason, StepID: step, CreatedAt: now.UTC()}, err
}

// quotaResolveSteps 以申请冻结金额匹配有序节点并确定唯一处理人；缺失、歧义、自审批均明确拒绝而不跳过节点。
func quotaResolveSteps(s *xorm.Session, p *QuotaApprovalPolicy, period *BudgetCyclePeriod, target float64) ([]QuotaApprovalResolvedStep, error) {
	out := []QuotaApprovalResolvedStep{}
	for _, rule := range p.Steps {
		if !quotaStepMatches(rule, target, target-period.BaseBudget-period.Adjustment) {
			continue
		}
		id := rule.ApproverID
		if rule.ApproverType == "team_admin" {
			var candidates []TeamMembership
			if err := s.Where("team_id=? AND role=?", period.TeamID, TeamAdmin).Asc("user_id").Find(&candidates); err != nil {
				return nil, err
			}
			ids := []string{}
			for _, c := range candidates {
				if _, err := quotaReviewUser(s, p.OrganizationID, c.UserID, period.TeamID); err == nil {
					ids = append(ids, c.UserID)
				} else {
					var e *MonthlyError
					if !errors.As(err, &e) {
						return nil, err
					}
				}
			}
			if len(ids) != 1 {
				return nil, monthlyError("quota_approval_no_approver", rule.ID)
			}
			id = ids[0]
		}
		if id == period.UserID {
			return nil, monthlyError("quota_approval_self_review", rule.ID)
		}
		u, err := quotaReviewUser(s, p.OrganizationID, id, period.TeamID)
		if err != nil {
			var e *MonthlyError
			if !errors.As(err, &e) {
				return nil, err
			}
			return nil, monthlyError("quota_approval_no_approver", rule.ID)
		}
		status := "waiting"
		if len(out) == 0 {
			status = "pending"
		}
		out = append(out, QuotaApprovalResolvedStep{ID: rule.ID, Name: rule.Name, ApproverType: rule.ApproverType, ApproverID: id, ApproverName: u.Name, ApproverEmail: u.Email, Status: status})
	}
	if len(out) == 0 {
		return nil, monthlyError("quota_approval_no_approver", "steps")
	}
	return out, nil
}

// CreateQuotaApprovalRequest 仅为本人当前周期冻结目标总额与流程快照；并发、重复提交和失效版本不会建立第二份待办。
func (db *DB) CreateQuotaApprovalRequest(ctx context.Context, by Actor, org string, in QuotaApprovalRequestInput, now time.Time) (*QuotaApprovalRequest, error) {
	if err := quotaCommandValidation(in.PeriodRevision, in.IdempotencyKey, in.Reason, true); err != nil {
		return nil, err
	}
	if !quotaText(in.PeriodID, 128, true) || !budgetCycleAmount(in.TargetBudget) {
		return nil, monthlyError("monthly_invalid", "target_budget")
	}
	fingerprint := quotaFingerprint("create", "", in)
	var out *QuotaApprovalRequest
	err := db.tx(ctx, func(s *xorm.Session) error {
		a, err := quotaActorAccess(s, by, org, "", "")
		if err != nil {
			return err
		}
		if id, err := quotaPreviousCommand(s, by, org, in.IdempotencyKey, fingerprint); err != nil {
			return err
		} else if id != "" {
			out, err = quotaReadRequest(s, org, id)
			if err != nil {
				return err
			}
			if out.UserID != by.ID {
				return monthlyError("monthly_forbidden", "user_id")
			}
			return quotaDecorateRequest(s, by, a, out, now)
		}
		// 旧接口不做团队预留。月度组织只允许统一审批入口新建，历史回执仍可幂等读取。
		if a.Monthly {
			return monthlyError("monthly_conflict", "workflow")
		}
		var period BudgetCyclePeriod
		ok, err := s.ID(in.PeriodID).Get(&period)
		if err != nil {
			return err
		}
		if !ok || period.OrganizationID != org || period.UserID != by.ID {
			return monthlyError("monthly_not_found", "period_id")
		}
		// 新版生效记录的提额必须走关联流程，禁止绕过部门余额与会签。
		modern, err := s.SQL("SELECT 1 FROM monthly_awards a JOIN monthly_forms f ON f.id=a.form_id WHERE f.studio AND a.period_id=? AND a.user_id=?", period.ID, by.ID).Exist()
		if err != nil {
			return err
		}
		if modern {
			return monthlyError("monthly_conflict", "workflow")
		}
		if !a.allows("quota.request", period.TeamID) {
			return monthlyError("monthly_forbidden", "quota.request")
		}
		if period.Status != "active" || now.Before(period.StartAt) || !now.Before(period.EndAt) {
			return monthlyError("quota_approval_expired", "period_id")
		}
		if period.Revision != in.PeriodRevision {
			return monthlyError("quota_approval_conflict", "period_revision")
		}
		if in.TargetBudget <= period.BaseBudget+period.Adjustment {
			return monthlyError("monthly_invalid", "target_budget")
		}
		p, err := quotaReadPolicy(s, org)
		if err != nil {
			return err
		}
		if !p.Enabled {
			return monthlyError("quota_approval_disabled", "enabled")
		}
		r := &QuotaApprovalRequest{ID: newID(), OrganizationID: org, PeriodID: period.ID, UserID: by.ID, Name: period.Name, Email: period.Email, TeamID: period.TeamID, TeamName: period.TeamName, PeriodStart: period.StartAt, PeriodEnd: period.EndAt, OriginalBudget: period.BaseBudget + period.Adjustment, TargetBudget: in.TargetBudget, Reason: in.Reason, PolicyRevision: p.Revision, PolicySnapshot: *p, PeriodRevision: period.Revision, Status: "pending", Revision: 1, History: []QuotaApprovalEvent{}, CreatedAt: now.UTC(), UpdatedAt: now.UTC()}
		if err = quotaCurrentApplicant(s, r); err != nil {
			return err
		}
		var existing QuotaApprovalRequest
		found, err := s.Where("organization_id=? AND user_id=? AND period_id=? AND status IN (?,?) AND period_end>?", org, by.ID, period.ID, "pending", "execution_failed", now).Get(&existing)
		if err != nil {
			return err
		}
		if found {
			return monthlyError("quota_approval_pending", "period_id")
		}
		r.Steps, err = quotaResolveSteps(s, p, &period, in.TargetBudget)
		if err != nil {
			return err
		}
		e, err := quotaEvent(s, by, "submitted", in.Reason, "", now)
		if err != nil {
			return err
		}
		r.History = append(r.History, e)
		if _, err = s.Insert(r); err != nil {
			return err
		}
		if err = quotaRecordCommand(s, by, org, in.IdempotencyKey, fingerprint, r.ID, now); err != nil {
			return err
		}
		if err = writeAudit(s, by, Audit{Action: "quota_approval.submit", ObjectType: "quota_approval_request", ObjectID: r.ID, TeamID: r.TeamID, Detail: map[string]any{"organization_id": org, "period_id": r.PeriodID, "target_budget": r.TargetBudget, "policy_revision": r.PolicyRevision}}); err != nil {
			return err
		}
		if err = quotaEnqueueNotification(s, r, "pending", now); err != nil {
			return err
		}
		out = r
		return quotaDecorateRequest(s, by, a, out, now)
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// GetQuotaApprovalRequest 按实时角色和节点关系读取详情；已撤权、跨组织和跨部门都不返回正文。
func (db *DB) GetQuotaApprovalRequest(ctx context.Context, by Actor, org, id string, now time.Time) (*QuotaApprovalRequest, error) {
	s := db.session(ctx)
	defer s.Close()
	a, err := quotaActorAccess(s, by, org, "", "")
	if err != nil {
		return nil, err
	}
	r, err := quotaReadRequest(s, org, id)
	if err != nil {
		return nil, err
	}
	visible, err := quotaVisible(s, by, a, r, now)
	if err != nil {
		return nil, err
	}
	if !visible {
		return nil, monthlyError("monthly_forbidden", "request_id")
	}
	if err = quotaDecorateRequest(s, by, a, r, now); err != nil {
		return nil, err
	}
	return r, nil
}

// ListQuotaApprovalRequests 返回本人、可办待办或授权管理范围内的申请；先收窄数据库条件再逐条验权，结果超限明确失败。
func (db *DB) ListQuotaApprovalRequests(ctx context.Context, by Actor, org, view string, now time.Time) ([]QuotaApprovalRequest, error) {
	if !slices.Contains([]string{"mine", "inbox", "managed"}, view) {
		return nil, monthlyError("monthly_invalid", "view")
	}
	s := db.session(ctx)
	defer s.Close()
	a, err := quotaActorAccess(s, by, org, "", "")
	if err != nil {
		return nil, err
	}
	q, err := quotaRequestQuery(s, by, a, org, view, nil, now)
	if err != nil {
		return nil, err
	}
	rows := []QuotaApprovalRequest{}
	if err = q.Desc("created_at").Limit(1001).Find(&rows); err != nil {
		return nil, err
	}
	if len(rows) > 1000 {
		return nil, monthlyError("monthly_participant_limit", "requests")
	}
	out := []QuotaApprovalRequest{}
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
		out = append(out, r)
	}
	return out, nil
}
