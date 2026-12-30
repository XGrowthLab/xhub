package iam

import (
	"context"
	"errors"
	"reflect"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"xorm.io/xorm"
)

// ListMonthlyForms 查询一个组织的表单；mine=true 仅返回本人参与的已发布周期，管理列表仍按每份表单的实时范围过滤。
// ctx/by/orgID 为会话及组织边界；返回空切片或领域错误，不跨组织查询，不写任何数据。
func (db *DB) ListMonthlyForms(ctx context.Context, by Actor, orgID string, mine bool) ([]MonthlyForm, error) {
	s := db.session(ctx)
	defer s.Close()
	if _, err := monthlyAccessFor(s, by, orgID); err != nil {
		return nil, err
	}
	forms := []MonthlyForm{}
	query := s.Where("organization_id=?", orgID)
	if mine {
		query.And("status='published' AND NOT voided AND EXISTS(SELECT 1 FROM monthly_entries e WHERE e.form_id=monthly_forms.id AND e.user_id=?)", by.ID)
	}
	if err := query.Desc("period_start", "created_at").Limit(1001).Find(&forms); err != nil {
		return nil, err
	}
	if len(forms) > 1000 {
		return nil, monthlyError("monthly_form_limit", "forms")
	}
	out := []MonthlyForm{}
	for _, f := range forms {
		got, access, err := monthlyReadForm(s, by, f.ID)
		if err != nil {
			var e *MonthlyError
			if errors.As(err, &e) && e.Code == "monthly_forbidden" {
				continue
			}
			return nil, err
		}
		if err = monthlyVisibleForm(s, got, access); err != nil {
			return nil, err
		}
		out = append(out, *got)
	}
	return out, nil
}

// GetMonthlyForm 返回可见表单、本人答卷和实时动作列表；公开读取入口使用，禁止把不可达表单用于推断他人归属。
func (db *DB) GetMonthlyForm(ctx context.Context, by Actor, id string) (*MonthlyForm, error) {
	s := db.session(ctx)
	defer s.Close()
	f, a, err := monthlyReadForm(s, by, id)
	if err != nil {
		return nil, err
	}
	if f.Studio && f.Status == "draft" && a.covers("form.publish", f) {
		if err = monthlyPreviewAudience(s, f, a, db.BudgetCycleNow()); err != nil {
			return nil, err
		}
	}
	if err = monthlyVisibleForm(s, f, a); err != nil {
		return nil, err
	}
	return f, nil
}

// monthlyPreviewAudience 仅用于单个有发布权的草稿详情。名单按实时组织过滤，跨团队不可见的冲突只提示成员；正式发布仍在写事务里复核。
func monthlyPreviewAudience(s *xorm.Session, f *MonthlyForm, a *monthlyAccess, now time.Time) error {
	people, err := monthlyMembers(s, f.OrganizationID, f.TeamIDs, f.UserIDs)
	if err != nil {
		return err
	}
	// 预览和正式发布按同一个业务时钟排除当月已从原团队领过的转岗人员，避免预计额度高估人数。
	if f.QuotaMonth != "" {
		people, err = eligibleMonthMembers(s, f, people, now)
		if err != nil {
			return err
		}
	}
	f.Preview = people
	if f.PlanScoped {
		f.AudienceKey = quotaFingerprint("publish", f.ID, people)
	}
	if !f.Linked || len(people) == 0 {
		return nil
	}
	byID := map[string]MonthlyMember{}
	ids := []string{}
	for _, m := range people {
		byID[m.ID] = m
		ids = append(ids, m.ID)
	}
	var clashes []struct {
		UID   string `xorm:"'uid'"`
		Title string
		Team  string
	}
	if err = s.Table("monthly_entries").Alias("e").Join("INNER", "monthly_forms p", "p.id=e.form_id").Select("e.user_id AS uid,p.title,e.team_id AS team").Where("p.organization_id=? AND (NOT p.studio OR p.linked) AND p.status='published' AND NOT p.voided AND p.period_start<? AND p.period_end>?", f.OrganizationID, f.PeriodEnd, f.PeriodStart).And("(NOT ? OR NOT (p.studio AND p.linked))", f.Studio && f.Linked).In("e.user_id", ids).Asc("e.user_id").Find(&clashes); err != nil {
		return err
	}
	for _, c := range clashes {
		m := byID[c.UID]
		name := m.Name
		if name == "" {
			name = m.Email
		}
		title := c.Title
		if c.Team != m.TeamID || !a.allows("form.read", c.Team) {
			title = ""
		}
		f.Clashes = append(f.Clashes, MonthlyClash{Member: name, Form: title})
	}
	return nil
}

// validateMonthlyAudience 校验配置引用的团队和指定用户均在组织适用范围；发布前再次校验避免草稿过期扩权。
// 不写数据库；超过参与者上限或指定用户不再有效时明确失败，不静默跳过。
func validateMonthlyAudience(s *xorm.Session, f *MonthlyForm) error {
	if err := validateMonthlyTeams(s, f.OrganizationID, f.TeamIDs); err != nil {
		return err
	}
	if len(f.UserIDs) > 0 {
		members, err := monthlyMembers(s, f.OrganizationID, f.TeamIDs, f.UserIDs)
		if err != nil {
			return err
		}
		if len(members) != len(f.UserIDs) {
			return monthlyError("monthly_invalid", "user_ids")
		}
	}
	return nil
}

// CreateMonthlyForm 保存一个组织草稿及审计；表单金额仅为收集字段，不写用户预算。
// 输入完整草稿配置；返回持久化表单，授权、成员范围和字段任一步失败时全部回滚。
func (db *DB) CreateMonthlyForm(ctx context.Context, by Actor, orgID string, in MonthlyFormInput) (*MonthlyForm, error) {
	f, err := monthlyDraft(in, db.BudgetCycleNow())
	if err != nil {
		return nil, err
	}
	f.ID = newID()
	f.OrganizationID = orgID
	f.Status = "draft"
	f.Revision = 1
	err = db.tx(ctx, func(s *xorm.Session) error {
		a, err := monthlyAccessFor(s, by, orgID)
		if err != nil {
			return err
		}
		if (f.Linked && !a.Admin) || !a.covers("form.write", f) {
			return monthlyError("monthly_forbidden", "form.write")
		}
		if err = validateMonthlyAudience(s, f); err != nil {
			return err
		}
		if _, err = s.Insert(f); err != nil {
			return err
		}
		if err = configureDraft(s, a, f, in, db.BudgetCycleNow()); err != nil {
			return err
		}
		return writeAudit(s, by, Audit{Action: "monthly.form.create", ObjectType: "monthly_form", ObjectID: f.ID, Detail: map[string]any{"organization_id": orgID, "revision": f.Revision}})
	})
	if err != nil {
		return nil, err
	}
	return db.GetMonthlyForm(ctx, by, f.ID)
}

// UpdateDraftMonthlyForm 按读取版本替换草稿配置；旧范围和新范围均需写权限，已发布表单不可修改。
// 返回新版本表单；旧页面、非法输入和审计失败均不部分更新。
func (db *DB) UpdateDraftMonthlyForm(ctx context.Context, by Actor, id string, in MonthlyFormInput) (*MonthlyForm, error) {
	next, err := monthlyDraft(in, db.BudgetCycleNow())
	if err != nil {
		return nil, err
	}
	err = db.tx(ctx, func(s *xorm.Session) error {
		cur, a, err := monthlyReadForm(s, by, id)
		if err != nil {
			return err
		}
		next.OrganizationID = cur.OrganizationID
		if next.Studio != cur.Studio {
			return monthlyError("monthly_conflict", "template_id")
		}
		// 绑定后仍可编辑标题和填报窗口。名单变更必须同时覆盖新旧范围的发放权限，
		// 模板选项、改选截止和额度周期一律以已绑定的版本为准。
		if cur.TemplateID != "" {
			if !a.covers("cycle.confirm", cur) || !a.covers("cycle.confirm", next) {
				return monthlyError("monthly_forbidden", "cycle.confirm")
			}
			if !cur.Linked || !cur.Studio || !reflect.DeepEqual(next.Options, cur.Options) || next.DefaultOptionID != cur.DefaultOptionID || next.ClosesAt.After(cur.PeriodStart) {
				return monthlyError("monthly_conflict", "template_id")
			}
			next.Linked, next.TemplateID, next.ChangeUntil = true, cur.TemplateID, cur.ChangeUntil
			next.PeriodStart, next.PeriodEnd, next.Month = cur.PeriodStart, cur.PeriodEnd, cur.Month
		}
		// 自然月草稿按原、新两边名单复核发放权限，防止借改用途跨团队越权。
		if cur.QuotaMonth != "" && !a.covers("cycle.confirm", cur) {
			return monthlyError("monthly_forbidden", "cycle.confirm")
		}
		if ((cur.Linked || next.Linked) && cur.QuotaMonth == "" && cur.TemplateID == "" && !a.Admin) || !a.covers("form.write", cur) || !a.covers("form.write", next) {
			return monthlyError("monthly_forbidden", "form.write")
		}
		if cur.Status != "draft" || cur.Revision != in.Revision {
			return monthlyError("monthly_conflict", "revision")
		}
		if err = validateMonthlyAudience(s, next); err != nil {
			return err
		}
		next.ID = cur.ID
		next.Status = cur.Status
		next.Revision = cur.Revision + 1
		next.CreatedAt = cur.CreatedAt
		if _, err = s.ID(id).AllCols().Omit("created_at", "published_at").Update(next); err != nil {
			return err
		}
		if err = configureDraft(s, a, next, in, db.BudgetCycleNow()); err != nil {
			return err
		}
		return writeAudit(s, by, Audit{Action: "monthly.form.update", ObjectType: "monthly_form", ObjectID: id, Detail: map[string]any{"organization_id": cur.OrganizationID, "previous_revision": cur.Revision, "revision": next.Revision}})
	})
	if err != nil {
		return nil, err
	}
	return db.GetMonthlyForm(ctx, by, id)
}

// PublishMonthlyForm 按发布时快照写入首批名单，选整团队的方案允许后续入组时追加成员。
// 以当前操作者、草稿 ID 和已读版本在同一事务内验证默认项，未填者不写入虚构答卷。
// revision 必须匹配草稿。浏览器传入名单预览标识时，调岗、扩员或移出后必须重新核对；旧调用仍按事务内名单发布。
func (db *DB) PublishMonthlyForm(ctx context.Context, by Actor, id string, revision int64, audienceKey ...string) (*MonthlyForm, error) {
	err := db.tx(ctx, func(s *xorm.Session) error {
		f, a, err := monthlyReadForm(s, by, id)
		if err != nil {
			return err
		}
		if (f.Linked && !f.Studio && !a.Admin) || !a.covers("form.publish", f) {
			return monthlyError("monthly_forbidden", "form.publish")
		}
		if a.Monthly && f.Linked && f.QuotaMonth == "" {
			return monthlyError("monthly_invalid", "quota_month")
		}
		if f.Status != "draft" || f.Revision != revision {
			return monthlyError("monthly_conflict", "revision")
		}
		if f.Studio && !slices.ContainsFunc(f.Options, func(o MonthlyOption) bool { return o.ID == f.DefaultOptionID && o.ID != "" }) {
			return monthlyError("monthly_invalid", "default_option_id")
		}
		if err = validateMonthlyAudience(s, f); err != nil {
			return err
		}
		members, err := monthlyMembers(s, f.OrganizationID, f.TeamIDs, f.UserIDs)
		if err != nil {
			return err
		}
		if len(members) == 0 {
			return monthlyError("monthly_invalid", "members")
		}
		if f.QuotaMonth != "" {
			members, err = eligibleMonthMembers(s, f, members, db.BudgetCycleNow())
			if err != nil {
				return err
			}
			if len(members) == 0 {
				return monthlyError("monthly_invalid", "members")
			}
		}
		// 保留未带预览标识的旧客户端兼容性。页面完成预览后只有确认时所见的同一批人员可以发布。
		if f.PlanScoped && len(audienceKey) > 0 && audienceKey[0] != "" && audienceKey[0] != quotaFingerprint("publish", f.ID, members) {
			return monthlyError("monthly_audience_conflict", "members")
		}
		if f.Linked {
			if err = checkLinkedPeriod(s, f, members, db.BudgetCycleNow()); err != nil {
				return err
			}
		}
		if f.Linked && f.Studio {
			if f.QuotaMonth != "" {
				if !a.Monthly {
					return monthlyError("monthly_forbidden", "cycle.confirm")
				}
				if err = creditOptions(f.Options, f.DefaultOptionID); err != nil {
					return err
				}

			}
			// 只有拥有完整名单发放权的发布者才能开启自动执行。默认零是明确的方案，也必须保留。
			if !a.covers("cycle.confirm", f) {
				return monthlyError("monthly_forbidden", "cycle.confirm")
			}
			if f.DefaultOptionID == "" || benefitOption(f, f.DefaultOptionID).AmountUSD == nil {
				return monthlyError("monthly_invalid", "default_option_id")
			}
			f.AutoPublisher = by.ID
			if err = registerCycleAudience(s, f, members, true); err != nil {
				return err
			}
		}
		// 工作台额度表各自冻结时间，允许同一人员同时获发。保留旧版独立填报的名单互斥。
		memberIDs := make([]string, 0, len(members))
		for _, member := range members {
			memberIDs = append(memberIDs, member.ID)
		}
		var overlaps int64
		_, err = s.Table("monthly_entries").Alias("e").Join("INNER", "monthly_forms p", "p.id=e.form_id").Select("count(*)").Where("p.organization_id=? AND (NOT p.studio OR p.linked) AND p.status='published' AND NOT p.voided AND p.period_start<? AND p.period_end>?", f.OrganizationID, f.PeriodEnd, f.PeriodStart).And("(NOT ? OR NOT (p.studio AND p.linked))", f.Studio && f.Linked).In("e.user_id", memberIDs).Get(&overlaps)
		if err != nil {
			return err
		}
		if overlaps > 0 && (!f.Studio || f.Linked) {
			return monthlyError("monthly_conflict", "participants")
		}
		teams := []Team{}
		if err = s.Where("organization_id=?", f.OrganizationID).Find(&teams); err != nil {
			return err
		}
		names := map[string]string{}
		for _, t := range teams {
			names[t.ID] = t.Name
		}
		for _, m := range members {
			e := MonthlyEntry{FormID: id, UserID: m.ID, Name: m.Name, Email: m.Email, TeamID: m.TeamID, TeamName: names[m.TeamID], Source: "unfilled"}
			// 发布名单会被冻结；先阻止无法导出的身份字段，管理员修正现有资料后仍可重试同一草稿。
			if err = validateMonthlyEntryExport(e); err != nil {
				return err
			}
			if _, err = s.Insert(&e); err != nil {
				return err
			}
		}
		now := time.Now()
		f.Status = "published"
		f.PublishedAt = &now
		f.Revision++
		if _, err = s.ID(id).Cols("status", "published_at", "revision", "updated_at", "auto_publisher").Update(f); err != nil {
			return err
		}
		if f.Studio {
			if err = monthlyNotice(s, f.OrganizationID, "published", id, id, memberIDs...); err != nil {
				return err
			}
		}
		return writeAudit(s, by, Audit{Action: "monthly.form.publish", ObjectType: "monthly_form", ObjectID: id, Detail: map[string]any{"organization_id": f.OrganizationID, "participants": len(members), "revision": f.Revision}})
	})
	if err != nil {
		return nil, err
	}
	return db.GetMonthlyForm(ctx, by, id)
}

// monthlyEntriesFor 按传入额度时钟计算操作边界并查询单个动作允许的参与者范围；selfFallback 仅用于普通查看，导出禁止自动增加本人例外。
// 返回完整允许范围，最多一万人，空范围返回空数组而不是全组织；身份和部门使用发布时快照。
func monthlyEntriesFor(s *xorm.Session, f *MonthlyForm, a *monthlyAccess, action string, selfFallback bool, cycleNow time.Time) ([]MonthlyEntry, error) {
	all, ids := a.scope(action)
	rows := []MonthlyEntry{}
	if !all && len(ids) == 0 && !selfFallback {
		return nil, monthlyError("monthly_forbidden", action)
	}
	q := s.Where("form_id=?", f.ID)
	if !all {
		if len(ids) > 0 {
			if selfFallback {
				q.And("(team_id IN ("+strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")+") OR user_id=?)", monthlyScopeArgs(ids, a.UserID)...)
			} else {
				q.In("team_id", ids)
			}
		} else {
			q.And("user_id=?", a.UserID)
		}
	}
	if err := q.Asc("team_name", "name", "user_id").Limit(10001).Find(&rows); err != nil {
		return nil, err
	}
	if len(rows) > 10000 {
		return nil, monthlyError("monthly_participant_limit", "members")
	}
	// 生效后的更正走本人改选。列表与补录接口使用相同的发放记录，避免向经办人呈现无效按钮。
	applied := map[string]string{}
	if f.Studio && f.Linked && selfFallback {
		var done []monthlyAward
		if err := s.Where("form_id=? AND applied_at IS NOT NULL", f.ID).Find(&done); err != nil {
			return nil, err
		}
		for _, aw := range done {
			applied[aw.UserID] = aw.OptionID
		}
	}
	for i := range rows {
		monthlyDecorateEntry(f, a, &rows[i], cycleNow)
		if plan, ok := applied[rows[i].UserID]; ok {
			rows[i].AppliedOptionID = plan
			rows[i].CanSupplement = false
		}
	}
	return rows, nil
}

// monthlyScopeArgs 构造范围查询占位参数，团队和用户 ID 始终作为值绑定，不能成为 SQL 语法。
func monthlyScopeArgs(ids []string, userID string) []any {
	out := make([]any, 0, len(ids)+1)
	for _, id := range ids {
		out = append(out, id)
	}
	return append(out, userID)
}

// ListMonthlyEntries 返回表单内允许查看的答卷，普通员工仅能取得本人行；导出须使用独立动作入口。
func (db *DB) ListMonthlyEntries(ctx context.Context, by Actor, id string) ([]MonthlyEntry, error) {
	s := db.session(ctx)
	defer s.Close()
	f, a, err := monthlyReadForm(s, by, id)
	if err != nil {
		return nil, err
	}
	return monthlyEntriesFor(s, f, a, "entry.read", true, db.BudgetCycleNow())
}

// SubmitMonthlyEntry 保存本人选择；服务端会话决定 userID，输入不能替他人作答，截止点及版本均在锁内检查。
// 返回新答卷；窗口外、非参与者、旧版本及非法选项拒绝，答案与审计同事务。
func (db *DB) SubmitMonthlyEntry(ctx context.Context, by Actor, id, optionID string, revision int64) (*MonthlyEntry, error) {
	return db.saveMonthlyEntry(ctx, by, id, by.ID, optionID, "", revision, false)
}

// SupplementMonthlyEntry 为授权团队成员代改选项；传入表单、成员、选项、原因与修订号，收集期间和截止后未生效时均可办理。
// 不要求员工本人在线，返回更新后的答卷；操作权限独立于查看、导出及旧预算权限。
func (db *DB) SupplementMonthlyEntry(ctx context.Context, by Actor, id, userID, optionID, reason string, revision int64) (*MonthlyEntry, error) {
	return db.saveMonthlyEntry(ctx, by, id, userID, optionID, reason, revision, true)
}

// saveMonthlyEntry 串行完成实时授权、版本比较、选择保存和审计；所有调用方共享同一写入路径。
// supplement 决定是否使用补录权限，输入不含可伪造的组织/部门快照；失败不留下部分更新。
func (db *DB) saveMonthlyEntry(ctx context.Context, by Actor, id, userID, optionID, reason string, revision int64, supplement bool) (*MonthlyEntry, error) {
	var out MonthlyEntry
	err := db.tx(ctx, func(s *xorm.Session) error {
		f, a, err := monthlyReadForm(s, by, id)
		if err != nil {
			return err
		}
		if f.Voided || f.Status != "published" {
			return monthlyError("monthly_not_open", "status")
		}
		var e MonthlyEntry
		found, err := s.Where("form_id=? AND user_id=?", id, userID).Get(&e)
		if err != nil {
			return err
		}
		if !found {
			return monthlyError("monthly_not_found", "user_id")
		}
		source := "self"
		if supplement {
			if !a.allows("entry.supplement", e.TeamID) {
				return monthlyError("monthly_forbidden", "entry.supplement")
			}
			// 从开放时刻起可以代改。员工仍可凭新版本自行重填；额度生效后统一走审批。
			if !supplementWindow(f, time.Now(), db.BudgetCycleNow()) {
				return monthlyError("monthly_supplement_closed", "closes_at")
			}
			if f.Studio && f.Linked {
				applied, er := s.Where("form_id=? AND user_id=? AND applied_at IS NOT NULL", id, userID).Exist(&monthlyAward{})
				if er != nil {
					return er
				}
				if applied || !db.BudgetCycleNow().Before(f.PeriodEnd) {
					return monthlyError("monthly_conflict", "period")
				}
			}
			if strings.TrimSpace(reason) == "" || utf8.RuneCountInString(reason) > 2000 {
				return monthlyError("monthly_invalid", "reason")
			}
			source = "supplement"
		} else {
			if userID != by.ID {
				return monthlyError("monthly_forbidden", "user_id")
			}
			switch monthlyFormState(f, time.Now()) {
			case "upcoming":
				return monthlyError("monthly_not_open", "opens_at")
			case "closed":
				return monthlyError("monthly_closed", "closes_at")
			}
		}
		if e.Revision != revision {
			return monthlyError("monthly_conflict", "revision")
		}
		if !slices.ContainsFunc(f.Options, func(o MonthlyOption) bool { return o.ID == optionID }) {
			return monthlyError("monthly_invalid", "option_id")
		}
		// 未填者显式确认默认项属于补录。已有相同答案时不能因重复保存撤销既有排期。
		if f.Studio && supplement && e.OptionID == optionID {
			return monthlyError("monthly_conflict", "option_id")
		}
		before := e
		now := time.Now()
		e.Verified = false
		// 补录只撤销此人的待生效确认。其余人员和历史发放记录保持不变。
		if f.Studio && f.Linked && supplement {
			if _, err = s.Exec("UPDATE cycle_dispatches SET state='superseded',updated_at=? WHERE form_id=? AND user_id=? AND state='scheduled'", now, id, userID); err != nil {
				return err
			}
		}
		if !supplement && f.Studio {
			e.OriginalOption = optionID
		}
		e.OptionID = optionID
		e.Source = source
		e.Reason = reason
		e.Revision++
		e.UpdatedBy = by.ID
		e.UpdatedAt = &now
		if _, err = s.Where("form_id=? AND user_id=?", id, userID).Cols("option_id", "original_option", "verified", "source", "reason", "revision", "updated_by", "updated_at").Update(&e); err != nil {
			return err
		}
		if err = writeAudit(s, by, Audit{Action: "monthly.entry." + source, ObjectType: "monthly_entry", ObjectID: id + ":" + userID, TeamID: e.TeamID, Detail: map[string]any{"organization_id": f.OrganizationID, "form_id": id, "user_id": userID, "before": before, "after": e, "reason": reason}}); err != nil {
			return err
		}
		monthlyDecorateEntry(f, a, &e, db.BudgetCycleNow())
		out = e
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}
