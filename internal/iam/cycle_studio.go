package iam

import (
	"context"
	"slices"
	"strings"
	"time"

	"xorm.io/xorm"
)

// StudioCommand 描述一次明确的管理动作。客户端只提交选择、理由与读版本，金额与归属必须在写事务里重新计算。
type StudioCommand struct {
	DirectWindow bool             `json:"direct_window,omitempty"` // 仅管理员可在旧版方案内直接指定时间，不修改其他方案的日期。
	Month        string           `json:"month,omitempty"`
	Member       string           `json:"member,omitempty"`
	Funding      string           `json:"funding,omitempty"`
	Org          string           `json:"organization_id"`
	Action       string           `json:"action"`
	Receipt      string           `json:"receipt"`
	ID           string           `json:"id"`
	Form         string           `json:"form"`
	Team         string           `json:"team"`
	Kind         string           `json:"kind"`
	Name         string           `json:"name"`
	Spec         TemplateSpec     `json:"spec"`
	Template     string           `json:"template"`
	Replacements []ReviewerChange `json:"replacements,omitempty"`
	Previous     string           `json:"previous"`
	End          *time.Time       `json:"end,omitempty"`
	Start        *time.Time       `json:"start,omitempty"`
	Until        *time.Time       `json:"until"`
	Version      int64            `json:"version"`
	Tokens       []string         `json:"tokens"`
	Reason       string           `json:"reason"`
	Option       string           `json:"option"`
	Amount       float64          `json:"amount"`
	// 累计模式下未传值表示恢复原预算。显式清空必须单独声明，以区分零预算和不限额。
	CumulativeLimit *float64 `json:"cumulative_limit,omitempty"`
	ClearLimit      bool     `json:"clear_limit,omitempty"`
}

// RouteStage 返回申请人本次可见审批路径上的姓名，不提供组织目录、登录邮箱或额外权限。
type RouteStage struct {
	Self          bool     `json:"self,omitempty"`
	Name          string   `json:"name"`
	Mode          string   `json:"mode"`
	ApproverNames []string `json:"approver_names,omitempty"`
	Reviewers     int      `json:"reviewers"`
}

// StudioResult 为写入回执或只读预览，预览结果不进入写入回执表。
type StudioResult struct {
	Trend    []PoolSample `json:"trend,omitempty"`
	Path     []RouteStage `json:"path,omitempty"`
	FlowName string       `json:"flow_name,omitempty"`
	ID       string       `json:"id"`
	Count    int          `json:"count"`
	selected []DispatchRow
}
type cycleReceipt struct {
	Org         string
	Receipt     string
	Actor       string
	Fingerprint string
	Response    StudioResult `xorm:"json"`
	CreatedAt   time.Time
}

// TableName 返回按租户隔离的写入回执表。
func (cycleReceipt) TableName() string { return "cycle_receipts" }

// poolRequestTarget 是只有提额权时的团队选择项。只透露是否可以申请，不回传额度、消费、人数及时间范围。
type poolRequestTarget struct {
	Team  string `json:"team"`
	Name  string `json:"name"`
	Block string `json:"request_block"`
}

// requestTarget 为工作区构造指定团队的提额入口。p 是读库结果，返回值只保留团队标识、名称和不可申请的原因。
// 不传入任何表单数据；实际申请时 newCycleTicket 仍按当前权限与余额独立复核。
func requestTarget(p CyclePool) poolRequestTarget {
	t := poolRequestTarget{Team: p.Team, Name: p.Name}
	if p.Mode == "monthly" {
		return t
	}
	if p.Mode == "cumulative" {
		t.Block = "cumulative"
	} else if p.Count == 0 {
		t.Block = "inactive"
	}
	return t
}

// CycleStudioView 仅含当前用户有权看到的模板、待办、发放记录和当前周期信息。
type CycleStudioView struct {
	RequestRoutes requestRoutes       `json:"request_routes"`
	Wallet        *CreditView         `json:"wallet,omitempty"`
	CanActivate   bool                `json:"can_activate,omitempty"`
	Balance       *combinedBalance    `json:"balance,omitempty"`
	Resources     []TeamModelScope    `json:"resources"`
	Templates     []CycleTemplate     `json:"templates"`
	Links         []CycleLink         `json:"links"`
	Rows          []DispatchRow       `json:"rows"`
	History       []CycleDispatch     `json:"history"`
	Tickets       []CycleTicket       `json:"tickets"`
	PoolRequests  []poolRequestTarget `json:"pool_requests,omitempty"`
	PoolOptions   []CyclePool         `json:"pool_options,omitempty"`
	Pools         []CyclePool         `json:"pools"`
	Presets       []CycleWindow       `json:"presets,omitempty"`
	Windows       []CycleWindow       `json:"windows,omitempty"`
	Next          *time.Time          `json:"next,omitempty"`
	End           *time.Time          `json:"end,omitempty"`
}

// TeamModelScope 只返回授权团队在管理面配置的公开模型名，不含凭据、端点或调用权。
type TeamModelScope struct {
	Team   string   `json:"team"`
	Name   string   `json:"name"`
	Models []string `json:"models"`
}

// CycleStudio 在一致快照中加载组织工作区。每类资源单独求交，不把表单读取扩展为预算或审批权限。
func (db *DB) CycleStudio(ctx context.Context, by Actor, org string) (*CycleStudioView, error) {
	s := db.session(ctx)
	defer s.Close()
	if err := s.Begin(); err != nil {
		return nil, err
	}
	defer s.Rollback()
	if _, err := s.Exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"); err != nil {
		return nil, err
	}
	a, err := monthlyAccessFor(s, by, org)
	if err != nil {
		return nil, err
	}
	now := db.BudgetCycleNow()
	v := &CycleStudioView{Resources: []TeamModelScope{}, Templates: []CycleTemplate{}, Links: []CycleLink{}, Rows: []DispatchRow{}, History: []CycleDispatch{}, Tickets: []CycleTicket{}, Pools: []CyclePool{}}
	var p BudgetCyclePolicy
	ok, err := s.ID(org).Get(&p)
	if err != nil {
		return nil, err
	}
	if ok {
		v.Windows, err = upcomingWindows(s, org, p, now)
		if err != nil {
			return nil, err
		}
		if !a.Monthly && a.Admin && p.ManualEnd != nil {
			v.Presets, err = readCycleWindows(s, org, p, now, true, true)
			if err != nil {
				return nil, err
			}
		}
		if len(v.Windows) > 0 {
			v.Next, v.End = &v.Windows[0].Start, &v.Windows[0].End
		}
	}
	v.CanActivate = a.System && !a.Monthly
	if a.Monthly {
		v.Wallet, err = creditDashboard(s, a, now)
		if err != nil {
			return nil, err
		}
		v.Windows = nil
		v.Next, v.End = nil, nil
	}
	if err = loadTemplates(s, a, v); err != nil {
		return nil, err
	}
	if err = dispatchView(s, a, &p, now, v); err != nil {
		return nil, err
	}
	if err = ticketView(s, a, now, v); err != nil {
		return nil, err
	}
	v.RequestRoutes, err = requestRouteView(s, a, v)
	if err != nil {
		return nil, err
	}
	return v, nil
}

// ChangeCycleStudio 统一串行管理写入、账单和幂等凭证。同一凭证改参、换执行人或跨版本重复确认均拒绝。
// 成功只返回对象编号，失败回滚全部状态；异步投影失败另存可重试的执行记录。
func (db *DB) ChangeCycleStudio(ctx context.Context, by Actor, in StudioCommand) (StudioResult, error) {
	var out StudioResult
	if !monthlyOptionID.MatchString(in.Receipt) || !quotaText(in.Reason, 1000, false) || !budgetCycleAmount(in.Amount) {
		return out, monthlyError("monthly_invalid", "receipt")
	}
	if in.Action == "pool_history" {
		return db.poolHistory(ctx, by, in)
	}
	if in.Action == "preview" {
		// 预览使用只读快照，复用提交时的权限/人数/限额校验，但不会创建单据、重置预算或占用改选次数。
		if in.Kind != "change" && in.Kind != "increase" && in.Kind != "department" {
			return out, monthlyError("monthly_invalid", "kind")
		}
		s := db.session(ctx)
		defer s.Close()
		if err := s.Begin(); err != nil {
			return out, err
		}
		defer s.Rollback()
		if _, err := s.Exec("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"); err != nil {
			return out, err
		}
		a, err := monthlyAccessFor(s, by, in.Org)
		if err != nil {
			return out, err
		}
		t, err := newCycleTicket(s, a, in, db.BudgetCycleNow())
		if err != nil {
			return out, err
		}
		out.ID = t.Payload.Template
		out.FlowName = t.Payload.TemplateName
		names, err := workflowNames(s, in.Org, []CycleTicket{*t})
		if err != nil {
			return out, err
		}
		for _, step := range t.Payload.Steps {
			out.Path = append(out.Path, RouteStage{Self: slices.Contains(step.Reviewers, a.UserID), Name: step.Name, Mode: step.Mode, Reviewers: len(step.Reviewers), ApproverNames: pathNames(step.Reviewers, names)})
		}
		return out, nil
	}
	err := db.tx(ctx, func(s *xorm.Session) error {
		a, err := monthlyAccessFor(s, by, in.Org)
		if err != nil {
			return err
		}
		var old cycleReceipt
		fp := quotaFingerprint(in.Action, by.ID, in)
		ok, err := s.Where("org=? AND receipt=?", in.Org, in.Receipt).Get(&old)
		if err != nil {
			return err
		}
		if ok {
			if old.Actor != by.ID || old.Fingerprint != fp {
				return monthlyError("monthly_conflict", "receipt")
			}
			out = old.Response
			return nil
		}
		now := db.BudgetCycleNow()
		if a.Monthly && (in.Action == "bind" || in.Action == "unbind" || in.Action == "remove_window") {
			return monthlyError("monthly_invalid", "quota_month")
		}
		switch in.Action {
		case "enable_monthly", "grant":
			out.ID, err = creditCommand(s, a, in, now)
		case "remove_window":
			out.ID = in.Org
			err = removeDatePreset(s, a, in, now)
		case "pool_policy":
			out.ID = in.Team
			if a.Monthly {
				return monthlyError("budget_cycle_managed", "team")
			}
			err = saveTeamPool(s, a, in, now)
		case "template", "bind", "unbind", "link", "remove_template":
			out.ID, err = templateCommand(s, a, in, now)
		case "preflight", "verify", "confirm", "retry":
			out, err = dispatchCommand(s, a, in, now)
		case "submit", "approve", "reject", "override_approve", "override_reject", "withdraw", "reassign", "resume":
			out.ID, err = ticketCommand(s, a, in, now)
		default:
			return monthlyError("monthly_invalid", "action")
		}
		if err != nil {
			return err
		}
		row := cycleReceipt{Org: in.Org, Receipt: in.Receipt, Actor: by.ID, Fingerprint: fp, Response: out, CreatedAt: now}
		if _, err = s.Insert(&row); err != nil {
			return err
		}
		return writeAudit(s, by, Audit{Action: "cycle.studio." + in.Action, ObjectID: out.ID, ObjectType: "cycle_studio", TeamID: in.Team, Detail: map[string]any{"organization_id": in.Org, "form": in.Form, "kind": in.Kind, "receipt": in.Receipt, "version": in.Version, "template": in.Template, "previous": in.Previous, "amount": in.Amount, "reason": in.Reason, "count": out.Count, "time": now, "start": in.Start, "end": in.End}})
	})
	return out, err
}

type TemplateSpec struct {
	Bundle  *MonthlyFormInput `json:"bundle,omitempty"`
	Teams   []string          `json:"team_ids,omitempty"`
	Users   []string          `json:"user_ids,omitempty"`
	Options []MonthlyOption   `json:"options,omitempty"`
	Default string            `json:"default,omitempty"`
	Steps   []StudioStep      `json:"steps,omitempty"`
}

// CycleTemplate 是不可变配置的一个版本。Archived 只影响今后是否可选，原方案已保存自己的选项和名单。
type CycleTemplate struct {
	Archived bool         `json:"-"`
	ID       string       `xorm:"pk 'id'" json:"id"`
	Org      string       `json:"-"`
	Kind     string       `json:"kind"`
	Name     string       `json:"name"`
	Version  int64        `json:"version"`
	Spec     TemplateSpec `xorm:"json" json:"spec"`
}

// TableName 为不可变的方案或审批模板版本返回对应表名。
func (CycleTemplate) TableName() string { return "cycle_templates" }

type CycleLink struct {
	Org         string `json:"-"`
	TriggerName string `xorm:"'trigger_name'" json:"trigger"`
	Scope       string `json:"scope"`
	TemplateID  string `xorm:"'template_id'" json:"template"`
}

// TableName 返回触发条件与生效模板之间的唯一映射表。
func (CycleLink) TableName() string { return "cycle_links" }

// loadTemplates 在管理界面只公开当前有权配置的模板，普通员工不能通过模板接口枚举审批人。
func loadTemplates(s *xorm.Session, a *monthlyAccess, v *CycleStudioView) error {
	var kinds []string
	writers, allowedTeams := a.scope("form.write")
	if all, ids := a.scope("cycle.confirm"); all || len(ids) > 0 || writers || len(allowedTeams) > 0 {
		kinds = append(kinds, "plan")
	}
	if a.allows("workflow.manage", "") {
		kinds = append(kinds, "flow")
		if err := s.Where("org=? AND trigger_name IN ('increase','department','change')", a.OrganizationID).Find(&v.Links); err != nil {
			return err
		}
	}
	if all, teams := a.scope("form.write"); all || len(teams) > 0 {
		kinds = append(kinds, "audience", "bundle")
	}
	if len(kinds) == 0 {
		return nil
	}
	if err := s.Where("org=? AND NOT archived", a.OrganizationID).In("kind", kinds).Asc("name").Desc("version").Find(&v.Templates); err != nil {
		return err
	}
	return filterAudiences(s, a, v)
}

// validStudioSpec 复用表单字段校验，约束模板类型及每人部门计入额，不通过显示名称推断权益。
func validStudioSpec(in StudioCommand, now time.Time) error {
	if !quotaText(in.Name, 80, true) || len(in.Spec.Teams)+len(in.Spec.Users) > 0 {
		return monthlyError("monthly_invalid", "name")
	}
	if in.Kind == "flow" && len(in.Spec.Options) == 0 {
		return validStudioSteps(in.Spec.Steps)
	}
	if in.Kind != "plan" || len(in.Spec.Steps) > 0 {
		return monthlyError("monthly_invalid", "kind")
	}
	start := now.Add(24 * time.Hour).UTC()
	// 纯收集组无需填写金额。部分项目填有金额时仍按发放组整组验证，避免空值被推断成零。
	money := slices.ContainsFunc(in.Spec.Options, func(o MonthlyOption) bool { return o.AmountUSD != nil || o.PoolUSD != nil })
	_, err := validateMonthlyForm(MonthlyFormInput{Title: in.Name, Linked: money, Timezone: "UTC", Month: start.Format("2006-01"), OpensAt: now, ClosesAt: start, PeriodStart: start, PeriodEnd: start.AddDate(0, 1, 0), Options: in.Spec.Options, DefaultOptionID: in.Spec.Default})
	pool := 0
	for _, o := range in.Spec.Options {
		if o.PoolUSD != nil {
			pool++
		}
	}
	if in.Spec.Default == "" {
		return monthlyError("monthly_invalid", "default_option_id")
	}
	if pool > 0 && pool != len(in.Spec.Options) {
		return monthlyError("monthly_invalid", "pool_usd")
	}
	return err
}

// templateCommand 在工作台或表单保存事务内按授权 a 执行模板、审批关联和草稿绑定命令 in。
// 使用领域时钟 now 校验日期，返回受影响的资源编号。手填时间同步更新一次性调度，错误交由调用方回滚。
func templateCommand(s *xorm.Session, a *monthlyAccess, in StudioCommand, now time.Time) (string, error) {
	if in.Action == "remove_template" || (in.Action == "template" && in.ID != "") {
		prior, err := editablePreset(s, a, in)
		if err != nil {
			return "", err
		}
		if in.Action == "remove_template" || strings.TrimSpace(in.Name) != prior.Name {
			// 以新名称编辑也要撤下旧列表项，重名冲突或参数错误将回滚。
			if _, err = s.Exec("UPDATE cycle_templates SET archived=true WHERE org=? AND kind=? AND name=? AND NOT archived", in.Org, prior.Kind, prior.Name); err != nil {
				return "", err
			}
			if in.Action == "remove_template" {
				return prior.ID, nil
			}
			in.Version = 0
		}
	}
	if in.Action == "template" {
		if in.Kind == "bundle" {
			return saveBundle(s, a, in)
		}
		if in.Spec.Bundle != nil {
			return "", monthlyError("monthly_invalid", "spec")
		}
		if in.Kind == "audience" {
			return saveAudience(s, a, in)
		}
		if (in.Kind == "plan" && !canEditOptions(a, in.Spec)) || (in.Kind != "plan" && !a.allows("workflow.manage", "")) {
			return "", monthlyError("monthly_forbidden", "template")
		}
		in.Name = strings.TrimSpace(in.Name)
		if err := validStudioSpec(in, now); err != nil {
			return "", err
		}
		var last CycleTemplate
		if _, err := s.Where("org=? AND name=? AND kind=?", in.Org, in.Name, in.Kind).Desc("version").Get(&last); err != nil {
			return "", err
		}
		// 核对被替换的旧版本，防止只有组卷权限的人借用原名覆盖金额组选项。
		if in.Kind == "plan" && last.ID != "" && !last.Archived && !canEditOptions(a, last.Spec) {
			return "", monthlyError("monthly_forbidden", "template")
		}
		if in.Kind == "plan" && a.Monthly && slices.ContainsFunc(in.Spec.Options, func(o MonthlyOption) bool { return o.AmountUSD != nil }) {
			if err := creditOptions(in.Spec.Options, in.Spec.Default); err != nil {
				return "", err
			}
		}
		if !presetVersionMatches(last, in.Version) {
			return "", monthlyError("monthly_conflict", "version")
		}
		t := CycleTemplate{ID: newID(), Org: in.Org, Kind: in.Kind, Name: in.Name, Spec: in.Spec, Version: last.Version + 1}
		_, err := s.Insert(&t)
		// 同名修订让后续申请使用新流程，不改写进行中单据已冻结的节点和表决。
		if err == nil && in.Kind == "flow" && last.Version > 0 {
			_, err = s.Exec("UPDATE cycle_links SET template_id=? WHERE org=? AND template_id IN (SELECT id FROM cycle_templates WHERE org=? AND kind='flow' AND name=?)", t.ID, in.Org, in.Org, t.Name)
		}
		return t.ID, err
	}
	var t CycleTemplate
	if in.Action != "unbind" {
		ok, err := s.Where("org=? AND id=?", in.Org, in.Template).Get(&t)
		if err != nil {
			return "", err
		}
		if !ok {
			return "", monthlyError("monthly_not_found", "template")
		}
		if t.Archived {
			if err = allowSavedOptions(s, a, t, in.Previous); err != nil {
				return "", err
			}
		}
	}
	if in.Action == "link" {
		if !a.allows("workflow.manage", "") || t.Kind != "flow" {
			return "", monthlyError("monthly_forbidden", "workflow")
		}
		if !slices.Contains([]string{"change", "increase", "department"}, in.Kind) {
			return "", monthlyError("monthly_invalid", "kind")
		}
		// 选择后到保存之间若模板已修订，拒绝把新申请重新指向过期流程，要求管理员按最新人员重新核对。
		if stale, er := s.Where("org=? AND kind='flow' AND name=? AND version>?", in.Org, t.Name, t.Version).Exist(new(CycleTemplate)); er != nil {
			return "", er
		} else if stale {
			return "", monthlyError("monthly_conflict", "template")
		}
		scope := "org"
		if in.Form != "" {
			// 月度个人提额使用当前团队的可分配余额，只允许在组织或团队上配置。
			if in.Kind == "department" || (a.Monthly && in.Kind == "increase") {
				return "", monthlyError("monthly_invalid", "form")
			}
			var f MonthlyForm
			ok, err := s.Where("organization_id=? AND id=? AND studio AND NOT voided", in.Org, in.Form).Get(&f)
			if err != nil {
				return "", err
			}
			// 独立问卷和未开放改选的定向方案不能关联永远不会触发的审批。存量已发布方案沿用原改选规则。
			if !ok || in.Team != "" || !f.Linked || (in.Kind == "change" && !f.changeEnabled()) {
				return "", monthlyError("monthly_invalid", "form")
			}
			scope = "form:" + in.Form
		} else if in.Team != "" {
			if err := validateMonthlyTeams(s, in.Org, []string{in.Team}); err != nil {
				return "", err
			}
			scope = "team:" + in.Team
		}
		prev := CycleLink{}
		ok, err := s.Where("org=? AND trigger_name=? AND scope=?", in.Org, in.Kind, scope).Get(&prev)
		if err != nil {
			return "", err
		}
		if prev.TemplateID != in.Previous {
			return "", monthlyError("monthly_conflict", "template")
		}
		if ok {
			_, err = s.Exec("UPDATE cycle_links SET template_id=? WHERE org=? AND trigger_name=? AND scope=?", t.ID, in.Org, in.Kind, scope)
		} else {
			_, err = s.Insert(&CycleLink{Org: in.Org, Scope: scope, TriggerName: in.Kind, TemplateID: t.ID})
		}
		return t.ID, err
	}
	f, _, err := monthlyReadForm(s, Actor{Kind: "session", ID: a.UserID}, in.Form)
	if err != nil {
		return "", err
	}
	if f.OrganizationID != in.Org || !a.covers("cycle.confirm", f) {
		return "", monthlyError("monthly_forbidden", "cycle.confirm")
	}
	if !f.Studio || f.Status != "draft" || f.Revision != in.Version {
		return "", monthlyError("monthly_conflict", "revision")
	}
	f.Linked = in.Action == "bind"
	f.TemplateID = t.ID
	f.ChangeUntil = nil
	if f.QuotaMonth != "" || a.Monthly && f.Linked {
		return "", monthlyError("monthly_invalid", "quota_month")
	}
	if f.Linked {
		if slices.ContainsFunc(t.Spec.Options, func(o MonthlyOption) bool { return o.AmountUSD == nil }) {
			return "", monthlyError("monthly_invalid", "amount_usd")
		}
		var p BudgetCyclePolicy
		ok, err := s.ID(in.Org).Get(&p)
		if err != nil {
			return "", err
		}
		if in.DirectWindow {
			// 新日期只属于这张草稿。沿用管理员才能创建日期的限制，不接管固定名单、循环规则或未完成的到期任务。
			if !a.Admin {
				return "", monthlyError("monthly_forbidden", "budget_cycle")
			}
			if ok && (len(p.UserIDs) > 0 || (p.Enabled && (p.ManualEnd == nil || p.StopAfter != nil || !p.NextRunAt.After(now)))) {
				return "", monthlyError("monthly_conflict", "schedule")
			}
			input := BudgetCycleInput{FromForms: true, Enabled: true, ManualStart: in.Start, ManualEnd: in.End, Schedule: BudgetCycleSchedule{Timezone: "Asia/Shanghai"}}
			if err := normalizeManualCycle(&input); err != nil {
				return "", err
			}
			ok = true
			p = BudgetCyclePolicy{Enabled: true, NextRunAt: *input.ManualStart, EffectiveAt: *input.ManualStart, ManualEnd: input.ManualEnd}
		} else {
			// 旧绑定请求没有显式指定日期，仅在确有唯一待选期次时兼容。多期不得代替经办人猜测。
			if in.Start == nil && p.ManualEnd != nil {
				list, er := upcomingWindows(s, in.Org, p, now)
				if er != nil {
					return "", er
				}
				if len(list) != 1 {
					return "", monthlyError("monthly_cycle_mismatch", "period_start")
				}
				in.Start = &list[0].Start
			}
			if in.Start != nil {
				var ends []time.Time
				if in.End != nil {
					ends = append(ends, *in.End)
				}
				// 新套用只能选择仍在库中的模板。已有草稿和发布记录按各自的日期执行。
				list, er := upcomingWindows(s, in.Org, p, now)
				if er != nil {
					return "", er
				}
				p = projectWindow(p, list, *in.Start, ends...)
			}
		}
		if !ok || !p.Enabled || p.StopAfter != nil || !p.NextRunAt.After(now) || f.ClosesAt.After(p.NextRunAt) || t.Kind != "plan" {
			return "", monthlyError("monthly_cycle_mismatch", "period_start")
		}
		end, err := plannedCycleEnd(p)
		if err != nil {
			return "", err
		}
		f.PeriodStart = p.NextRunAt
		f.PeriodEnd = end
		z, err := time.LoadLocation("Asia/Shanghai")
		if err != nil {
			return "", err
		}
		f.Month = p.NextRunAt.In(z).Format("2006-01")
		if in.Until != nil && (in.Until.Before(p.NextRunAt) || in.Until.After(end)) {
			return "", monthlyError("monthly_invalid", "until")
		}
		f.ChangeUntil = in.Until
		f.Options = t.Spec.Options
		f.DefaultOptionID = t.Spec.Default
	}
	f.Revision++
	_, err = s.ID(f.ID).Cols("revision", "linked", "template_id", "change_until", "period_start", "period_end", "month", "options", "default_option_id").Update(f)
	if err == nil && f.Linked && in.DirectWindow {
		// 在同一事务写入不可复用的执行区间。调度器只读取已关联方案，发布前不纳入人员或发放。
		if _, err = s.Exec(`INSERT INTO budget_cycle_windows(organization_id,start_at,end_at,revision,is_preset)
            VALUES(?,?,?,?,false) ON CONFLICT DO NOTHING`, f.OrganizationID, f.PeriodStart, f.PeriodEnd, f.Revision); err == nil {
			err = scheduleCredits(s, f.OrganizationID, now)
		}
	}
	return f.ID, err
}
