package iam

import (
	"errors"
	"slices"
	"time"
	"xorm.io/xorm"
)

// StudioStep 为可复用节点，使用时解析负责人，提交后冻结人员、投票条件和抄送时机。
type StudioStep struct {
	Name          string   `json:"name"`
	Mode          string   `json:"mode"`
	Reviewers     []string `json:"reviewers"`
	Lead          bool     `json:"lead"`
	CC            []string `json:"cc"`
	Notify        string   `json:"notify"`
	Threshold     float64  `json:"threshold"`
	Reimbursement bool     `json:"reimbursement"`
}
type StudioVote struct {
	Principal  string    `json:"principal"`
	By         string    `json:"by"`
	Delegation string    `json:"delegation,omitempty"`
	Action     string    `json:"action"`
	Step       int       `json:"step"`
	Reason     string    `json:"reason"`
	At         time.Time `json:"at"`
}
type TicketBody struct {
	Rows         []string     `json:"rows,omitempty"`
	Title        string       `json:"title,omitempty"`
	Size         int          `json:"size,omitempty"`
	Template     string       `json:"template"`
	TemplateName string       `json:"template_name"`
	Version      int64        `json:"version"`
	Steps        []StudioStep `json:"steps,omitempty"`
	Index        int          `json:"index"`
	Votes        []StudioVote `json:"votes,omitempty"`
	Reason       string       `json:"reason,omitempty"`
	Original     string       `json:"original,omitempty"`
	Target       string       `json:"target,omitempty"`
	Applicant    string       `json:"applicant"`
	Old          float64      `json:"old"`
	Delta        float64      `json:"delta"`
	Accepted     float64      `json:"accepted"`
	Failure      string       `json:"failure,omitempty"`
	Until        time.Time    `json:"until"`
	Digest       string       `json:"digest,omitempty"`
}
type CycleTicket struct {
	ID        string     `xorm:"pk 'id'" json:"id"`
	Org       string     `json:"-"`
	Requester string     `json:"requester"`
	Team      string     `json:"team"`
	Kind      string     `json:"kind"`
	FormID    string     `xorm:"'form_id'" json:"form"`
	State     string     `json:"state"`
	Revision  int64      `json:"revision"`
	StartAt   time.Time  `xorm:"'start_at'" json:"start"`
	EndAt     time.Time  `xorm:"'end_at'" json:"end"`
	CreatedAt time.Time  `xorm:"'created_at'" json:"created_at"`
	Payload   TicketBody `xorm:"json" json:"payload"`
	CanVote   bool       `xorm:"-" json:"can_vote"`
	CanManage bool       `xorm:"-" json:"can_manage"`
	Copied    bool       `xorm:"-" json:"copied"`
	Mine      bool       `xorm:"-" json:"mine"`
}

// TableName 返回固定表名，不依赖租户输入。
func (CycleTicket) TableName() string { return "cycle_tickets" }

// validStudioSteps 校验节点与人数，拒绝重复人员、空节点及非法条件，防止少配审批人时静默放行。
func validStudioSteps(steps []StudioStep) error {
	if len(steps) == 0 || len(steps) > 12 {
		return monthlyError("monthly_invalid", "steps")
	}
	for _, step := range steps {
		if !quotaText(step.Name, 80, true) || !budgetCycleAmount(step.Threshold) || !slices.Contains([]string{"single", "all", "any"}, step.Mode) || !slices.Contains([]string{"", "enter", "submit", "finish"}, step.Notify) {
			return monthlyError("monthly_invalid", "steps")
		}
		if _, err := monthlyIDs(step.Reviewers, 20, "reviewers"); err != nil {
			return err
		}
		if _, err := monthlyIDs(step.CC, 30, "cc"); err != nil {
			return err
		}
		n := len(step.Reviewers)
		if (step.Lead && n != 0) || (!step.Lead && ((step.Mode == "single" && n != 1) || (step.Mode != "single" && n < 2))) {
			return monthlyError("monthly_invalid", "reviewers")
		}
	}
	return nil
}

// resolveFlow 按表单、团队、组织顺序获取同一触发动作的唯一模板，无匹配时禁止自动通过。
func resolveFlow(s *xorm.Session, org, kind, form, team string) (CycleTemplate, error) {
	var t CycleTemplate
	for _, scope := range []string{"form:" + form, "team:" + team, "org"} {
		var link CycleLink
		ok, err := s.Where("org=? AND scope=? AND trigger_name=?", org, scope, kind).Get(&link)
		if err != nil {
			return t, err
		}
		if !ok {
			continue
		}
		ok, err = s.Where("org=? AND kind='flow' AND id=?", org, link.TemplateID).Get(&t)
		if err != nil {
			return t, err
		}
		if !ok {
			return t, monthlyError("quota_approval_disabled", "template")
		}
		return t, nil
	}
	return t, nil
}

// resolveSteps 解析条件、去除自审并验证目标团队的审批权。人数不符时要求重新配置，避免会签降级成单签。
func resolveSteps(s *xorm.Session, t *CycleTicket, flow CycleTemplate, reimburse bool) error {
	b := &t.Payload
	if flow.ID == "" {
		return monthlyError("quota_approval_disabled", "template")
	}
	b.Template = flow.ID
	b.TemplateName = flow.Name
	b.Version = flow.Version
	for _, step := range flow.Spec.Steps {
		if (step.Threshold > 0 && b.Delta < step.Threshold) || (step.Reimbursement && !reimburse) {
			continue
		}
		if step.Lead {
			var leads []TeamMembership
			if err := s.Where("team_id=? AND role=?", t.Team, TeamAdmin).Asc("user_id").Find(&leads); err != nil {
				return err
			}
			for _, m := range leads {
				if m.UserID != t.Requester {
					step.Reviewers = append(step.Reviewers, m.UserID)
				}
			}
		}
		if len(step.Reviewers) == 0 || (step.Mode == "single" && len(step.Reviewers) != 1) {
			return monthlyError("quota_approval_no_approver", "reviewers")
		}
		for _, id := range step.Reviewers {
			if id == t.Requester {
				return monthlyError("quota_approval_self_review", "reviewers")
			}
			if _, err := quotaReviewUser(s, t.Org, id, t.Team); err != nil {
				return monthlyError("quota_approval_no_approver", "reviewers")
			}
		}
		for _, id := range step.CC {
			if _, err := monthlyAccessFor(s, Actor{ID: id, Kind: "session"}, t.Org); err != nil {
				return monthlyError("monthly_invalid", "cc")
			}
		}
		b.Steps = append(b.Steps, step)
	}
	if len(b.Steps) == 0 {
		return monthlyError("quota_approval_no_approver", "steps")
	}
	return nil
}

// stepResult 汇总当前节点，或签全拒绝才驳回，会签遇拒绝即退回；已结束的其他待办自动不可写。
func stepResult(b TicketBody) string {
	st := b.Steps[b.Index]
	yes, no := 0, 0
	for _, v := range b.Votes {
		if v.Step == b.Index {
			if v.Action == "approve" {
				yes++
			} else if v.Action == "reject" {
				no++
			}
		}
	}
	if st.Mode == "any" {
		if yes > 0 {
			return "approve"
		}
		if no == len(st.Reviewers) {
			return "reject"
		}
	} else {
		if no > 0 {
			return "reject"
		}
		if yes == len(st.Reviewers) {
			return "approve"
		}
	}
	return "pending"
}

// ticketVoter 校验节点本人或单层代理，禁止同一实际操作者替多人完成会签。返回名义审批人和代理凭据。
func ticketVoter(s *xorm.Session, a *monthlyAccess, t *CycleTicket, now time.Time) (string, string, error) {
	b := t.Payload
	if t.State != "pending" || t.Requester == a.UserID || !a.allows("quota.review", t.Team) || b.Index >= len(b.Steps) {
		return "", "", nil
	}
	acted := map[string]bool{}
	for _, v := range b.Votes {
		if v.Step == b.Index && v.Action != "reassign" {
			if v.By == a.UserID {
				return "", "", nil
			}
			acted[v.Principal] = true
		}
	}
	st := b.Steps[b.Index]
	for _, id := range st.Reviewers {
		if acted[id] {
			continue
		}
		step := QuotaApprovalResolvedStep{ApproverID: id, ApproverType: "user"}
		if st.Lead {
			step.ApproverType = "team_admin"
		}
		delegate, err := quotaActingDelegation(s, Actor{Kind: "session", ID: a.UserID}, &QuotaApprovalRequest{OrganizationID: t.Org, UserID: t.Requester, TeamID: t.Team}, step, now)
		if err == nil {
			return id, delegate, nil
		}
		var domain *MonthlyError
		if !errors.As(err, &domain) {
			return "", "", err
		}
	}
	return "", "", nil
}

// ticketVisible 根据节点到达时间计算站内抄送。只被抄送的人只读摘要，不获得理由、人员、补录或导出权。
func ticketVisible(s *xorm.Session, a *monthlyAccess, t *CycleTicket, now time.Time) (bool, error) {
	b := &t.Payload
	if !now.Before(t.EndAt) && (t.State == "pending" || t.State == "failed") {
		t.State = "expired"
	}
	t.Mine = t.Requester == a.UserID
	t.CanManage = a.allows("quota.reassign", t.Team)
	reviewer := false
	for i, node := range b.Steps {
		if i <= b.Index && slices.Contains(node.Reviewers, a.UserID) && a.allows("quota.review", t.Team) {
			reviewer = true
		}
		if slices.Contains(node.CC, a.UserID) && (node.Notify == "submit" || (node.Notify == "finish" && t.State != "pending" && t.State != "failed") || ((node.Notify == "enter" || node.Notify == "") && i <= b.Index)) {
			t.Copied = true
		}
	}
	id, _, err := ticketVoter(s, a, t, now)
	if err != nil {
		return false, err
	}
	t.CanVote = id != ""
	if t.CanManage || t.Mine || reviewer || t.CanVote {
		b.Rows = nil
		return true, nil
	}
	if t.Copied {
		b.Votes = nil
		b.Steps = nil
		b.Reason = ""
		b.Digest = ""
		b.Rows = nil
		b.Title = ""
		b.Size = 0
		b.Original = ""
		b.Target = ""
		b.Delta = 0
		b.Old = 0
		b.Accepted = 0
		b.Failure = ""
		return true, nil
	}
	return false, nil
}

// ticketView 只向匹配角色返回单据和部门汇总，按组织约束，实时验证被撤销的授权。
func ticketView(s *xorm.Session, a *monthlyAccess, now time.Time, v *CycleStudioView) error {
	var tickets []CycleTicket
	if err := s.Where("org=?", a.OrganizationID).Desc("created_at").Find(&tickets); err != nil {
		return err
	}
	for _, t := range tickets {
		ok, err := ticketVisible(s, a, &t, now)
		if err != nil {
			return err
		}
		if ok {
			v.Tickets = append(v.Tickets, t)
		}
	}
	var teams []Team
	if err := s.Where("organization_id=? AND status=?", a.OrganizationID, StatusActive).Find(&teams); err != nil {
		return err
	}
	for _, team := range teams {
		if a.allows("model.read", team.ID) {
			v.Resources = append(v.Resources, TeamModelScope{Team: team.ID, Name: team.Name, Models: append([]string{}, team.Models...)})
		}
		if !a.allows("pool.read", team.ID) && !a.allows("pool.request", team.ID) {
			continue
		}
		pool, err := readCyclePool(s, a.OrganizationID, team.ID, now)
		if err != nil {
			return err
		}
		if pool.Count > 0 {
			pool.Name = team.Name
			v.Pools = append(v.Pools, pool)
		}
	}
	return nil
}

// lockVoteAmount 在首个赞成票锁定个人提额的实际增量，后续节点沿用冻结的审批路径。
// 未指定金额即同意界面上的现值。已有人同意后改金额须撤回重提，避免复用针对另一金额的签名。
func lockVoteAmount(t *CycleTicket, in StudioCommand) error {
	if in.Amount == 0 {
		return nil
	}
	b := &t.Payload
	if in.Action != "approve" || t.Kind != "increase" || !budgetCycleAmount(in.Amount) || in.Amount > b.Delta {
		return monthlyError("monthly_invalid", "amount")
	}
	for _, v := range b.Votes {
		if v.Action == "approve" && in.Amount != b.Accepted {
			return monthlyError("monthly_conflict", "amount")
		}
	}
	b.Accepted = in.Amount
	return nil
}

// ticketCommand 绑定提交时的模板，串行合并投票并在终审时复核。业务阻断保留审批及失败原因；存储故障回滚全部操作。
func ticketCommand(s *xorm.Session, a *monthlyAccess, in StudioCommand, now time.Time) (string, error) {
	if !quotaText(in.Reason, 1000, true) {
		return "", monthlyError("monthly_invalid", "reason")
	}
	if in.Action == "submit" {
		t, err := newCycleTicket(s, a, in, now)
		if err != nil {
			return "", err
		}
		_, err = s.Insert(t)
		return t.ID, err
	}
	var t CycleTicket
	ok, err := s.Where("id=? AND org=?", in.ID, in.Org).Get(&t)
	if err != nil {
		return "", err
	}
	if !ok {
		return "", monthlyError("monthly_not_found", "id")
	}
	if in.Version != t.Revision || !now.Before(t.EndAt) {
		return "", monthlyError("monthly_conflict", "revision")
	}
	b := &t.Payload
	vote := StudioVote{Action: in.Action, Reason: in.Reason, By: a.UserID, Step: b.Index, At: now}
	if t.State == "failed" && in.Action == "resume" {
		if !a.allows("quota.reassign", t.Team) || a.UserID == t.Requester {
			return "", monthlyError("monthly_forbidden", "resume")
		}
		t.State = "approved"
	} else if in.Action == "withdraw" && t.Requester == a.UserID && (t.State == "pending" || t.State == "failed") {
		t.State = "withdrawn"
	} else if t.State != "pending" {
		return "", monthlyError("monthly_conflict", "state")
	} else if in.Action == "reassign" {
		if !a.allows("quota.reassign", t.Team) || in.Option == t.Requester || a.UserID == t.Requester {
			return "", monthlyError("monthly_forbidden", "reviewers")
		}
		st := &b.Steps[b.Index]
		idx := slices.Index(st.Reviewers, in.Previous)
		if idx < 0 || slices.Contains(st.Reviewers, in.Option) {
			return "", monthlyError("monthly_invalid", "reviewers")
		}
		for _, v := range b.Votes {
			if v.Step == b.Index && v.Action != "reassign" && v.Principal == in.Previous {
				return "", monthlyError("monthly_conflict", "step")
			}
		}
		if _, err = quotaReviewUser(s, t.Org, in.Option, t.Team); err != nil {
			return "", err
		}
		st.Reviewers[idx] = in.Option
		st.Lead = false
		vote.Principal = in.Previous
		vote.Delegation = in.Option
	} else {
		if !slices.Contains([]string{"approve", "reject"}, in.Action) {
			return "", monthlyError("monthly_forbidden", "action")
		}
		principal, d, err := ticketVoter(s, a, &t, now)
		if err != nil {
			return "", err
		}
		if principal == "" {
			return "", monthlyError("monthly_forbidden", "reviewer")
		}
		if err = lockVoteAmount(&t, in); err != nil {
			return "", err
		}
		vote.Principal = principal
		vote.Delegation = d
		b.Votes = append(b.Votes, vote)
		switch stepResult(*b) {
		case "reject":
			t.State = "rejected"
		case "approve":
			b.Index++
			if b.Index == len(b.Steps) {
				t.State = "approved"

			}
		}
	}
	if in.Action != "approve" && in.Action != "reject" {
		b.Votes = append(b.Votes, vote)
	}
	if t.State == "approved" {
		if _, err = s.Exec("SAVEPOINT cycle_ticket_apply"); err != nil {
			return "", err
		}
		err = applyTicket(s, Actor{ID: a.UserID, Kind: "session"}, &t, now)
		if err != nil {
			var fail *MonthlyError
			if !errors.As(err, &fail) {
				return "", err
			}
			if _, err = s.Exec("ROLLBACK TO SAVEPOINT cycle_ticket_apply"); err != nil {
				return "", err
			}
			t.State = "failed"
			b.Failure = fail.Code
		} else {
			t.State = "applied"
			if t.Kind == "batch" {
				t.State = "approved"
			}
			b.Failure = ""
		}
		if _, err = s.Exec("RELEASE SAVEPOINT cycle_ticket_apply"); err != nil {
			return "", err
		}
	}
	t.Revision++
	_, err = s.ID(t.ID).Cols("state", "payload", "revision").Update(&t)
	return t.ID, err
}
