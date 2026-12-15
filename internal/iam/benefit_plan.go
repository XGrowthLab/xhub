package iam

import (
	"context"
	"math"
	"slices"
	"strings"
	"time"

	"xorm.io/xorm"
)

// monthlyAward 为每人每表保存唯一确认版本，申请独立于已生效的数据，审批失败不会抹掉原方案。
type monthlyAward struct {
	FormID          string `xorm:"pk 'form_id'"`
	UserID          string `xorm:"pk 'user_id'"`
	Revision        int64
	OptionID        string `xorm:"'option_id'"`
	EntryRevision   int64
	PolicyRevision  int64
	ApprovedBy      string
	ConfirmedAt     *time.Time
	AppliedAt       *time.Time
	PeriodID        string `xorm:"'period_id'"`
	RequestedOption string
	RequestedBy     string
	RequestReason   string
	Decision        string
	DecisionReason  string
}

// TableName 供持久层识别确认记录表，不访问数据库。
func (monthlyAward) TableName() string { return "monthly_awards" }

// BenefitRow 为员工本人或组织管理员提供方案差异，行凭据只覆盖可变版本，不因持续消费而失效。
type BenefitRow struct {
	UserID    string     `json:"user_id"`
	Name      string     `json:"name"`
	Team      string     `json:"team"`
	Source    string     `json:"source"`
	Choice    string     `json:"choice"`
	Request   string     `json:"request,omitempty"`
	Reason    string     `json:"reason,omitempty"`
	Decision  string     `json:"decision,omitempty"`
	Note      string     `json:"note,omitempty"`
	Effective string     `json:"effective,omitempty"`
	AppliedAt *time.Time `json:"applied_at,omitempty"`
	Base      float64    `json:"base"`
	Extra     float64    `json:"extra"`
	Spend     float64    `json:"spend"`
	Held      float64    `json:"held"`
	Total     float64    `json:"total"`
	Balance   float64    `json:"balance"`
	State     string     `json:"state"`
	Version   string     `json:"version"`
	Override  bool       `json:"override"`
	CanDecide bool       `json:"can_decide"`
}

// BenefitPlan 仅向管理员提供上级容量，普通成员仅能看到自己的行。
type BenefitPlan struct {
	Rows     []BenefitRow    `json:"rows"`
	Capacity []CycleCapacity `json:"capacity,omitempty"`
	Admin    bool            `json:"admin"`
}

// BenefitInput 是带版本的批量确认或单人改选命令，服务端从冻结表单取金额。
type BenefitInput struct {
	Action   string            `json:"action"`
	Versions map[string]string `json:"versions"`
	Option   string            `json:"option,omitempty"`
	Reason   string            `json:"reason"`
}

// benefitSnapshot 一次读取所需的成员、周期、报销和可用额度，同一事务内用于预览和写入。
type benefitSnapshot struct {
	form    *MonthlyForm
	policy  BudgetCyclePolicy
	entries []MonthlyEntry
	awards  map[string]monthlyAward
	periods map[string]BudgetCyclePeriod
	nodes   map[string]*quotaNode
	spend   map[string]float64
	now     time.Time
	admin   bool
	actor   string
}

// benefitOption 在冻结的方案中按编号查找金额；空编号和未知编号没有可执行金额。
func benefitOption(f *MonthlyForm, id string) MonthlyOption {
	for _, o := range f.Options {
		if o.ID == id {
			return o
		}
	}
	return MonthlyOption{}
}

// readBenefits 为联动表单读取当前用户能看的行；不开放财务、人事按姓名查询他人预算的旁路。
func readBenefits(s *xorm.Session, by Actor, id string, now time.Time) (*benefitSnapshot, error) {
	f, a, err := monthlyReadForm(s, by, id)
	if err != nil {
		return nil, err
	}
	if f.Studio {
		return nil, monthlyError("monthly_forbidden", "studio")
	}
	if !f.Linked || f.Voided || f.Status != "published" {
		return nil, monthlyError("monthly_not_open", "form_id")
	}
	if !a.Admin && f.MyEntry == nil {
		return nil, monthlyError("monthly_forbidden", "user_id")
	}
	v := &benefitSnapshot{form: f, admin: a.Admin, actor: by.ID, now: now, awards: map[string]monthlyAward{}, periods: map[string]BudgetCyclePeriod{}, spend: map[string]float64{}}
	if _, err = s.ID(f.OrganizationID).Get(&v.policy); err != nil {
		return nil, err
	}
	if a.Admin {
		if err = s.Where("form_id=?", id).Asc("team_name", "name", "user_id").Find(&v.entries); err != nil {
			return nil, err
		}
	} else {
		v.entries = []MonthlyEntry{*f.MyEntry}
	}
	var awards []monthlyAward
	if !a.Admin {
		s.Where("user_id=?", by.ID)
	}
	if err = s.Where("form_id=?", id).Find(&awards); err != nil {
		return nil, err
	}
	for _, r := range awards {
		v.awards[r.UserID] = r
	}
	var periods []BudgetCyclePeriod
	if !a.Admin {
		s.Where("user_id=?", by.ID)
	}
	if err = s.Where("organization_id=? AND start_at=? AND end_at=?", f.OrganizationID, f.PeriodStart, f.PeriodEnd).Find(&periods); err != nil {
		return nil, err
	}
	for _, r := range periods {
		v.periods[r.UserID] = r
	}
	// 员工看自己的发放记录只读取个人预算和本期在途，避免扫描其他团队及所有密钥。
	if !v.admin {
		u, t, err := budgetCycleUserTeam(s, by.ID, f.OrganizationID)
		if err != nil {
			return nil, err
		}
		if u.BudgetPeriodStart != nil {
			s.Where("started_at>=?", *u.BudgetPeriodStart)
		}
		held, err := s.Where("user_id=?", by.ID).Sum(&BudgetReservation{}, "amount")
		if err != nil {
			return nil, err
		}
		v.spend[u.ID] = u.Spend
		v.nodes = map[string]*quotaNode{"user:" + u.ID: {Kind: "user", ID: u.ID, Parent: "team:" + t.ID, Spend: u.Spend + held, Limit: u.MaxBudget}}
		return v, nil
	}
	v.nodes, err = quotaTree(s)
	if err != nil {
		return nil, err
	}
	for _, e := range v.entries {
		if n := v.nodes["user:"+e.UserID]; n != nil {
			v.spend[e.UserID] = n.Spend
		}
	}
	if err = applyBudgetHolds(s, v.nodes); err != nil {
		return nil, err
	}
	if now.Before(f.PeriodStart) {
		if err = v.forecast(s); err != nil {
			return nil, err
		}
	}
	return v, nil
}

// forecast 将同组织同一期所有表单的有效确认叠加在原策略上，构造用于预览与确认的内存额度树。
// 未确认的其他表单沿用原策略，当前期消费仍计入上级，实际到账时由调度器再次验证。
func (v *benefitSnapshot) forecast(s *xorm.Session) error {
	p := v.policy
	original := budgetCycleInput(&p)
	periods := make([]BudgetCyclePeriod, 0, len(p.UserIDs))
	for _, id := range p.UserIDs {
		periods = append(periods, BudgetCyclePeriod{ID: id, UserID: id, OrganizationID: v.form.OrganizationID, StartAt: v.form.PeriodStart, EndAt: v.form.PeriodEnd, PolicyRevision: p.Revision, Status: "blocked", BaseBudget: budgetCycleBase(original, id)})
	}
	if _, err := confirmedBenefits(s, periods); err != nil {
		return err
	}
	for j := range periods {
		r := &periods[j]
		if n := v.nodes["user:"+r.UserID]; n != nil {
			n.Limit = &r.BaseBudget
			n.Spend = 0
		}
	}
	return nil
}

// row 根据当期已执行基础额分离独立调额，换方案只改基础差额；扣除账单和在途，负余额作为待处理例外。
func (v *benefitSnapshot) row(e MonthlyEntry) BenefitRow {
	id := e.UserID
	f := v.form
	a := v.awards[id]
	p := v.periods[id]
	monthlyEffectiveEntry(f, &e)
	r := BenefitRow{UserID: id, Name: e.Name, Team: e.TeamName, Source: e.Source, Choice: e.EffectiveOptionID, Request: a.RequestedOption, Reason: a.RequestReason, Decision: a.Decision, Note: a.DecisionReason, AppliedAt: a.AppliedAt, State: "review"}
	r.Version = quotaFingerprint("benefit", f.ID, []any{id, f.Revision, e.Revision, a.Revision, v.policy.Revision, p.ID, p.Revision, p.Status})
	r.CanDecide = v.admin && (r.Request == "" || a.RequestedBy != v.actor)
	if a.AppliedAt != nil {
		r.Effective = a.OptionID
	}
	next := v.now.Before(f.PeriodStart)
	if next || p.ID == "" {
		r.Base = budgetCycleBase(budgetCycleInput(&v.policy), id)
		r.Override = slices.ContainsFunc(v.policy.Overrides, func(o BudgetCycleOverride) bool { return o.UserID == id })
	} else {
		r.Base = p.BaseBudget
		if old := benefitOption(f, r.Effective).AmountUSD; old != nil {
			r.Base = *old
		}
		r.Extra = p.BaseBudget + p.Adjustment - r.Base
		if n := v.nodes["user:"+id]; n != nil && p.Status == "active" && v.now.Before(f.PeriodEnd) {
			r.Spend = v.spend[id]
			r.Held = math.Max(0, n.Spend-r.Spend)
		}
	}
	target := r.Choice
	if r.Request != "" {
		target = r.Request
	}
	amount := benefitOption(f, target).AmountUSD
	if amount != nil {
		r.Total = *amount + r.Extra
	}
	r.Balance = r.Total - r.Spend - r.Held
	n := v.nodes["user:"+id]
	switch {
	case !v.now.Before(f.PeriodEnd):
		r.State = "ended"
	case v.now.Before(f.ClosesAt):
		r.State = "collecting"
	case n == nil || n.Parent != "team:"+e.TeamID || amount == nil:
		r.State = "blocked"
	case next && (!v.policy.Enabled || !v.policy.NextRunAt.Equal(f.PeriodStart) || !slices.Contains(v.policy.UserIDs, id)):
		r.State = "blocked"
	case !next && (p.Status != "active" || p.TeamID != e.TeamID):
		r.State = "blocked"
	case r.Request == "" && a.EntryRevision == e.Revision && a.OptionID == r.Choice && a.AppliedAt != nil:
		r.State = "applied"
	case r.Request == "" && a.EntryRevision == e.Revision && a.OptionID == r.Choice && a.PolicyRevision == v.policy.Revision && next:
		r.State = "scheduled"
	case r.Balance < -1e-9 || !budgetCycleAmount(r.Total):
		r.State = "exception"
	case r.Request != "":
		r.State = "requested"
	}
	return r
}

// plan 为发放预览模拟所选人员与未参与成员的完整额度树；管理页面显示组织与团队缺口，写入时再验。
func (v *benefitSnapshot) plan() BenefitPlan {
	out := BenefitPlan{Admin: v.admin, Rows: []BenefitRow{}}
	teams := map[string]string{}
	for _, e := range v.entries {
		out.Rows = append(out.Rows, v.row(e))
		teams[e.TeamID] = e.TeamName
	}
	if v.admin {
		for _, r := range out.Rows {
			if n := v.nodes["user:"+r.UserID]; n != nil && r.State != "blocked" && r.State != "ended" {
				x := r.Total
				n.Limit = &x
			}
		}
		out.Capacity = cycleCapacity(v.nodes, v.form.OrganizationID, teams)
	}
	return out
}

// MonthlyBenefits 为已发布联动表单返回一致的待发名单，普通员工只读个人快照，不修改额度。
func (db *DB) MonthlyBenefits(ctx context.Context, by Actor, id string) (*BenefitPlan, error) {
	s := db.session(ctx)
	defer s.Close()
	if err := s.Begin(); err != nil {
		return nil, err
	}
	defer s.Rollback()
	if _, err := s.Exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"); err != nil {
		return nil, err
	}
	v, err := readBenefits(s, by, id, db.BudgetCycleNow())
	if err != nil {
		return nil, err
	}
	p := v.plan()
	return &p, nil
}

// ChangeBenefits 由员工提交本人改选，或组织管理员按行凭据确认、拒绝；任一旧版本或校验失败整批回滚。
func (db *DB) ChangeBenefits(ctx context.Context, by Actor, id string, in BenefitInput) error {
	in.Reason = strings.TrimSpace(in.Reason)
	if len(in.Versions) == 0 || !quotaText(in.Reason, 1000, true) || !slices.Contains([]string{"confirm", "reject", "request"}, in.Action) {
		return monthlyError("monthly_invalid", "reason")
	}
	return db.tx(ctx, func(s *xorm.Session) error {
		v, err := readBenefits(s, by, id, db.BudgetCycleNow())
		if err != nil {
			return err
		}
		if v.form.Studio {
			return monthlyError("monthly_forbidden", "workflow")
		}
		if !v.admin && in.Action != "request" {
			return monthlyError("monthly_forbidden", "benefits")
		}
		if in.Action == "request" && (len(in.Versions) != 1 || in.Versions[by.ID] == "") {
			return monthlyError("monthly_forbidden", "user_id")
		}
		var decreases, increases []MonthlyEntry
		var members []MonthlyMember
		future := in.Action == "confirm" && v.now.Before(v.form.PeriodStart)
		for _, e := range v.entries {
			version, ok := in.Versions[e.UserID]
			if !ok {
				continue
			}
			r := v.row(e)
			if version != r.Version {
				return monthlyError("monthly_conflict", "revision")
			}
			if future {
				members = append(members, MonthlyMember{ID: e.UserID, TeamID: e.TeamID})
				if n := v.nodes["user:"+e.UserID]; n != nil {
					n.Limit = &r.Total
				}
			}
			// 保持输入顺序分两组，仅计算一次差额，避免排序时重复计算整行版本。
			if r.Total < r.Base+r.Extra {
				decreases = append(decreases, e)
			} else {
				increases = append(increases, e)
			}
		}
		if len(decreases)+len(increases) != len(in.Versions) {
			return monthlyError("monthly_forbidden", "user_id")
		}
		if future {
			if err = checkLinkedPeriod(s, v.form, members, v.now); err != nil {
				return err
			}
			if err = validateBulkUserBudgetTree(v.nodes, v.policy.UserIDs); err != nil {
				return monthlyError("budget_cycle_allocation", "amount")
			}
		}
		for _, e := range append(decreases, increases...) {
			if err = v.change(s, by, e, in); err != nil {
				return err
			}
		}
		return nil
	})
}
