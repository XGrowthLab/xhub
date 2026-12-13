package iam

import (
	"context"
	"errors"
	"slices"
	"time"

	"xorm.io/xorm"
)

// quotaActorAccess 在每次读写实时校验组织成员、状态和单一动作范围；不缓存角色权限，也不交叉拼接范围。
func quotaActorAccess(s *xorm.Session, by Actor, org, action, team string) (*monthlyAccess, error) {
	a, err := monthlyAccessFor(s, by, org)
	if err != nil {
		return nil, err
	}
	if action != "" && !a.allows(action, team) {
		return nil, monthlyError("monthly_forbidden", action)
	}
	return a, nil
}

// quotaReviewUser 确认具体审批人仍有效且拥有目标团队审批权；返回最小身份供快照，不授予预算直接编辑权限。
func quotaReviewUser(s *xorm.Session, org, user, team string) (*User, error) {
	if _, err := quotaActorAccess(s, Actor{ID: user, Kind: "session"}, org, "quota.review", team); err != nil {
		return nil, err
	}
	var u User
	ok, err := s.ID(user).Get(&u)
	if err != nil {
		return nil, err
	}
	if !ok || !u.Active() {
		return nil, monthlyError("monthly_forbidden", "approver_id")
	}
	return &u, nil
}

// quotaPrincipalValid 重新校验节点绑定身份；团队管理员类型还要求原负责人仍担任此团队管理员，不能把快照当永久授权。
func quotaPrincipalValid(s *xorm.Session, r *QuotaApprovalRequest, step QuotaApprovalResolvedStep) error {
	if step.ApproverID == r.UserID {
		return monthlyError("quota_approval_self_review", "approver_id")
	}
	if _, err := quotaReviewUser(s, r.OrganizationID, step.ApproverID, r.TeamID); err != nil {
		return err
	}
	if step.ApproverType == "team_admin" {
		ok, err := s.Where("team_id=? AND user_id=? AND role=?", r.TeamID, step.ApproverID, TeamAdmin).Exist(new(TeamMembership))
		if err != nil {
			return err
		}
		if !ok {
			return monthlyError("monthly_forbidden", "approver_id")
		}
	}
	return nil
}

// quotaDelegationMatches 检查单条代理的时限、人员与团队范围；半开时间区间确保到期瞬间停止，不支持代理链。
func quotaDelegationMatches(d QuotaDelegation, principal, delegate, team string, now time.Time) bool {
	return d.Enabled && d.PrincipalID == principal && d.DelegateID == delegate && !now.Before(d.StartsAt) && now.Before(d.EndsAt) && (len(d.TeamIDs) == 0 || slices.Contains(d.TeamIDs, team))
}

// quotaActingDelegation 验证当前操作者确为节点本人或有效直接代理，返回代理记录 ID；管理员也不能跳过节点匹配。
func quotaActingDelegation(s *xorm.Session, by Actor, r *QuotaApprovalRequest, step QuotaApprovalResolvedStep, now time.Time) (string, error) {
	if by.ID == r.UserID {
		return "", monthlyError("quota_approval_self_review", "actor")
	}
	if err := quotaPrincipalValid(s, r, step); err != nil {
		return "", err
	}
	if _, err := quotaReviewUser(s, r.OrganizationID, by.ID, r.TeamID); err != nil {
		return "", err
	}
	if by.ID == step.ApproverID {
		return "", nil
	}
	rows := []QuotaDelegation{}
	if err := s.Where("organization_id=? AND principal_id=? AND delegate_id=? AND enabled=?", r.OrganizationID, step.ApproverID, by.ID, true).Asc("id").Find(&rows); err != nil {
		return "", err
	}
	for _, d := range rows {
		if quotaDelegationMatches(d, step.ApproverID, by.ID, r.TeamID, now) {
			return d.ID, nil
		}
	}
	return "", monthlyError("monthly_forbidden", "approval_node")
}

// quotaCurrentApplicant 校验申请者当前部门仍与周期快照相同；跨部门申请不自动转移审批范围和额度。
func quotaCurrentApplicant(s *xorm.Session, r *QuotaApprovalRequest) error {
	_, team, err := budgetCycleUserTeam(s, r.UserID, r.OrganizationID)
	if err != nil {
		return err
	}
	if team.ID != r.TeamID {
		return monthlyError("quota_approval_stale", "team_id")
	}
	return nil
}

// quotaVisible 判断最小读权限：本人、具备原/当前团队管理范围者、当前仍有效的节点人或代理；撤权立即生效。
func quotaVisible(s *xorm.Session, by Actor, a *monthlyAccess, r *QuotaApprovalRequest, now time.Time) (bool, error) {
	if by.ID == r.UserID {
		return true, nil
	}
	_, team, err := budgetCycleUserTeam(s, r.UserID, r.OrganizationID)
	if err != nil {
		var business *MonthlyError
		if !errors.As(err, &business) {
			return false, err
		}
		return a.Admin, nil
	}
	if a.allows("quota.reassign", r.TeamID) && a.allows("quota.reassign", team.ID) {
		return true, nil
	}
	if team.ID != r.TeamID {
		return false, nil
	}
	for _, step := range r.Steps {
		if _, err := quotaActingDelegation(s, by, r, step, now); err == nil {
			return true, nil
		} else {
			var business *MonthlyError
			if !errors.As(err, &business) {
				return false, err
			}
		}
	}
	return false, nil
}

// quotaDecorateRequest 计算当前展示状态与可执行按钮，不改写历史；已到期申请即使后台未扫描也不展示批准按钮。
func quotaDecorateRequest(s *xorm.Session, by Actor, a *monthlyAccess, r *QuotaApprovalRequest, now time.Time) error {
	r.Permissions = []string{}
	if (r.Status == "pending" || r.Status == "execution_failed") && !now.Before(r.PeriodEnd) {
		r.Status = "expired"
		r.FailureCode = "quota_approval_expired"
	}
	if r.Status != "pending" && r.Status != "execution_failed" {
		return nil
	}
	if by.ID == r.UserID && a.allows("quota.request", r.TeamID) {
		r.Permissions = append(r.Permissions, "withdraw")
	}
	if err := quotaCurrentApplicant(s, r); err != nil {
		var business *MonthlyError
		if !errors.As(err, &business) {
			return err
		}
		r.FailureCode = business.Code
		return nil
	}
	if r.Status == "pending" && a.allows("quota.reassign", r.TeamID) {
		r.Permissions = append(r.Permissions, "reassign")
	}
	if r.CurrentStep < 0 || r.CurrentStep >= len(r.Steps) {
		return monthlyError("quota_approval_conflict", "current_step")
	}
	if r.Status == "pending" {
		if err := quotaPrincipalValid(s, r, r.Steps[r.CurrentStep]); err != nil {
			var business *MonthlyError
			if !errors.As(err, &business) {
				return err
			}
			r.FailureCode = "quota_approval_no_approver"
			return nil
		}
	}
	_, err := quotaActingDelegation(s, by, r, r.Steps[r.CurrentStep], now)
	if err == nil {
		if r.Status == "pending" {
			r.Permissions = append(r.Permissions, "approve", "reject")
		} else {
			r.Permissions = append(r.Permissions, "retry")
		}
	} else {
		var business *MonthlyError
		if !errors.As(err, &business) {
			return err
		}
	}
	return nil
}

// GetQuotaApprovalContext 返回当前组织的入口能力和最小候选；规则只向流程配置者返回，员工只看到本人当前周期。
func (db *DB) GetQuotaApprovalContext(ctx context.Context, by Actor, org string, now time.Time) (*QuotaApprovalContext, error) {
	s := db.session(ctx)
	defer s.Close()
	a, err := quotaActorAccess(s, by, org, "", "")
	if err != nil {
		return nil, err
	}
	p, err := quotaReadPolicy(s, org)
	if err != nil {
		return nil, err
	}
	out := &QuotaApprovalContext{Enabled: p.Enabled, CanConfigure: a.allows("quota.configure", ""), Permissions: a.Grants, Members: []MonthlyMember{}, Teams: []MonthlyTeam{}, Periods: []BudgetCyclePeriod{}}
	// 首期尚未开放时只返回登录者本人的排期，不泄露其他人的周期设置。
	var enrollment budgetCycleEnrollment
	ok, err := s.ID(by.ID).Get(&enrollment)
	if err != nil {
		return nil, err
	}
	if ok && enrollment.Status == "managed" && enrollment.OrganizationID == org && now.Before(enrollment.StartsAt) {
		out.StartsAt = &enrollment.StartsAt
	}
	allD, idsD := a.scope("quota.delegate")
	allR, idsR := a.scope("quota.reassign")
	out.CanDelegate = allD || len(idsD) > 0
	out.CanReassign = allR || len(idsR) > 0
	if out.CanConfigure {
		out.Policy = p
	}
	if err = s.Where("organization_id=? AND user_id=? AND status=? AND start_at<=? AND end_at>?", org, by.ID, "active", now, now).Find(&out.Periods); err != nil {
		return nil, err
	}
	for i := range out.Periods {
		out.Periods[i].TotalBudget = out.Periods[i].BaseBudget + out.Periods[i].Adjustment
		if a.allows("quota.request", out.Periods[i].TeamID) && p.Enabled {
			current := &QuotaApprovalRequest{OrganizationID: org, UserID: by.ID, TeamID: out.Periods[i].TeamID}
			if err := quotaCurrentApplicant(s, current); err == nil {
				out.CanRequest = true
			} else {
				var business *MonthlyError
				if !errors.As(err, &business) {
					return nil, err
				}
			}
		}
	}
	if err = budgetCycleUsage(s, out.Periods); err != nil {
		return nil, err
	}
	if out.CanConfigure || out.CanDelegate || out.CanReassign {
		ids := append(slices.Clone(idsD), idsR...)
		all := out.CanConfigure || allD || allR
		q := s.Where("organization_id=? AND status=?", org, StatusActive)
		if !all {
			q.In("id", ids)
		}
		var teams []Team
		if err = q.Asc("name").Find(&teams); err != nil {
			return nil, err
		}
		for _, t := range teams {
			out.Teams = append(out.Teams, MonthlyTeam{ID: t.ID, Name: t.Name})
		}
		if all {
			ids = nil
		}
		members, err := monthlyMembers(s, org, ids, nil)
		if err != nil {
			return nil, err
		}
		out.Members = members
	}
	return out, nil
}
