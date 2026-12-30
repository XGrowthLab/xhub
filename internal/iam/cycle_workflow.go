package iam

import (
	"errors"
	"slices"
	"time"
	"xorm.io/xorm"
)

// StudioStep 为可复用节点，使用时解析负责人，提交后冻结审批人员和通过方式。旧快照中的抄送字段不再参与解析或授权。
type StudioStep struct {
	Name      string   `json:"name"`
	Mode      string   `json:"mode"`
	Reviewers []string `json:"reviewers"`
	Lead      bool     `json:"lead"`
	OrgAdmin  bool     `json:"org_admin,omitempty"`
}

// ReviewerChange 表示同一审批节点内一个待审席位的一对一改派；不允许多个席位合并为一票。
type ReviewerChange struct {
	From string `json:"from"`
	To   string `json:"to"`
}

type StudioVote struct {
	Operator   string    `json:"operator,omitempty"` // 特批人可能不在组织成员名录中，仅保留执行时的显示名。
	Principal  string    `json:"principal"`
	By         string    `json:"by"`
	Delegation string    `json:"delegation,omitempty"`
	Action     string    `json:"action"`
	Step       int       `json:"step"`
	Reason     string    `json:"reason"`
	At         time.Time `json:"at"`
}
type TicketBody struct {
	Monthly      bool         `json:"monthly,omitempty"`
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
	People      map[string]string `xorm:"-" json:"people,omitempty"`
	Execution   *batchOutcome     `xorm:"-" json:"execution,omitempty"`
	BeforePlan  string            `xorm:"-" json:"before_plan,omitempty"`
	AfterPlan   string            `xorm:"-" json:"after_plan,omitempty"`
	BeforeNote  string            `xorm:"-" json:"before_note,omitempty"`
	AfterNote   string            `xorm:"-" json:"after_note,omitempty"`
	ID          string            `xorm:"pk 'id'" json:"id"`
	Org         string            `json:"-"`
	Requester   string            `json:"requester"`
	Team        string            `json:"team"`
	Kind        string            `json:"kind"`
	FormID      string            `xorm:"'form_id'" json:"form"`
	State       string            `json:"state"`
	Revision    int64             `json:"revision"`
	StartAt     time.Time         `xorm:"'start_at'" json:"start"`
	EndAt       time.Time         `xorm:"'end_at'" json:"end"`
	CreatedAt   time.Time         `xorm:"'created_at'" json:"created_at"`
	Payload     TicketBody        `xorm:"json" json:"payload"`
	CanOverride bool              `xorm:"-" json:"can_override,omitempty"`
	CanVote     bool              `xorm:"-" json:"can_vote"`
	CanManage   bool              `xorm:"-" json:"can_manage"`
	Mine        bool              `xorm:"-" json:"mine"`
}

// TableName 返回固定表名，不依赖租户输入。
func (CycleTicket) TableName() string { return "cycle_tickets" }

// validStudioSteps 校验节点与人数，拒绝重复人员、空节点及非法条件，防止少配审批人时静默放行。
func validStudioSteps(steps []StudioStep) error {
	if len(steps) == 0 || len(steps) > 12 {
		return monthlyError("monthly_invalid", "steps")
	}
	for _, step := range steps {
		if !quotaText(step.Name, 80, true) || !slices.Contains([]string{"single", "all", "any"}, step.Mode) {
			return monthlyError("monthly_invalid", "steps")
		}
		if _, err := monthlyIDs(step.Reviewers, 20, "reviewers"); err != nil {
			return err
		}
		n := len(step.Reviewers)
		dynamic := step.Lead || step.OrgAdmin
		if (step.Lead && step.OrgAdmin) || (dynamic && n != 0) || (!dynamic && ((step.Mode == "single" && n != 1) || (step.Mode != "single" && n < 2))) {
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

// resolveSteps 为预览和正式提交解析同一条路径，输入当前事务、申请与已匹配模板，返回全部异常节点或系统错误。
// 只在所有节点通过后写入申请快照。单人、多人与自审规则保持不变，跨节点重复出现的审批人仍须逐节点表决。
func resolveSteps(s *xorm.Session, t *CycleTicket, flow CycleTemplate) error {
	if flow.ID == "" {
		return monthlyError("quota_approval_disabled", "template")
	}
	if len(flow.Spec.Steps) == 0 {
		return monthlyError("quota_approval_no_approver", "steps")
	}
	self, err := creditSelfReview(s, t)
	if err != nil {
		return err
	}
	steps := make([]StudioStep, 0, len(flow.Spec.Steps))
	problems := &ReviewPathProblems{FlowName: flow.Name}
	// 同一申请的团队和自审规则相同。只复用本次选人检查结果，保留每个出错席位的原始位置。
	checked := make(map[string]string)
	for i, node := range flow.Spec.Steps {
		step, issue, err := reviewCandidates(s, t, node, self)
		if err != nil {
			return err
		}
		steps = append(steps, step)
		issue.Step = i + 1
		if !validReviewerCount(step.Mode, issue.Matched) {
			// 当前规则要求候选人数本身符合节点模式，不能跳过无权限的人凑单签，也不能将会签降级。
			problems.Steps = append(problems.Steps, issue)
			continue
		}
		for j, id := range step.Reviewers {
			reason, ok := checked[id]
			if !ok {
				if id == t.Requester && !self {
					reason = "self"
				} else if denied := checkTicketReviewer(s, t, id); denied != nil {
					reason, err = reviewDenial(s, t, id, denied)
					if err != nil {
						return err
					}
				}
				checked[id] = reason
			}
			if reason != "" {
				issue.Invalid = append(issue.Invalid, ReviewerProblem{Position: j + 1, Reason: reason})
			}
		}
		if len(issue.Invalid) > 0 {
			problems.Steps = append(problems.Steps, issue)
		}
	}
	if len(problems.Steps) > 0 {
		return reviewPathError(s, t.Org, steps, problems)
	}
	t.Payload.Template = flow.ID
	t.Payload.TemplateName = flow.Name
	t.Payload.Version = flow.Version
	t.Payload.Steps = steps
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
	if t.State != "pending" || !creditReviewAllowed(a, t) || b.Index >= len(b.Steps) {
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
		dynamic := !slices.ContainsFunc(b.Votes, func(v StudioVote) bool {
			// 改派只改变对应席位的负责人要求。其他原负责人仍须在该团队任职。
			return v.Step == b.Index && v.Action == "reassign" && v.Delegation == id
		})
		if dynamic && st.Lead {
			step.ApproverType = "team_admin"
		}
		if dynamic && st.OrgAdmin {
			if valid, err := s.Where("organization_id=? AND user_id=? AND role=?", t.Org, id, OrgAdmin).Exist(new(OrganizationMembership)); err != nil {
				return "", "", err
			} else if !valid {
				continue
			}
		}
		if a.UserID == t.Requester || id == t.Requester {
			// 自审必须由原席位本人执行，并符合团队负责人或平台管理员的实时资格。仍须具备上方复核的审批权限，禁止代理人借自审代投。
			if a.UserID != id || !dynamic {
				continue
			}
			ok, err := creditSelfReview(s, t)
			if err != nil {
				return "", "", err
			}
			if ok {
				return id, "", nil
			}
			continue
		}
		// 团队管理员只能用内置权限处理分派给本人的提额或改选，代理仍须显式授权。
		if id == a.UserID && teamSeatAllowed(a, t) {
			return id, "", nil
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

// canOverrideTicket 为工作台和写入接口复用平台特批条件。输入事务内实时权限、单据和业务时间，
// 仅允许同组织下未到期的月度三类在审单，组织管理员、历史发放单及异常快照均不能走此入口。不修改单据。
func canOverrideTicket(a *monthlyAccess, t *CycleTicket, now time.Time) bool {
	return a.System && a.Monthly && a.OrganizationID == t.Org && t.Payload.Monthly &&
		t.State == "pending" && now.Before(t.EndAt) && t.Payload.Index >= 0 && t.Payload.Index < len(t.Payload.Steps) &&
		(t.Kind == "increase" || t.Kind == "department" || t.Kind == "change")
}

// ticketVisible 依据当前团队权限、已到达的审批节点和申请人身份计算单据可见性。传入单据副本及业务时间，
// 返回是否可见和代理资格查询错误。只修改本次响应，历史抄送配置不再产生任何读取资格。
func ticketVisible(s *xorm.Session, a *monthlyAccess, t *CycleTicket, now time.Time) (bool, error) {
	b := &t.Payload
	if !now.Before(t.EndAt) && (t.State == "pending" || t.State == "failed") {
		t.State = "expired"
	}
	t.Mine = t.Requester == a.UserID
	t.CanOverride = canOverrideTicket(a, t, now)
	t.CanManage = a.allows("quota.reassign", t.Team)
	reviewer := false
	for i, node := range b.Steps {
		if i <= b.Index && slices.Contains(node.Reviewers, a.UserID) && creditReviewAllowed(a, t) {
			reviewer = true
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
	// 变更详情只读取具备审批、管理或本人权限的单据涉及的选项与报销信息。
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
			// 旧快照可能保存了申请时的可分配额；单据可见性和余额授权各自独立。
			if t.Payload.Monthly && t.Kind == "department" {
				t.Payload.Old = 0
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
			for _, id := range node.Reviewers {
				if names[id] != "" {
					t.People[id] = names[id]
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
		allocate := a.Monthly && a.allows("pool.allocate", team.ID)
		if !a.allows("pool.read", team.ID) && !a.allows("pool.request", team.ID) && !allocate {
			continue
		}
		pool, err := readCyclePool(s, a.OrganizationID, team.ID, now)
		if err != nil {
			return err
		}
		pool.Name = team.Name
		// 提额申请权只开放团队选择和发起操作，不能通过快照或趋势接口绕过团队额度查看权。
		if allocate && !a.allows("pool.read", team.ID) {
			// 只有发放权限的经办人需要校验可分配额，仍不取得总额、其他成员和用量。
			v.Pools = append(v.Pools, CyclePool{Team: team.ID, Name: team.Name, Mode: "monthly", Available: pool.Unscoped, Unscoped: pool.Unscoped, Active: true, Start: pool.Start, End: pool.End})
			continue
		}
		if !a.allows("pool.read", team.ID) {
			v.PoolRequests = append(v.PoolRequests, requestTarget(pool))
			continue
		}
		// 自然月只使用逐笔发放明细，旧按方案汇总含待发人数，不能随余额展示。
		if !a.Monthly {
			pool.Sources, err = poolSources(s, a.OrganizationID, team.ID, now)
		}
		if err != nil {
			return err
		}
		pool.Manage = a.Admin
		if pool.Mode == "monthly" || pool.Count > 0 || isMonthlyTeam(pool.Mode) {
			v.Pools = append(v.Pools, pool)
		} else {
			// 通过上方团队授权的主管也能看到暂不能提额的团队，不能借此获取未授权的方案或员工。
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

// ticketCommand 在工作台写事务内校验操作者、命令版本和时间，返回单号或错误。
// 常规票按节点推进，平台特批单独留痕并终结剩余步骤。两者共用生效复核，业务阻断留失败原因，存储故障回滚。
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
		if err == nil {
			err = ticketNotice(s, t)
		}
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
	} else if in.Action == "override_approve" || in.Action == "override_reject" {
		if !canOverrideTicket(a, &t, now) {
			return "", monthlyError("monthly_forbidden", "reviewer")
		}
		// 特批只裁决当前版本已展示的金额，不改写原票、不代签、不绕过终审时的余额和人员校验。
		if in.Amount != 0 || len(in.Replacements) != 0 {
			return "", monthlyError("monthly_invalid", "amount")
		}
		var operator User
		if found, e := s.ID(a.UserID).Get(&operator); e != nil {
			return "", e
		} else if !found || !operator.Admin() {
			return "", monthlyError("monthly_forbidden", "actor")
		}
		vote.Operator = operator.Name
		t.State = "rejected"
		if in.Action == "override_approve" {
			t.State = "approved"
		}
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
			if er = checkTicketReviewer(s, &t, change.To); er != nil {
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
	if err == nil {
		err = ticketNotice(s, &t)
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
