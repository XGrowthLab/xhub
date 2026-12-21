package iam

import (
	"errors"
	"slices"
	"time"

	"xorm.io/xorm"
)

// CycleDispatch 记录单个员工在一次确认中的金额与结果。重试保留原始记录，新批次另有编号。
type CycleDispatch struct {
	Batch     string    `json:"batch"`
	FormID    string    `xorm:"'form_id'" json:"form"`
	UserID    string    `xorm:"'user_id'" json:"user"`
	Actor     string    `json:"actor"`
	Reason    string    `json:"reason"`
	Amount    float64   `json:"amount"`
	State     string    `json:"state"`
	Detail    string    `json:"detail"`
	CreatedAt time.Time `xorm:"'created_at'" json:"created_at"`
	UpdatedAt time.Time `xorm:"'updated_at'" json:"updated_at"`
}

// TableName 返回发放明细表。
func (CycleDispatch) TableName() string { return "cycle_dispatches" }

type DispatchRow struct {
	Automatic bool `json:"automatic,omitempty"`
	// Whole 表示尚无首次确认，整表人数只在有权查看全部人员时返回，跨团队确认权不足时标出阻断。
	Whole       bool         `json:"whole,omitempty"`
	Partial     bool         `json:"partial,omitempty"`
	AutoDefault bool         `json:"auto_default,omitempty"`
	Own         *planBalance `json:"own,omitempty"`
	BatchReview string       `json:"batch_review,omitempty"`
	proof       string
	end         time.Time
	Linked      bool   `json:"linked"`
	Option      string `json:"option"`
	// 答卷和实际生效选项分开保存。额度上限仅向本人及预算管理员显示，避免把用量或调整详情带给收表人。
	Answered  string    `json:"answered,omitempty"`
	Granted   bool      `json:"granted,omitempty"`
	Limit     *float64  `json:"limit,omitempty"`
	Approval  bool      `json:"approval"`
	Form      string    `json:"form"`
	Title     string    `json:"title"`
	Month     string    `json:"month"`
	Start     time.Time `json:"start"`
	PeriodEnd time.Time `json:"end"`
	Team      string    `json:"team"`
	TeamName  string    `json:"team_name"`
	User      string    `json:"user"`
	Name      string    `json:"name"`
	Source    string    `json:"source"`
	Choice    string    `json:"choice"`
	Amount    float64   `json:"amount"`
	State     string    `json:"state"`
	Detail    string    `json:"detail"`
	Verify    bool      `json:"verify"`
	Confirm   bool      `json:"confirm"`
	Token     string    `json:"token"`
	entry     MonthlyEntry
	award     monthlyAward
}

// planBalance 只读本人当前周期和结算额，不对人事等业务角色泄露个人用量，也不公开未完成消耗。
type planBalance struct {
	Total float64 `json:"total"`
	Spend float64 `json:"spend"`
}

// dispatchView 按组织批量获取有效表单、答卷、确认和周期。每人只在本人或对应团队的授权动作范围内返回。
// 时间、名单、策略和确认凭据在同一事务快照内计算，旧页面不能确认已改动的行。
func dispatchView(s *xorm.Session, a *monthlyAccess, policy *BudgetCyclePolicy, now time.Time, v *CycleStudioView) error {
	// 普通员工只读本人数据，不扫描全组织周期、成员及历史回执。
	full, limited := a.scope("cycle.confirm")
	verifyAll, verifyTeams := a.scope("entry.verify")
	readAll, readTeams := a.scope("cycle.read")
	personal := !readAll && len(readTeams) == 0 && !full && len(limited) == 0 && !verifyAll && len(verifyTeams) == 0
	var membersOnly []string
	if personal {
		membersOnly = []string{a.UserID}
	}
	var forms []MonthlyForm
	formQuery := s.Where("organization_id=? AND studio AND status='published' AND NOT voided", a.OrganizationID)
	if personal {
		formQuery.And("id IN (SELECT form_id FROM monthly_entries WHERE user_id=?)", a.UserID)
	}
	if err := formQuery.Desc("period_start").Find(&forms); err != nil {
		return err
	}
	if len(forms) == 0 {
		return nil
	}
	var periods []BudgetCyclePeriod
	periodQuery := s.Where("organization_id=? AND start_at<=? AND end_at>?", a.OrganizationID, now, now)
	if personal {
		periodQuery.And("user_id=?", a.UserID)
	}
	if err := periodQuery.Find(&periods); err != nil {
		return err
	}
	if err := budgetCycleUsage(s, periods); err != nil {
		return err
	}
	// 以两端时间及发放方式定位个人台账，避免同一人的短期覆盖长期或覆盖历史手工表。
	v.Balance = personalBalance(periods, a.UserID, now)
	current := map[periodIdentity]BudgetCyclePeriod{}
	for _, p := range periods {
		current[periodIdentity{p.UserID, p.StartAt.UnixMicro(), p.EndAt.UnixMicro(), p.Automatic, p.CreditRef}] = p
	}
	members, err := monthlyMembers(s, a.OrganizationID, nil, membersOnly)
	if err != nil {
		return err
	}
	teams := map[string]string{}
	for _, m := range members {
		teams[m.ID] = m.TeamID
	}
	batch, err := loadBatchChecks(s, a.OrganizationID, now)
	if err != nil {
		return err
	}
	windows, err := readCycleWindows(s, a.OrganizationID, *policy, now, false, false)
	if err != nil {
		return err
	}
	basePolicy := *policy
	for _, f := range forms {
		perForm := basePolicy
		if f.Linked && now.Before(f.PeriodStart) {
			perForm = projectWindow(basePolicy, windows, f.PeriodStart, f.PeriodEnd)
			if perForm.Enabled {
				end, er := plannedCycleEnd(perForm)
				if er != nil {
					return er
				}
				perForm.Enabled = end.Equal(f.PeriodEnd)
			}
		}
		policy = &perForm
		var entries []MonthlyEntry
		entriesQuery := s.Where("form_id=?", f.ID)
		if personal {
			entriesQuery.And("user_id=?", a.UserID)
		}
		if err := entriesQuery.Asc("team_name", "name", "user_id").Find(&entries); err != nil {
			return err
		}
		awards := map[string]monthlyAward{}
		var all []monthlyAward
		awardQuery := s.Where("form_id=?", f.ID)
		if personal {
			awardQuery.And("user_id=?", a.UserID)
		}
		if err := awardQuery.Find(&all); err != nil {
			return err
		}
		for _, r := range all {
			awards[r.UserID] = r
		}
		var ds []CycleDispatch
		historyQuery := s.Where("form_id=?", f.ID)
		if personal {
			historyQuery.And("user_id=?", a.UserID)
		}
		if err := historyQuery.Desc("created_at").Find(&ds); err != nil {
			return err
		}
		latest := map[string]string{}
		allowed := map[string]bool{}
		for _, d := range ds {
			if latest[d.UserID] == "" {
				latest[d.UserID] = d.State
			}
		}
		// 启用手动周期的组织按表统一确认。历史已发过的表只处理剩余异常，不能重放原发放。
		whole := f.Linked && policy.ManualEnd != nil && len(ds) == 0
		fullScope := !personal
		if whole && !personal {
			for _, e := range entries {
				if !a.allows("cycle.confirm", e.TeamID) {
					fullScope = false
					break
				}
			}
		}

		for _, e := range entries {
			id := e.UserID
			verify := a.allows("entry.verify", e.TeamID)
			confirm := f.Linked && a.allows("cycle.confirm", e.TeamID)
			// 查看发放记录的授权仅覆盖已出现回执的成员。当前选择、未填写人及默认项不能提前从工作台侧漏出。
			canRead := f.Linked && latest[id] != "" && a.allows("cycle.read", e.TeamID)
			if !verify && !confirm && !canRead && id != a.UserID {
				continue
			}
			allowed[id] = confirm || canRead
			monthlyEffectiveEntry(&f, &e)
			aw := awards[id]
			p := current[periodIdentity{id, f.PeriodStart.UnixMicro(), f.PeriodEnd.UnixMicro(), f.AutoPublisher != "", formCreditRef(f)}]
			row := DispatchRow{Form: f.ID, Title: f.Title, Month: f.Month, Start: f.PeriodStart, PeriodEnd: f.PeriodEnd, Team: e.TeamID, TeamName: e.TeamName, User: id, Name: e.Name, Source: e.Source, Choice: e.OptionLabel, State: "ready", Verify: verify, Confirm: confirm, entry: e, award: aw}
			row.Automatic = f.AutoPublisher != ""
			row.Whole = !row.Automatic && whole && confirm
			row.Partial = row.Whole && !fullScope
			// 只给空白答卷使用配置的默认项，区别于本人选择和有理由的补录。
			row.AutoDefault = f.Linked && (row.Automatic || policy.ManualEnd != nil) && !now.Before(f.ClosesAt) && e.Source == "unfilled" && e.OptionID == "" && f.DefaultOptionID != "" && e.EffectiveOptionID == f.DefaultOptionID && e.AmountUSD != nil
			row.Option = e.EffectiveOptionID
			row.Linked = f.Linked
			if e.AmountUSD != nil {
				row.Amount = *e.AmountUSD
			}
			switch {
			case now.Before(f.ClosesAt):
				row.State = "collecting"
			case aw.AppliedAt != nil:
				row.State = "applied"
				row.Granted = true
				row.Answered = e.EffectiveOptionID
				if (id == a.UserID || a.Admin) && p.Status == "active" && p.StartAt.Equal(f.PeriodStart) && p.EndAt.Equal(f.PeriodEnd) {
					total := p.BaseBudget + p.Adjustment
					row.Limit = &total
				}
				if id == a.UserID && p.Status == "active" && p.StartAt.Equal(f.PeriodStart) {
					row.Own = &planBalance{Total: p.BaseBudget + p.Adjustment, Spend: p.Spend}
				}
				if o := benefitOption(&f, aw.OptionID); o.AmountUSD != nil {
					row.Amount = *o.AmountUSD
					row.Option = o.ID
					row.Choice = o.Label
				}
				if !now.Before(f.PeriodEnd) {
					row.State = "expired"
				}
			case !f.Linked:
				row.State = "archived"
			case f.Linked && !now.Before(f.PeriodEnd):
				row.State = "expired"
			// 兼容历史无默认项的数据，问卷按原回答归档，不虚构提交或发放。
			case f.Linked && e.Source == "unfilled" && f.DefaultOptionID == "":
				row.State = "blocked"
				row.Detail = "empty"
			case f.Linked && teams[id] != e.TeamID:
				row.State = "blocked"
				row.Detail = "team"
			case f.Linked && (e.AmountUSD == nil || (!policy.Enabled && now.Before(f.PeriodStart)) || (!f.Studio && !slices.Contains(policy.UserIDs, id))):
				row.State = "blocked"
				row.Detail = "member"
			case f.Linked && now.Before(f.PeriodStart) && !policy.NextRunAt.Equal(f.PeriodStart):
				row.State = "blocked"
				row.Detail = "period"
			case f.Linked && !now.Before(f.PeriodStart) && (!p.StartAt.Equal(f.PeriodStart) || p.Status != "blocked"):
				row.State = "blocked"
				row.Detail = "period"
			case row.Automatic && latest[id] == "failed":
				row.State = "failed"
				row.Detail = p.Reason
			case row.Automatic:
				row.State = "scheduled"
			case !e.Verified && !row.AutoDefault:
				row.State = "warning"
				row.Detail = "review"
				if e.Source == "unfilled" {
					row.Detail = "default"
				}
				if f.Linked && !now.Before(f.PeriodStart) && !confirm && !verify {
					row.State = "waiting"
				}
			case latest[id] == "failed":
				row.State = "failed"
				row.Detail = p.Reason
			case f.Linked && aw.EntryRevision == e.Revision && aw.ConfirmedAt != nil && aw.PolicyRevision == dispatchRevision(p, policy, f):
				row.State = "scheduled"
			case !now.Before(f.PeriodStart):
				row.State = "waiting"
			}
			if !row.Automatic && confirm && f.Linked && (e.Verified || row.AutoDefault) {
				row.proof = batchProof(&f, e.UserID, e.TeamID, e.Revision)
				row.end = f.PeriodEnd
				if now.Before(f.PeriodEnd) && aw.AppliedAt == nil {
					row.BatchReview = batch.state(f.ID, e.TeamID, row.proof)
				}
			}
			row.Token = quotaFingerprint("dispatch", f.ID, []any{f.Revision, id, e.Revision, e.Verified, aw.Revision, p.Revision, policy.Revision, row.Whole, row.Partial, row.AutoDefault, row.State, teams[id], row.BatchReview})
			v.Rows = append(v.Rows, row)
		}
		for _, d := range ds {
			if allowed[d.UserID] {
				v.History = append(v.History, d)
			}
		}
	}
	return nil
}

// dispatchRevision 晚到确认使用本期冻结策略，编辑下一期不得覆盖当前实际版本。
func dispatchRevision(p BudgetCyclePeriod, policy *BudgetCyclePolicy, f MonthlyForm) int64 {
	if p.StartAt.Equal(f.PeriodStart) {
		return p.PolicyRevision
	}
	return policy.Revision
}

// dispatchCommand 供工作台在串行事务内按当前授权、命令和业务时间复核旧表快照，返回批次结果。
// 预检不写额度，确认或重试只执行人工周期。重复或越权请求返回业务错误，写入失败由调用方回滚。
func dispatchCommand(s *xorm.Session, a *monthlyAccess, in StudioCommand, now time.Time) (StudioResult, error) {
	out := StudioResult{ID: newID()}
	if len(in.Tokens) == 0 || len(in.Tokens) > 1000 || !quotaText(in.Reason, 1000, true) {
		return out, monthlyError("monthly_invalid", "tokens")
	}
	var policy BudgetCyclePolicy
	if _, err := s.ID(in.Org).Get(&policy); err != nil {
		return out, err
	}
	v := CycleStudioView{}
	if err := dispatchView(s, a, &policy, now, &v); err != nil {
		return out, err
	}
	rows := map[string]DispatchRow{}
	for _, r := range v.Rows {
		rows[r.Token] = r
	}
	var start time.Time
	var selected []DispatchRow
	for _, token := range in.Tokens {
		r, ok := rows[token]
		delete(rows, token)
		if !ok {
			return out, monthlyError("monthly_conflict", "revision")
		}
		if r.Automatic || !r.Linked {
			return out, monthlyError("monthly_conflict", "state")
		}
		if in.Action == "verify" {
			if !r.Verify {
				return out, monthlyError("monthly_forbidden", "entry.verify")
			}
			// 同时具有核对、发放权限的人也必须经过表单的归档审批。
			if !r.Linked && r.Approval {
				return out, monthlyError("monthly_conflict", "workflow")
			}
			if r.State != "warning" {
				return out, monthlyError("monthly_conflict", "state")
			}
			if _, err := s.Exec("UPDATE monthly_entries SET verified=true WHERE form_id=? AND user_id=?", r.Form, r.User); err != nil {
				return out, err
			}
		} else {
			if !r.Confirm {
				return out, monthlyError("monthly_forbidden", "cycle.confirm")
			}
			if (in.Action == "retry" && r.State != "failed") || ((in.Action == "preflight" || in.Action == "confirm") && r.State != "ready" && r.State != "waiting" && !(in.Action == "preflight" && r.State == "failed" && r.BatchReview == "required")) {
				return out, monthlyError("monthly_conflict", "state")
			}
			if len(selected) > 0 && (!r.Start.Equal(start) || !r.PeriodEnd.Equal(selected[0].PeriodEnd)) {
				return out, monthlyError("monthly_conflict", "period")
			}
			if in.Action != "preflight" && r.BatchReview != "" && r.BatchReview != "approved" {
				return out, monthlyError("monthly_conflict", "batch")
			}
			start = r.Start
			selected = append(selected, r)
		}
		out.Count++
	}
	if in.Action == "verify" {
		return out, writeAudit(s, Actor{Kind: "session", ID: a.UserID}, Audit{Action: "cycle.verify", ObjectType: "cycle_batch", ObjectID: out.ID, Detail: map[string]any{"organization_id": in.Org, "tokens": in.Tokens, "reason": in.Reason}})
	}
	if len(selected) == 0 {
		return out, monthlyError("monthly_invalid", "tokens")
	}
	// 所有手动期次的确认必须覆盖同一张表。按团队送审可以分开，最终入账只接受整表核验。
	if policy.ManualEnd != nil && in.Action == "confirm" {
		if err := checkFormConfirmation(v.Rows, selected); err != nil {
			return out, err
		}
	}
	if now.Before(start) {
		var err error
		policy, err = policyForStart(s, in.Org, start, now, selected[0].PeriodEnd)
		if err != nil {
			return out, err
		}
	}
	if now.Before(start) || in.Action == "preflight" || in.Action == "confirm" {
		if !now.Before(start) {
			policy.UserIDs = nil
		}
		if err := checkDispatchBudget(s, policy, selected); err != nil {
			return out, err
		}
	}
	if in.Action == "preflight" {
		out.ID = in.Receipt
		out.selected = selected
		return out, nil
	}
	// 确认只能引用本人对同一批次、同一版本做出的短期预检。上面已重算实时预算，预检本身不锁定额度。
	if in.Action == "confirm" {
		var receipt cycleReceipt
		found, err := s.Where("org=? AND actor=? AND receipt=?", in.Org, a.UserID, in.Previous).Get(&receipt)
		if err != nil {
			return out, err
		}
		before := StudioCommand{Action: "preflight", Org: in.Org, Tokens: in.Tokens, Reason: in.Reason, Receipt: in.Previous}
		if !found || receipt.Fingerprint != quotaFingerprint("preflight", a.UserID, before) || now.Sub(receipt.CreatedAt) > 15*time.Minute || now.Before(receipt.CreatedAt) {
			return out, monthlyError("monthly_conflict", "preflight")
		}
	}
	var run []BudgetCyclePeriod
	for _, r := range selected {
		var p BudgetCyclePeriod
		rev := policy.Revision
		if !now.Before(start) {
			found, err := s.Where("organization_id=? AND user_id=? AND start_at=? AND end_at=? AND NOT automatic AND status='blocked'", in.Org, r.User, start, r.PeriodEnd).Get(&p)
			if err != nil {
				return out, err
			}
			if !found {
				return out, monthlyError("monthly_conflict", "period")
			}
			// 归属错位曾导致暂停的空白周期，只能在用户恢复到发布名单的原团队后补发。已发放的周期禁止回写。
			if p.TeamID != r.Team {
				if p.Reason != "cycle_waiting" || !p.StartAt.Equal(start) {
					return out, monthlyError("monthly_conflict", "team")
				}
				p.TeamID, p.TeamName = r.Team, r.TeamName
				if _, err := s.ID(p.ID).Cols("team_id", "team_name").Update(&p); err != nil {
					return out, err
				}
			}
			rev = p.PolicyRevision
			run = append(run, p)
		}
		if r.AutoDefault && !r.entry.Verified {
			// 与本次统一确认一起提交核验标记，失败则回滚。不得伪造员工选择或补录记录。
			if _, err := s.Exec("UPDATE monthly_entries SET verified=true WHERE form_id=? AND user_id=? AND revision=?", r.Form, r.User, r.entry.Revision); err != nil {
				return out, err
			}
		}
		aw := r.award
		aw.FormID = r.Form
		aw.UserID = r.User
		aw.OptionID = r.entry.EffectiveOptionID
		aw.Revision++
		aw.EntryRevision = r.entry.Revision
		aw.PolicyRevision = rev
		aw.ApprovedBy = a.UserID
		aw.ConfirmedAt = &now
		aw.Decision = "confirmed"
		aw.DecisionReason = in.Reason
		var err error
		if aw.Revision == 1 {
			_, err = s.Insert(&aw)
		} else {
			_, err = s.Where("form_id=? AND user_id=?", r.Form, r.User).AllCols().Update(&aw)
		}
		if err != nil {
			return out, err
		}
		if _, err = s.Exec("UPDATE cycle_dispatches SET state='superseded',updated_at=? WHERE form_id=? AND user_id=? AND state='scheduled'", now, r.Form, r.User); err != nil {
			return out, err
		}
		d := CycleDispatch{Batch: out.ID, FormID: r.Form, UserID: r.User, Actor: a.UserID, Reason: in.Reason, Amount: r.Amount, State: "scheduled", CreatedAt: now, UpdatedAt: now}
		if _, err = s.Insert(&d); err != nil {
			return out, err
		}
	}
	if len(run) > 0 {
		// run 只包含已核验的非自动周期。同一人同一时段可能另有自动表，
		// 此处按人工组执行，避免补确认时改写发放方式并与已生效的自动周期冲突。
		return out, issuePeriodGroup(s, run, now, true)
	}
	return out, nil
}

// checkDispatchBudget 一次性投影同一期已确认和本次所选人员，保留父级费用与其他额度约束。
func checkDispatchBudget(s *xorm.Session, p BudgetCyclePolicy, rows []DispatchRow) error {
	nodes, err := quotaTree(s)
	if err != nil {
		return err
	}
	// 到期前投影本次和先前确认的选项。一个人只能贡献一次，不能先把项目下期的额度算进当期。
	var teams []Team
	if err = s.Where("organization_id=? AND cycle_mode IN ('fixed','plan')", p.OrganizationID).Find(&teams); err != nil {
		return err
	}
	plans := map[string]bool{}
	cache := map[string]MonthlyForm{}
	selected := map[string]bool{}
	for _, t := range teams {
		n := nodes["team:"+t.ID]
		if n == nil {
			continue
		}
		if len(rows) > 0 && rows[0].Start.Equal(p.NextRunAt) {
			base := t.CycleFixed
			n.Spend = 0
			n.PeriodStart = &p.NextRunAt
			n.Limit = &base
		}
		if t.CycleMode == "plan" {
			plans[t.ID] = true
		}
	}
	for _, r := range rows {
		selected[r.User] = true
		if plans[r.Team] {
			amt, er := poolContribution(s, r.Form, r.Option, cache)
			if er != nil {
				return er
			}
			n := nodes["team:"+r.Team]
			if n.Limit == nil {
				return monthlyError("budget_cycle_allocation", "pool")
			}
			*n.Limit += amt
		}
	}
	if err = applyBudgetHolds(s, nodes); err != nil {
		return err
	}
	var periods []BudgetCyclePeriod
	nextPeriod := p.Enabled && len(rows) > 0 && rows[0].Start.Equal(p.NextRunAt)
	if nextPeriod {
		// 未来周期中，发布名单需按选项确认。移除旧周期个人上限的投影，未确认成员不会沿用历史金额。
		members, e := cycleFormUsers(s, p.OrganizationID, p.NextRunAt)
		if e != nil {
			return e
		}
		for _, member := range members {
			if n := nodes["user:"+member]; n != nil {
				zero := 0.
				n.Limit = &zero
				n.Spend = 0
				n.PeriodStart = &p.NextRunAt
			}
		}
		if err = mergeFormUsers(s, &p, p.NextRunAt); err != nil {
			return err
		}
		// 本期补发只核对本期的余额，避免下一期已确认的名单覆盖当前额度。
		for _, id := range p.UserIDs {
			if !slices.Contains(members, id) {
				if n := nodes["user:"+id]; n != nil {
					base := budgetCycleBase(budgetCycleInput(&p), id)
					n.Limit = &base
					n.Spend = 0
					n.PeriodStart = &p.NextRunAt
				}
			}
			periods = append(periods, BudgetCyclePeriod{ID: id, OrganizationID: p.OrganizationID, UserID: id, Status: "blocked", StartAt: p.NextRunAt, PolicyRevision: p.Revision})
		}
	}
	if len(periods) > 0 {
		end, err := plannedCycleEnd(p)
		if err != nil {
			return err
		}
		for i := range periods {
			periods[i].EndAt = end
		}
		awards, err := confirmedBenefits(s, periods)
		if err != nil {
			return err
		}
		for i, r := range periods {
			if _, ok := awards[r.ID]; ok {
				if n := nodes["user:"+r.UserID]; n != nil {
					if parent := nodes[n.Parent]; parent != nil && plans[parent.ID] && !selected[r.UserID] && parent.Limit != nil {
						aw := awards[r.ID]
						contribution, er := poolContribution(s, aw.FormID, aw.OptionID, cache)
						if er != nil {
							return er
						}
						*parent.Limit += contribution
					}
					n.Limit = &periods[i].BaseBudget
					n.Spend = 0
				}
			}
		}
	}
	ids := []string{}
	for i, r := range rows {
		n := nodes["user:"+r.User]
		if n == nil || n.Parent != "team:"+r.Team {
			return monthlyError("monthly_cycle_member", "team")
		}
		n.Limit = &rows[i].Amount
		n.Spend = 0
		ids = append(ids, r.User)
	}
	if err := validateBulkUserBudgetTree(nodes, ids); err != nil {
		return monthlyError("budget_cycle_allocation", "amount")
	}
	return nil
}

// applyCycleRows 供调度器在组织事务中按期执行。分开处理老表和自动表，更新传入周期并记录团队汇总，错误交给外层回滚。
func applyCycleRows(s *xorm.Session, periods []BudgetCyclePeriod, now time.Time) error {
	return issuePeriodGroup(s, periods, now, false)
}

// issuePeriodGroup 根据发放台账分组处理当期人员，返回存储错误并由外层统一回滚。旧手工表与同日起止的自动表不能串用名单或复核权限。
func issuePeriodGroup(s *xorm.Session, periods []BudgetCyclePeriod, now time.Time, manualOnly bool) error {
	if len(periods) == 0 {
		return nil
	}
	var groups map[string][]automaticPart
	var err error
	if !manualOnly {
		groups, err = automaticGroups(s, periods, now)
		if err != nil {
			return err
		}
	}
	for i := range periods {
		if len(groups[periods[i].UserID]) > 0 && !periods[i].Automatic {
			periods[i].Automatic = true
			if _, err = s.ID(periods[i].ID).Cols("automatic").Update(&periods[i]); err != nil {
				return err
			}
		}
	}
	var other []BudgetCyclePeriod
	for _, p := range periods {
		if _, ok := groups[p.UserID]; !ok {
			other = append(other, p)
		}
	}
	if err = applyCycleRowsChecked(s, other, now); err != nil {
		return err
	}
	for i, j := 0, 0; i < len(periods); i++ {
		if _, ok := groups[periods[i].UserID]; !ok {
			periods[i] = other[j]
			j++
		}
	}
	if err = issueAutomatic(s, periods, groups, now); err != nil {
		return err
	}
	seen := map[string]bool{}
	for _, p := range periods {
		if p.TeamID != "" && !seen[p.TeamID] {
			seen[p.TeamID] = true
			var team Team
			ok, err := s.ID(p.TeamID).Get(&team)
			if err != nil {
				return err
			}
			if ok && team.OrganizationID == p.OrganizationID {
				if err := recordPool(s, p.OrganizationID, p.TeamID, now); err != nil {
					return err
				}
			}
		}
	}
	return nil
}

// applyCycleRowsChecked 在事务内执行实际发放或暂停，外层在全部结果落定后按团队保留一条汇总快照。
func applyCycleRowsChecked(s *xorm.Session, periods []BudgetCyclePeriod, now time.Time) error {
	if len(periods) == 0 {
		return nil
	}
	first := periods[0]
	var bindings []struct {
		UID          string `xorm:"'uid'"`
		FID          string `xorm:"'fid'"`
		Team         string
		Revision     int64
		FormRevision int64 `xorm:"'form_revision'"`
		Template     string
		Verified     bool
	}
	if err := s.SQL("SELECT e.user_id AS uid,e.form_id AS fid,e.team_id AS team,e.verified,e.revision,f.revision AS form_revision,f.template_id AS template FROM monthly_entries e JOIN monthly_forms f ON f.id=e.form_id WHERE f.studio AND f.linked AND f.auto_publisher='' AND NOT f.voided AND f.status='published' AND f.organization_id=? AND f.period_start=? AND f.period_end=?", first.OrganizationID, first.StartAt, first.EndAt).Find(&bindings); err != nil {
		return err
	}
	if len(bindings) == 0 {
		return budgetCycleApplyPeriods(s, periods)
	}
	idx := map[string]int{}
	for i, b := range bindings {
		idx[b.UID] = i
	}
	awards, err := confirmedBenefits(s, periods)
	if err != nil {
		return err
	}
	batch, err := loadBatchChecks(s, first.OrganizationID, now)
	if err != nil {
		return err
	}
	var legacy, approved []BudgetCyclePeriod
	actors := map[string]*monthlyAccess{}
	for i := range periods {
		p := &periods[i]
		k, ok := idx[p.UserID]
		if !ok {
			legacy = append(legacy, *p)
			continue
		}
		b := bindings[k]
		aw := awards[p.ID]
		valid := false
		proof := batchProof(&MonthlyForm{ID: b.FID, Revision: b.FormRevision, TemplateID: b.Template}, b.UID, b.Team, b.Revision)
		check := batch.state(b.FID, b.Team, proof)
		if b.Verified && aw.FormID == b.FID && b.Team == p.TeamID && (check == "" || check == "approved") {
			if _, done := actors[aw.ApprovedBy]; !done {
				a, er := monthlyAccessFor(s, Actor{Kind: "session", ID: aw.ApprovedBy}, first.OrganizationID)
				var e *MonthlyError
				if er != nil && !errors.As(er, &e) {
					return er
				}
				actors[aw.ApprovedBy] = a
			}
			if a := actors[aw.ApprovedBy]; a != nil {
				valid = a.allows("cycle.confirm", b.Team)
			}
		}
		if valid {
			approved = append(approved, *p)
			continue
		}
		p.Reason = "cycle_waiting"
		if _, err = s.ID(p.ID).Cols("reason").Update(p); err != nil {
			return err
		}
		if _, err = s.Exec("UPDATE cycle_dispatches SET state='failed',detail='cycle_waiting',updated_at=? WHERE form_id=? AND user_id=? AND state='scheduled'", now, b.FID, b.UID); err != nil {
			return err
		}
	}
	if len(legacy) > 0 {
		if err = budgetCycleApplyPeriods(s, legacy); err != nil {
			return err
		}
	}
	if len(approved) > 0 {
		if err = budgetCycleApplyPeriods(s, approved); err != nil {
			return err
		}
		for i := range approved {
			p := &approved[i]
			if p.Status == "blocked" && len(approved) > 1 {
				if err = budgetCycleApplyPeriods(s, approved[i:i+1]); err != nil {
					return err
				}
			}
			state := "applied"
			if p.Status != "active" {
				state = "failed"
				if _, err = s.Exec("UPDATE budget_cycle_periods SET reason='cycle_failed' WHERE id=?", p.ID); err != nil {
					return err
				}
			}
			aw := awards[p.ID]
			if state == "applied" {
				if _, err = s.Exec("UPDATE monthly_awards SET applied_at=? WHERE form_id=? AND user_id=?", now, aw.FormID, p.UserID); err != nil {
					return err
				}
			}
			if _, err = s.Exec("UPDATE cycle_dispatches SET state=?,detail=?,updated_at=? WHERE form_id=? AND user_id=? AND state='scheduled'", state, p.Reason, now, aw.FormID, p.UserID); err != nil {
				return err
			}
		}
	}
	final := map[string]BudgetCyclePeriod{}
	for _, ps := range [][]BudgetCyclePeriod{legacy, approved} {
		for _, p := range ps {
			final[p.ID] = p
		}
	}
	for i, p := range periods {
		if r, ok := final[p.ID]; ok {
			periods[i] = r
		}
	}
	return nil
}

// checkFormConfirmation 在确认事务中校验去重后的令牌集合。首次须覆盖完整发布快照，后续更正只允许处理未发的记录。
func checkFormConfirmation(all, selected []DispatchRow) error {
	if len(selected) == 0 {
		return monthlyError("monthly_invalid", "tokens")
	}
	head := selected[0]
	for _, r := range selected {
		if r.Form != head.Form {
			return monthlyError("monthly_conflict", "form")
		}
		if !r.Confirm || r.Partial {
			return monthlyError("monthly_forbidden", "cycle.confirm")
		}
	}
	if head.Whole {
		count := 0
		for _, r := range all {
			if r.Form == head.Form {
				count++
			}
		}
		if len(selected) != count {
			return monthlyError("monthly_conflict", "tokens")
		}
	}
	return nil
}
