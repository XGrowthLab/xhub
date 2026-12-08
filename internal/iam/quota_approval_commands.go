package iam

import (
	"context"
	"errors"
	"time"

	"xorm.io/xorm"
)

// quotaMutateRequest 统一命令的实时组织授权、幂等、版本、事务和审计；业务闭包不能在事务外直接调额。
// notify 返回本次应生成的通知事件；返回资源包含实时可执行动作，已成功命令重试不会再次运行闭包。
func (db *DB) quotaMutateRequest(ctx context.Context, by Actor, org, id, action, key, fingerprint string, revision int64, now time.Time, fn func(*xorm.Session, *monthlyAccess, *QuotaApprovalRequest) (string, error)) (*QuotaApprovalRequest, error) {
	var out *QuotaApprovalRequest
	err := db.tx(ctx, func(s *xorm.Session) error {
		a, err := quotaActorAccess(s, by, org, "", "")
		if err != nil {
			return err
		}
		r, err := quotaReadRequest(s, org, id)
		if err != nil {
			return err
		}
		visible, err := quotaVisible(s, by, a, r, now)
		if err != nil {
			return err
		}
		if !visible {
			return monthlyError("monthly_forbidden", "request_id")
		}
		if previous, err := quotaPreviousCommand(s, by, org, key, fingerprint); err != nil {
			return err
		} else if previous != "" {
			if previous != id {
				return monthlyError("quota_approval_conflict", "idempotency_key")
			}
			out = r
			return quotaDecorateRequest(s, by, a, out, now)
		}
		if r.Revision != revision {
			return monthlyError("quota_approval_conflict", "revision")
		}
		if !now.Before(r.PeriodEnd) {
			return monthlyError("quota_approval_expired", "period_id")
		}
		notification, err := fn(s, a, r)
		if err != nil {
			return err
		}
		r.Revision++
		r.UpdatedAt = now.UTC()
		if _, err = s.ID(id).Cols("status", "revision", "current_step", "steps", "history", "failure_code", "updated_at").Update(r); err != nil {
			return err
		}
		if err = quotaRecordCommand(s, by, org, key, fingerprint, id, now); err != nil {
			return err
		}
		if err = writeAudit(s, by, Audit{Action: "quota_approval." + action, ObjectType: "quota_approval_request", ObjectID: id, TeamID: r.TeamID, Detail: map[string]any{"organization_id": org, "revision": r.Revision, "status": r.Status, "failure_code": r.FailureCode}}); err != nil {
			return err
		}
		if notification != "" {
			if err = quotaEnqueueNotification(s, r, notification, now); err != nil {
				return err
			}
		}
		out = r
		return quotaDecorateRequest(s, by, a, r, now)
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// DecideQuotaApprovalRequest 仅当前节点本人或有效代理可批准/拒绝；最终批准与真实调额同事务，不把批准误标成已生效。
func (db *DB) DecideQuotaApprovalRequest(ctx context.Context, by Actor, org, id string, in QuotaApprovalDecisionInput, now time.Time) (*QuotaApprovalRequest, error) {
	if in.Decision != "approve" && in.Decision != "reject" {
		return nil, monthlyError("monthly_invalid", "decision")
	}
	if err := quotaCommandValidation(in.Revision, in.IdempotencyKey, in.Reason, in.Decision == "reject"); err != nil {
		return nil, err
	}
	return db.quotaMutateRequest(ctx, by, org, id, "decide", in.IdempotencyKey, quotaFingerprint("decide", id, in), in.Revision, now, func(s *xorm.Session, a *monthlyAccess, r *QuotaApprovalRequest) (string, error) {
		if r.Status != "pending" || r.CurrentStep < 0 || r.CurrentStep >= len(r.Steps) {
			return "", monthlyError("quota_approval_not_pending", "status")
		}
		if err := quotaCurrentApplicant(s, r); err != nil {
			return "", err
		}
		step := &r.Steps[r.CurrentStep]
		delegation, err := quotaActingDelegation(s, by, r, *step, now)
		if err != nil {
			return "", err
		}
		e, err := quotaEvent(s, by, in.Decision, in.Reason, step.ID, now)
		if err != nil {
			return "", err
		}
		at := now.UTC()
		step.ActedBy = by.ID
		step.ActedName = e.ActorName
		step.DelegationID = delegation
		step.Reason = in.Reason
		step.DecidedAt = &at
		r.History = append(r.History, e)
		if in.Decision == "reject" {
			step.Status = "rejected"
			r.Status = "rejected"
			return "rejected", nil
		}
		step.Status = "approved"
		if r.CurrentStep+1 < len(r.Steps) {
			r.CurrentStep++
			r.Steps[r.CurrentStep].Status = "pending"
			return "pending", nil
		}
		if err = quotaExecuteApproved(s, by, r, now); err != nil {
			return "", err
		}
		return r.Status, nil
	})
}

// WithdrawQuotaApprovalRequest 只允许申请者撤回未生效申请；已经发放的额度不能通过撤回悄悄回滚。
func (db *DB) WithdrawQuotaApprovalRequest(ctx context.Context, by Actor, org, id string, in QuotaApprovalCommandInput, now time.Time) (*QuotaApprovalRequest, error) {
	if err := quotaCommandValidation(in.Revision, in.IdempotencyKey, in.Reason, true); err != nil {
		return nil, err
	}
	return db.quotaMutateRequest(ctx, by, org, id, "withdraw", in.IdempotencyKey, quotaFingerprint("withdraw", id, in), in.Revision, now, func(s *xorm.Session, a *monthlyAccess, r *QuotaApprovalRequest) (string, error) {
		if r.UserID != by.ID || !a.allows("quota.request", r.TeamID) {
			return "", monthlyError("monthly_forbidden", "quota.request")
		}
		if r.Status != "pending" && r.Status != "execution_failed" {
			return "", monthlyError("quota_approval_not_pending", "status")
		}
		e, err := quotaEvent(s, by, "withdraw", in.Reason, "", now)
		if err != nil {
			return "", err
		}
		r.History = append(r.History, e)
		r.Status = "withdrawn"
		r.FailureCode = ""
		return "withdrawn", nil
	})
}

// RetryQuotaApprovalRequest 仅最终节点本人/有效代理重试已批准但未写入的申请；重新检查完整审批链、周期和预算，不会跨期补发。
func (db *DB) RetryQuotaApprovalRequest(ctx context.Context, by Actor, org, id string, in QuotaApprovalCommandInput, now time.Time) (*QuotaApprovalRequest, error) {
	if err := quotaCommandValidation(in.Revision, in.IdempotencyKey, in.Reason, true); err != nil {
		return nil, err
	}
	return db.quotaMutateRequest(ctx, by, org, id, "retry", in.IdempotencyKey, quotaFingerprint("retry", id, in), in.Revision, now, func(s *xorm.Session, a *monthlyAccess, r *QuotaApprovalRequest) (string, error) {
		if r.Status != "execution_failed" || r.CurrentStep != len(r.Steps)-1 {
			return "", monthlyError("quota_approval_not_retryable", "status")
		}
		if _, err := quotaActingDelegation(s, by, r, r.Steps[r.CurrentStep], now); err != nil {
			return "", err
		}
		e, err := quotaEvent(s, by, "retry", in.Reason, "", now)
		if err != nil {
			return "", err
		}
		r.History = append(r.History, e)
		if err = quotaExecuteApproved(s, by, r, now); err != nil {
			return "", err
		}
		return r.Status, nil
	})
}

// ReassignQuotaApprovalRequest 让具有独立改派权限的人替换当前待办；不能改写已完成节点，原/新审批人和原因保留在历史。
func (db *DB) ReassignQuotaApprovalRequest(ctx context.Context, by Actor, org, id string, in QuotaApprovalReassignInput, now time.Time) (*QuotaApprovalRequest, error) {
	if err := quotaCommandValidation(in.Revision, in.IdempotencyKey, in.Reason, true); err != nil {
		return nil, err
	}
	if !quotaText(in.ApproverID, 128, true) {
		return nil, monthlyError("monthly_invalid", "approver_id")
	}
	return db.quotaMutateRequest(ctx, by, org, id, "reassign", in.IdempotencyKey, quotaFingerprint("reassign", id, in), in.Revision, now, func(s *xorm.Session, a *monthlyAccess, r *QuotaApprovalRequest) (string, error) {
		if !a.allows("quota.reassign", r.TeamID) {
			return "", monthlyError("monthly_forbidden", "quota.reassign")
		}
		if r.Status != "pending" || r.CurrentStep < 0 || r.CurrentStep >= len(r.Steps) {
			return "", monthlyError("quota_approval_not_pending", "status")
		}
		if err := quotaCurrentApplicant(s, r); err != nil {
			return "", err
		}
		if in.ApproverID == r.UserID {
			return "", monthlyError("quota_approval_self_review", "approver_id")
		}
		u, err := quotaReviewUser(s, org, in.ApproverID, r.TeamID)
		if err != nil {
			return "", err
		}
		step := &r.Steps[r.CurrentStep]
		if step.ApproverID == u.ID {
			return "", monthlyError("monthly_invalid", "approver_id")
		}
		e, err := quotaEvent(s, by, "reassign", in.Reason, step.ID, now)
		if err != nil {
			return "", err
		}
		e.FromUserID = step.ApproverID
		e.ToUserID = u.ID
		r.History = append(r.History, e)
		step.ApproverID = u.ID
		step.ApproverName = u.Name
		step.ApproverEmail = u.Email
		step.ApproverType = "user"
		return "reassigned", nil
	})
}

// quotaApprovedChain 校验每个已完成节点在执行时仍获授权；代理失效或原负责人撤权不会因为曾批准而永久放行。
func quotaApprovedChain(s *xorm.Session, r *QuotaApprovalRequest, now time.Time) error {
	for _, step := range r.Steps {
		if step.Status != "approved" || step.ActedBy == "" {
			return monthlyError("quota_approval_not_retryable", "steps")
		}
		if step.ActedBy == r.UserID {
			return monthlyError("quota_approval_self_review", "actor")
		}
		if err := quotaPrincipalValid(s, r, step); err != nil {
			return err
		}
		if _, err := quotaReviewUser(s, r.OrganizationID, step.ActedBy, r.TeamID); err != nil {
			return err
		}
		if step.ActedBy == step.ApproverID {
			if step.DelegationID != "" {
				return monthlyError("quota_approval_invalid_delegation", "delegation_id")
			}
			continue
		}
		// 重检当时实际使用的代理记录，不能因新增另一条重叠代理就误判原有效审批，也不能借新代理复活已过期的旧审批。
		var delegation QuotaDelegation
		found, err := s.ID(step.DelegationID).Get(&delegation)
		if err != nil {
			return err
		}
		if !found || delegation.OrganizationID != r.OrganizationID || !quotaDelegationMatches(delegation, step.ApproverID, step.ActedBy, r.TeamID, now) {
			return monthlyError("quota_approval_invalid_delegation", "delegation_id")
		}
	}
	return nil
}

// quotaExecutionReady 在最终写入前重新检查原周期、部门、个人版本及全部审批权限；手工调整后要求重新申请，禁止覆盖并发变更。
func quotaExecutionReady(s *xorm.Session, r *QuotaApprovalRequest, now time.Time) (*BudgetCyclePeriod, error) {
	if err := quotaCurrentApplicant(s, r); err != nil {
		return nil, err
	}
	if _, err := quotaActorAccess(s, Actor{ID: r.UserID, Kind: "session"}, r.OrganizationID, "quota.request", r.TeamID); err != nil {
		return nil, err
	}
	if err := quotaApprovedChain(s, r, now); err != nil {
		return nil, err
	}
	var p BudgetCyclePeriod
	ok, err := s.ID(r.PeriodID).Get(&p)
	if err != nil {
		return nil, err
	}
	if !ok || p.Status != "active" || now.Before(p.StartAt) || !now.Before(p.EndAt) {
		return nil, monthlyError("quota_approval_expired", "period_id")
	}
	if p.OrganizationID != r.OrganizationID || p.UserID != r.UserID || p.TeamID != r.TeamID || p.Revision != r.PeriodRevision || p.BaseBudget+p.Adjustment != r.OriginalBudget {
		return nil, monthlyError("quota_approval_stale", "period_revision")
	}
	var enrollment budgetCycleEnrollment
	ok, err = s.ID(r.UserID).Get(&enrollment)
	if err != nil {
		return nil, err
	}
	if !ok || enrollment.OrganizationID != r.OrganizationID {
		return nil, monthlyError("quota_approval_stale", "period_id")
	}
	var u User
	ok, err = s.ID(r.UserID).Get(&u)
	if err != nil {
		return nil, err
	}
	if !ok || u.MaxBudget == nil || *u.MaxBudget != r.OriginalBudget {
		return nil, monthlyError("quota_approval_stale", "max_budget")
	}
	return &p, nil
}

// quotaExecuteApproved 使用保存点隔离预期的额度不足；批准事实和失败状态仍可提交，但任何部分额度写入都回滚。
// 底层数据库异常直接让整个命令回滚，调用者可凭同幂等键重试，避免把不确定提交当作已生效。
func quotaExecuteApproved(s *xorm.Session, by Actor, r *QuotaApprovalRequest, now time.Time) error {
	p, err := quotaExecutionReady(s, r, now)
	if err != nil {
		var e *MonthlyError
		if errors.As(err, &e) {
			r.Status = "execution_failed"
			r.FailureCode = e.Code
			return nil
		}
		return err
	}
	if _, err = s.Exec("SAVEPOINT quota_approval_apply"); err != nil {
		return err
	}
	in := BudgetCycleAdjustmentInput{Amount: r.TargetBudget - r.OriginalBudget, Reason: r.Reason, IdempotencyKey: "quota-approval:" + r.ID, Revision: r.PeriodRevision}
	err = applyBudgetCycleAdjustment(s, by, r.OrganizationID, p, in, now)
	if err != nil {
		if _, rollbackErr := s.Exec("ROLLBACK TO SAVEPOINT quota_approval_apply"); rollbackErr != nil {
			return rollbackErr
		}
		if _, releaseErr := s.Exec("RELEASE SAVEPOINT quota_approval_apply"); releaseErr != nil {
			return releaseErr
		}
		var e *MonthlyError
		if errors.As(err, &e) {
			r.Status = "execution_failed"
			r.FailureCode = e.Code
			return nil
		}
		return err
	}
	if _, err = s.Exec("RELEASE SAVEPOINT quota_approval_apply"); err != nil {
		return err
	}
	r.Status = "applied"
	r.FailureCode = ""
	e, err := quotaEvent(s, by, "applied", "", "", now)
	if err != nil {
		return err
	}
	r.History = append(r.History, e)
	return nil
}
