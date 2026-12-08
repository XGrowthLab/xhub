package iam

import (
	"context"
	"slices"
	"time"

	"xorm.io/xorm"
)

// quotaReadPolicy 返回持久规则或默认关闭的零版本；只读取，无自动迁移或发额副作用。
func quotaReadPolicy(s *xorm.Session, org string) (*QuotaApprovalPolicy, error) {
	p := &QuotaApprovalPolicy{OrganizationID: org, Steps: []QuotaApprovalStepRule{}}
	_, err := s.ID(org).Get(p)
	return p, err
}

// SaveQuotaApprovalPolicy 完整替换组织流程并递增版本；只接受全组织配置权限，旧申请继续使用已冻结的节点。
func (db *DB) SaveQuotaApprovalPolicy(ctx context.Context, by Actor, org string, in QuotaApprovalPolicyInput, now time.Time) (*QuotaApprovalPolicy, error) {
	in, err := normalizeQuotaApprovalPolicy(in)
	if err != nil {
		return nil, err
	}
	var out *QuotaApprovalPolicy
	err = db.tx(ctx, func(s *xorm.Session) error {
		if _, err := quotaActorAccess(s, by, org, "quota.configure", ""); err != nil {
			return err
		}
		p, err := quotaReadPolicy(s, org)
		if err != nil {
			return err
		}
		if p.Revision != in.Revision {
			return monthlyError("quota_approval_conflict", "revision")
		}
		for _, step := range in.Steps {
			if in.Enabled && step.ApproverType == "user" {
				a, err := quotaActorAccess(s, Actor{ID: step.ApproverID, Kind: "session"}, org, "", "")
				if err != nil {
					return monthlyError("quota_approval_no_approver", "steps.approver_id")
				}
				all, ids := a.scope("quota.review")
				if !all && len(ids) == 0 {
					return monthlyError("quota_approval_no_approver", "steps.approver_id")
				}
			}
		}
		out = &QuotaApprovalPolicy{OrganizationID: org, Enabled: in.Enabled, NotificationsEnabled: in.NotificationsEnabled, Revision: p.Revision + 1, Steps: in.Steps, UpdatedAt: now.UTC()}
		if p.Revision == 0 {
			_, err = s.Insert(out)
		} else {
			_, err = s.ID(org).AllCols().Update(out)
		}
		if err != nil {
			return err
		}
		return writeAudit(s, by, Audit{Action: "quota_approval.policy", ObjectType: "organization", ObjectID: org, Detail: map[string]any{"revision": out.Revision, "enabled": out.Enabled, "notifications_enabled": out.NotificationsEnabled}})
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// quotaCoversTeams 检查单一动作完整覆盖代理作用域；空团队名单明确代表整组织，不能由局部授权提升得到。
func quotaCoversTeams(a *monthlyAccess, action string, ids []string) bool {
	if len(ids) == 0 {
		return a.allows(action, "")
	}
	for _, id := range ids {
		if !a.allows(action, id) {
			return false
		}
	}
	return true
}

// quotaDelegationNames 为已获授权代理记录补充当前最小显示信息；不存在用户保留 ID，前端明确展示缺失而非猜测。
func quotaDelegationNames(s *xorm.Session, d *QuotaDelegation) error {
	for _, x := range []struct {
		id          string
		name, email *string
	}{{d.PrincipalID, &d.PrincipalName, &d.PrincipalEmail}, {d.DelegateID, &d.DelegateName, &d.DelegateEmail}} {
		var u User
		_, err := s.ID(x.id).Get(&u)
		if err != nil {
			return err
		}
		*x.name = u.Name
		*x.email = u.Email
	}
	return nil
}

// ListQuotaDelegations 按代理配置动作的完整范围读取；仅当事人可额外只读自己的代理，防止横向暴露其他部门人员。
func (db *DB) ListQuotaDelegations(ctx context.Context, by Actor, org string, now time.Time) ([]QuotaDelegation, error) {
	s := db.session(ctx)
	defer s.Close()
	a, err := quotaActorAccess(s, by, org, "", "")
	if err != nil {
		return nil, err
	}
	rows := []QuotaDelegation{}
	if err = s.Where("organization_id=?", org).Desc("updated_at").Limit(1001).Find(&rows); err != nil {
		return nil, err
	}
	if len(rows) > 1000 {
		return nil, monthlyError("monthly_participant_limit", "delegations")
	}
	out := []QuotaDelegation{}
	for _, d := range rows {
		if quotaCoversTeams(a, "quota.delegate", d.TeamIDs) || by.ID == d.PrincipalID || by.ID == d.DelegateID {
			if err = quotaDelegationNames(s, &d); err != nil {
				return nil, err
			}
			out = append(out, d)
		}
	}
	return out, nil
}

// SaveQuotaDelegation 新建或关闭有有效期的直接代理；同时检查新旧范围，修改和审计原子提交，历史办理记录不删除。
func (db *DB) SaveQuotaDelegation(ctx context.Context, by Actor, org, id string, in QuotaDelegationInput, now time.Time) (*QuotaDelegation, error) {
	if in.Revision < 0 || !quotaText(in.PrincipalID, 128, true) || !quotaText(in.DelegateID, 128, true) || in.PrincipalID == in.DelegateID || in.StartsAt.IsZero() || !in.EndsAt.After(in.StartsAt) || in.EndsAt.Sub(in.StartsAt) > 366*24*time.Hour || len(in.TeamIDs) > 1000 {
		return nil, monthlyError("quota_approval_invalid_delegation", "delegation")
	}
	if in.Enabled && !now.Before(in.EndsAt) {
		return nil, monthlyError("quota_approval_invalid_delegation", "ends_at")
	}
	in.TeamIDs = slices.Clone(in.TeamIDs)
	if in.TeamIDs == nil {
		in.TeamIDs = []string{}
	}
	slices.Sort(in.TeamIDs)
	for i, v := range in.TeamIDs {
		if v == "" || (i > 0 && in.TeamIDs[i-1] == v) {
			return nil, monthlyError("monthly_invalid", "team_ids")
		}
	}
	var out *QuotaDelegation
	err := db.tx(ctx, func(s *xorm.Session) error {
		a, err := quotaActorAccess(s, by, org, "", "")
		if err != nil {
			return err
		}
		if !quotaCoversTeams(a, "quota.delegate", in.TeamIDs) {
			return monthlyError("monthly_forbidden", "quota.delegate")
		}
		var old QuotaDelegation
		if id != "" {
			ok, err := s.ID(id).Get(&old)
			if err != nil {
				return err
			}
			if !ok || old.OrganizationID != org {
				return monthlyError("monthly_not_found", "delegation_id")
			}
			if !quotaCoversTeams(a, "quota.delegate", old.TeamIDs) {
				return monthlyError("monthly_forbidden", "quota.delegate")
			}
		}
		if old.Revision != in.Revision {
			return monthlyError("quota_approval_conflict", "revision")
		}
		// 停用已有代理必须保留原人员与范围；负责人离职或团队停用不应阻止撤销，但不能借停用偷换目标。
		if !in.Enabled && old.Revision > 0 {
			if in.PrincipalID != old.PrincipalID || in.DelegateID != old.DelegateID || !slices.Equal(in.TeamIDs, old.TeamIDs) || !in.StartsAt.Equal(old.StartsAt) || !in.EndsAt.Equal(old.EndsAt) {
				return monthlyError("quota_approval_invalid_delegation", "disabled_target")
			}
		} else {
			if err = validateMonthlyTeams(s, org, in.TeamIDs); err != nil {
				return err
			}
		}
		if in.Enabled || old.Revision == 0 {
			for _, person := range []string{in.PrincipalID, in.DelegateID} {
				personAccess, err := quotaActorAccess(s, Actor{ID: person, Kind: "session"}, org, "", "")
				if err != nil {
					return monthlyError("quota_approval_invalid_delegation", "principal_id")
				}
				if !quotaCoversTeams(personAccess, "quota.review", in.TeamIDs) {
					return monthlyError("quota_approval_invalid_delegation", "quota.review")
				}
			}
		}
		if id == "" {
			id = newID()
		}
		out = &QuotaDelegation{ID: id, OrganizationID: org, PrincipalID: in.PrincipalID, DelegateID: in.DelegateID, TeamIDs: in.TeamIDs, StartsAt: in.StartsAt.UTC(), EndsAt: in.EndsAt.UTC(), Enabled: in.Enabled, Revision: in.Revision + 1, UpdatedAt: now.UTC()}
		if old.Revision == 0 {
			_, err = s.Insert(out)
		} else {
			_, err = s.ID(id).AllCols().Update(out)
		}
		if err != nil {
			return err
		}
		if err = quotaDelegationNames(s, out); err != nil {
			return err
		}
		return writeAudit(s, by, Audit{Action: "quota_approval.delegate", ObjectType: "quota_delegation", ObjectID: id, Detail: map[string]any{"organization_id": org, "revision": out.Revision, "enabled": out.Enabled, "principal_id": out.PrincipalID, "delegate_id": out.DelegateID, "team_ids": out.TeamIDs, "starts_at": out.StartsAt, "ends_at": out.EndsAt}})
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}
