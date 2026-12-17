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

// ReviewerChange 表示同一审批节点内一个待审席位的一对一改派；不允许多个席位合并为一票。
type ReviewerChange struct {
	From string `json:"from"`
	To   string `json:"to"`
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

// batchOutcome 是当前查看者有权看见的批次执行摘要。仅用于读取，不参与审批和发放决策。
type batchOutcome struct {
	Expired   int      `json:"expired"`
	Applied   int      `json:"applied"`
	Scheduled int      `json:"scheduled"`
	Failed    int      `json:"failed"`
	Batches   []string `json:"batches"`
}

// CycleTicket 记录冻结的审批节点和投票。展示字段按实时授权生成，不写入表。
type CycleTicket struct {
	People     map[string]string `xorm:"-" json:"people,omitempty"`
	Execution  *batchOutcome     `xorm:"-" json:"execution,omitempty"`
	BeforePlan string            `xorm:"-" json:"before_plan,omitempty"`
	AfterPlan  string            `xorm:"-" json:"after_plan,omitempty"`
	BeforeNote string            `xorm:"-" json:"before_note,omitempty"`
	AfterNote  string            `xorm:"-" json:"after_note,omitempty"`
	ID         string            `xorm:"pk 'id'" json:"id"`
	Org        string            `json:"-"`
	Requester  string            `json:"requester"`
	Team       string            `json:"team"`
	Kind       string            `json:"kind"`
	FormID     string            `xorm:"'form_id'" json:"form"`
	State      string            `json:"state"`
	Revision   int64             `json:"revision"`
	StartAt    time.Time         `xorm:"'start_at'" json:"start"`
	EndAt      time.Time         `xorm:"'end_at'" json:"end"`
	CreatedAt  time.Time         `xorm:"'created_at'" json:"created_at"`
	Payload    TicketBody        `xorm:"json" json:"payload"`
	CanVote    bool              `xorm:"-" json:"can_vote"`
	CanManage  bool              `xorm:"-" json:"can_manage"`
	Copied     bool              `xorm:"-" json:"copied"`
	Mine       bool              `xorm:"-" json:"mine"`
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
		// 团队负责人由成员关系动态解析。排除本人后不得将会签或或签降级为单人。
		if !validReviewerCount(step.Mode, len(step.Reviewers)) {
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
		if st.Lead && !slices.ContainsFunc(b.Votes, func(v StudioVote) bool {
			// 改派只改变对应席位的负责人要求。其他原负责人仍须在该团队任职。
			return v.Step == b.Index && v.Action == "reassign" && v.Delegation == id
		}) {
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

// batchOutcomeFor 按审批冻结指纹匹配当前有发放权的成员。范围缩小或答卷被替换时不猜测结果。
// 批次编号只取提交后的真实尝试，失败和重试指向同一审批，成功人数只按当前行计一次。
func batchOutcomeFor(t CycleTicket, rows map[string]DispatchRow, history map[[2]string][]CycleDispatch) *batchOutcome {
	if t.Kind != "batch" || t.State != "approved" || len(t.Payload.Rows) == 0 {
		return nil
	}
	out := &batchOutcome{}
	seen := map[string]bool{}
	for _, proof := range t.Payload.Rows {
		r, ok := rows[proof]
		if !ok || !r.Confirm || r.Team != t.Team || r.Form != t.FormID {
			return nil
		}
		switch r.State {
		case "applied":
			out.Applied++
		case "expired":
			// 期末同时可能存在未确认与已发放两类记录，只有发放凭据才能证明执行成功。
			if r.Granted {
				out.Applied++
			} else {
				out.Expired++
			}
		case "scheduled":
			out.Scheduled++
		case "failed":
			out.Failed++
		}
		for _, d := range history[[2]string{r.Form, r.User}] {
			if !d.CreatedAt.Before(t.CreatedAt) && !seen[d.Batch] {
				out.Batches = append(out.Batches, d.Batch)
				seen[d.Batch] = true
			}
		}
	}
	return out
}

// ticketView 只向匹配角色返回单据和部门汇总，按组织约束，实时验证被撤销的授权。
func ticketView(s *xorm.Session, a *monthlyAccess, now time.Time, v *CycleStudioView) error {
	var tickets []CycleTicket
	if err := s.Where("org=?", a.OrganizationID).Desc("created_at").Find(&tickets); err != nil {
		return err
	}
	byProof := map[string]DispatchRow{}
	for _, r := range v.Rows {
		if r.proof != "" && r.Confirm {
			byProof[r.proof] = r
		}
	}
	history := map[[2]string][]CycleDispatch{}
	for _, d := range v.History {
		k := [2]string{d.FormID, d.UserID}
		history[k] = append(history[k], d)
	}
	// 变更详情只对可见完整单据返回两个涉审选项，抄送摘要不读取原方案或报销信息。
	choices := map[string]MonthlyForm{}
	for _, t := range tickets {
		frozen := t
		ok, err := ticketVisible(s, a, &t, now)
		if err != nil {
			return err
		}
		if ok {
			if len(t.Payload.Steps) > 0 {
				t.Execution = batchOutcomeFor(frozen, byProof, history)
				if t.Kind == "change" {
					f, found := choices[t.FormID]
					if !found {
						if _, e := s.Where("organization_id=? AND id=?", a.OrganizationID, t.FormID).Cols("options", "title").Get(&f); e != nil {
							return e
						}
						choices[t.FormID] = f
					}
					orig, target := benefitOption(&f, t.Payload.Original), benefitOption(&f, t.Payload.Target)
					t.BeforePlan, t.AfterPlan = orig.Label, target.Label
					t.BeforeNote, t.AfterNote = orig.ReimbursementText, target.ReimbursementText
					t.Payload.Title = f.Title
				}
			}
			v.Tickets = append(v.Tickets, t)
		}
	}
	names, err := workflowNames(s, a.OrganizationID, v.Tickets)
	if err != nil {
		return err
	}
	for i := range v.Tickets {
		t := &v.Tickets[i]
		if len(t.Payload.Steps) == 0 {
			continue
		}
		t.People = map[string]string{}
		for _, node := range t.Payload.Steps {
			for _, ids := range [][]string{node.Reviewers, node.CC} {
				for _, id := range ids {
					if names[id] != "" {
						t.People[id] = names[id]
					}
				}
			}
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
		// 仅有提额申请权的员工不可通过汇总反查表单或用量明细。
		if a.allows("pool.read", team.ID) {
			pool.Sources, err = poolSources(s, a.OrganizationID, team.ID, now)
			if err != nil {
				return err
			}
		}
		pool.Manage = a.Admin
		pool.Name = team.Name
		if pool.Count > 0 || isMonthlyTeam(pool.Mode) {
			v.Pools = append(v.Pools, pool)
		} else if a.Admin || len(pool.Sources) > 0 {
			v.PoolOptions = append(v.PoolOptions, pool)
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
		if !a.allows("quota.reassign", t.Team) || a.UserID == t.Requester {
			return "", monthlyError("monthly_forbidden", "reviewers")
		}
		changes, er := reviewerChanges(in, t)
		if er != nil {
			return "", er
		}
		// 先检查全部接手人的有效权限，再修改当前版本的快照。任一失败均不留下部分改派和票据。
		for _, change := range changes {
			if _, er = quotaReviewUser(s, t.Org, change.To, t.Team); er != nil {
				return "", er
			}
		}
		st := &b.Steps[b.Index]
		for _, change := range changes {
			st.Reviewers[slices.Index(st.Reviewers, change.From)] = change.To
			vote.Principal, vote.Delegation = change.From, change.To
			b.Votes = append(b.Votes, vote)
		}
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
	if in.Action != "approve" && in.Action != "reject" && in.Action != "reassign" {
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
	if err == nil && t.State == "applied" && (t.Kind == "change" || t.Kind == "department" || t.Kind == "increase") {
		err = recordPool(s, t.Org, t.Team, now)
	}
	return t.ID, err
}

// validReviewerCount 检查提交时实际审批人数。单签只能一人，多人表决至少两人，未知方式拒绝。
func validReviewerCount(mode string, n int) bool {
	return mode == "single" && n == 1 || (mode == "all" || mode == "any") && n >= 2
}

// reviewerChanges 在决定事务处理中规范化新旧改派命令，返回全部待替换席位。拒绝混用协议、自审、重复接手及已表决席位，不改写原票。
func reviewerChanges(in StudioCommand, t CycleTicket) ([]ReviewerChange, error) {
	changes := in.Replacements
	if len(changes) == 0 {
		changes = []ReviewerChange{{From: in.Previous, To: in.Option}}
	} else if in.Previous != "" || in.Option != "" {
		return nil, monthlyError("monthly_invalid", "reviewers")
	}
	b := t.Payload
	if b.Index < 0 || b.Index >= len(b.Steps) || len(changes) > 20 {
		return nil, monthlyError("monthly_invalid", "step")
	}
	original := b.Steps[b.Index].Reviewers
	taken := map[string]bool{}
	for _, c := range changes {
		if c.To == t.Requester {
			return nil, monthlyError("monthly_forbidden", "reviewers")
		}
		if c.From == "" || c.To == "" || taken[c.From] || taken[c.To] || !slices.Contains(original, c.From) || slices.Contains(original, c.To) {
			return nil, monthlyError("monthly_invalid", "reviewers")
		}
		taken[c.From], taken[c.To] = true, true
		for _, v := range b.Votes {
			if v.Step == b.Index && v.Action != "reassign" && (v.Principal == c.From || v.By == c.To) {
				return nil, monthlyError("monthly_conflict", "step")
			}
		}
	}
	return changes, nil
}
