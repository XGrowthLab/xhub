package iam

import (
	"errors"

	"xorm.io/xorm"
)

// ReviewPathProblems 只供申请预览和提交错误使用。保留实际命中的模板名及所有未通过的节点，不含内部编号或授权记录。
type ReviewPathProblems struct {
	FlowName string              `json:"flow_name"`
	Steps    []ReviewStepProblem `json:"steps"`
}

// ReviewStepProblem 以模板原顺序从 1 开始编号。人数不符时 Matched 是按来源匹配并排除不可自审者后的人数，
// 不代表均有审批权。人数符合要求时，Invalid 逐人说明不能审批的原因。
type ReviewStepProblem struct {
	Step         int               `json:"step"`
	Name         string            `json:"name"`
	Mode         string            `json:"mode"`
	Source       string            `json:"source"`
	Matched      int               `json:"matched"`
	ExcludedSelf bool              `json:"excluded_self,omitempty"`
	Invalid      []ReviewerProblem `json:"invalid,omitempty"`
}

// ReviewerProblem 按节点内的配置顺序或动态匹配顺序定位席位。只有当前组织内活跃人员可显示姓名。
type ReviewerProblem struct {
	Position int    `json:"position"`
	Name     string `json:"name,omitempty"`
	Reason   string `json:"reason"`
}

// reviewCandidates 为 resolveSteps 复制指定人员，或按团队和组织实时查找负责人。
// 输入当前事务、申请、模板节点和自审资格，返回名单与匹配信息，查询失败原样上抛。只排除不允许自审的动态席位，
// 明确指定的本人留给逐人检查报错，不能擅自更换或减少会签人员。
func reviewCandidates(s *xorm.Session, t *CycleTicket, node StudioStep, self bool) (StudioStep, ReviewStepProblem, error) {
	problem := ReviewStepProblem{Name: node.Name, Mode: node.Mode, Source: "named"}
	var ids []string
	switch {
	case node.OrgAdmin:
		problem.Source = "org_admin"
		if err := s.Table(new(OrganizationMembership)).Cols("user_id").Where("organization_id=? AND role=?", t.Org, OrgAdmin).Asc("user_id").Find(&ids); err != nil {
			return node, problem, err
		}
	case node.Lead:
		problem.Source = "lead"
		if err := s.Table(new(TeamMembership)).Cols("user_id").Where("team_id=? AND role=?", t.Team, TeamAdmin).Asc("user_id").Find(&ids); err != nil {
			return node, problem, err
		}
	}
	for _, id := range ids {
		if id == t.Requester && !self {
			problem.ExcludedSelf = true
			continue
		}
		node.Reviewers = append(node.Reviewers, id)
	}
	problem.Matched = len(node.Reviewers)
	return node, problem, nil
}

// reviewGrant 表示仅用于说明审批失败的角色绑定。不传给前端，授权结果仍以 quotaReviewUser 为准。
type reviewGrant struct {
	Grants  []MonthlyGrant `xorm:"json 'grants'"`
	Expired bool           `xorm:"'expired'"`
}

// reviewGrantReason 在当前团队审批权已被拒绝时定位原因。输入同一组织内该人的全部角色绑定及目标团队，返回稳定原因码。
// 仅当过期授权曾覆盖本团队时才报告到期，其他动作或其他团队的过期角色不作依据。本函数不授予任何权限。
func reviewGrantReason(roles []reviewGrant, team string) string {
	reason := "missing_permission"
	for _, r := range roles {
		a := monthlyAccess{Grants: r.Grants}
		if r.Expired {
			if a.allows("quota.review", team) {
				return "expired"
			}
			continue
		}
		if _, ids := a.scope("quota.review"); len(ids) > 0 {
			reason = "outside_scope"
		}
	}
	return reason
}

// reviewDenial 仅解释 quotaReviewUser 对指定组织、团队和审批人的拒绝，不另建授权逻辑。
// 返回面向申请人的原因码或原始系统错误。外部及不存在的账号统一按非本组织成员处理，避免探测其他组织的账号。
func reviewDenial(s *xorm.Session, t *CycleTicket, id string, err error) (string, error) {
	var denial *MonthlyError
	if !errors.As(err, &denial) || denial.Code != "monthly_forbidden" {
		return "", err
	}
	switch denial.Field {
	case "actor", "approver_id":
		var member bool
		_, queryErr := s.SQL("SELECT EXISTS(SELECT 1 FROM users u WHERE u.id=? AND "+workflowMember+")", id, t.Org, t.Org, StatusActive).Get(&member)
		if queryErr != nil {
			return "", queryErr
		}
		if member {
			return "inactive", nil
		}
		return "not_member", nil
	case "organization_id":
		return "not_member", nil
	case "quota.review":
		// 与 monthlyAccessFor 一样采用事务内数据库时间，区分角色或个人授权到期与从未获得本团队审批权。
		var roles []reviewGrant
		if queryErr := s.SQL(`SELECT r.grants, (COALESCE(a.expires_at <= now(), false) OR COALESCE(r.expires_at <= now(), false)) AS expired
			FROM monthly_roles r JOIN monthly_role_assignments a ON a.role_id=r.id
			WHERE a.user_id=? AND r.organization_id=?`, id, t.Org).Find(&roles); queryErr != nil {
			return "", queryErr
		}
		return reviewGrantReason(roles, t.Team), nil
	}
	return "", err
}

// reviewPathError 为已通过申请权限校验的路径补充可见姓名，并按首个失效席位保留原错误码。
// 参数为当前事务、组织、已解析节点与有序诊断，返回仅含安全字段的业务错误。姓名查询失败则返回原始错误。
func reviewPathError(s *xorm.Session, org string, steps []StudioStep, problems *ReviewPathProblems) error {
	// 只查询失效的席位，人数不符时无需展开整个组织的管理员名册。
	failed := map[string]bool{}
	for _, issue := range problems.Steps {
		for _, person := range issue.Invalid {
			failed[steps[issue.Step-1].Reviewers[person.Position-1]] = true
		}
	}
	names, err := workflowUserNames(s, org, failed)
	if err != nil {
		return err
	}
	for _, issue := range problems.Steps {
		for j, person := range issue.Invalid {
			id := steps[issue.Step-1].Reviewers[person.Position-1]
			issue.Invalid[j].Name = names[id]
		}
	}
	code := "quota_approval_no_approver"
	if first := problems.Steps[0].Invalid; len(first) > 0 && first[0].Reason == "self" {
		code = "quota_approval_self_review"
	}
	return &MonthlyError{Code: code, Field: "reviewers", ReviewPath: problems}
}
