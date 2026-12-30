package iam

import (
	"context"
	"slices"
	"sort"
	"strings"
	"time"

	"xorm.io/xorm"
)

// monthlyAccess 是一次事务/读取内的实时授权快照；每个动作独立保存团队集合，不能跨动作组合授权。
type monthlyAccess struct {
	UserID         string
	OrganizationID string
	System         bool
	Monthly        bool
	Admin          bool
	Grants         []MonthlyGrant
}

// monthlyAccessFor 读取活跃会话账户、有效组织成员与当前角色；供本模块所有读写共享。
// 未认证、跨组织或被停用均拒绝，角色名称不参与权限判定；数据库错误原样返回。
func monthlyAccessFor(s *xorm.Session, by Actor, orgID string) (*monthlyAccess, error) {
	if by.Kind != "session" || by.ID == "" {
		return nil, monthlyError("monthly_forbidden", "actor")
	}
	var u User
	found, err := s.ID(by.ID).Get(&u)
	if err != nil {
		return nil, err
	}
	if !found || !u.Active() {
		return nil, monthlyError("monthly_forbidden", "actor")
	}
	var org Organization
	found, err = s.ID(orgID).Get(&org)
	if err != nil {
		return nil, err
	}
	if !found || org.Status != StatusActive {
		return nil, monthlyError("monthly_not_found", "organization_id")
	}
	access := &monthlyAccess{UserID: by.ID, OrganizationID: orgID, Admin: u.Admin(), System: u.Admin(), Monthly: org.MonthlyCredits, Grants: []MonthlyGrant{}}
	if !access.Admin {
		var member OrganizationMembership
		found, err = s.Where("organization_id=? AND user_id=?", orgID, by.ID).Get(&member)
		if err != nil {
			return nil, err
		}
		access.Admin = found && member.Role == OrgAdmin
		if !found {
			var count int64
			_, err = s.SQL(`SELECT count(*) FROM team_members m JOIN teams t ON t.id=m.team_id WHERE m.user_id=? AND t.organization_id=? AND t.status=?`, by.ID, orgID, StatusActive).Get(&count)
			if err != nil {
				return nil, err
			}
			if count == 0 {
				return nil, monthlyError("monthly_forbidden", "organization_id")
			}
		}
	}
	if access.Admin {
		for _, action := range monthlyActions {
			access.Grants = append(access.Grants, MonthlyGrant{Action: action, TeamIDs: []string{}})
		}
		return access, nil
	}
	// 团队负责人可从本团队申请个人提额，不附带免审直发权。个人提额和方案改选只在命中审批节点时可办，
	// 不复用通用审批或发放授权，以免接管其他事项、主动分配或列出团队成员的消费明细。
	if access.Monthly {
		var teams []string
		if err = s.SQL(`SELECT m.team_id FROM team_members m JOIN teams t ON t.id=m.team_id
			WHERE m.user_id=? AND m.role=? AND t.organization_id=? AND t.status=? ORDER BY m.team_id`, by.ID, TeamAdmin, orgID, StatusActive).Find(&teams); err != nil {
			return nil, err
		}
		if len(teams) > 0 {
			for _, action := range []string{"pool.read", "pool.request", "quota.request", "quota.increase.review", "quota.change.review"} {
				access.Grants = append(access.Grants, MonthlyGrant{Action: action, TeamIDs: teams})
			}
		}
	}
	var roles []MonthlyRole
	if err = s.SQL(`SELECT r.* FROM monthly_roles r JOIN monthly_role_assignments a ON a.role_id=r.id WHERE a.user_id=? AND r.organization_id=? AND (a.expires_at IS NULL OR a.expires_at>now()) AND (r.expires_at IS NULL OR r.expires_at>now()) ORDER BY r.id`, by.ID, orgID).Find(&roles); err != nil {
		return nil, err
	}
	for _, role := range roles {
		access.Grants = append(access.Grants, role.Grants...)
	}
	return access, nil
}

// allows 判断一个动作在指定团队的授权；teamID 为空代表整组织操作，局部授权不能通过。
func (a *monthlyAccess) allows(action, teamID string) bool {
	if a.Admin {
		return true
	}
	for _, g := range a.Grants {
		if g.Action == action && (len(g.TeamIDs) == 0 || (teamID != "" && slices.Contains(g.TeamIDs, teamID))) {
			return true
		}
	}
	return false
}

// scope 合并同一动作的授权团队；不与其他动作的范围合并，空且all=false明确为无权。
func (a *monthlyAccess) scope(action string) (all bool, ids []string) {
	ids = []string{}
	for _, g := range a.Grants {
		if g.Action != action {
			continue
		}
		if len(g.TeamIDs) == 0 {
			return true, ids
		}
		for _, id := range g.TeamIDs {
			if !slices.Contains(ids, id) {
				ids = append(ids, id)
			}
		}
	}
	return a.Admin, ids
}

// covers 验证写入/发布覆盖表单的全部团队；组织级表单要求组织级授权，防止将局部角色扩展到全部成员。
func (a *monthlyAccess) covers(action string, f *MonthlyForm) bool {
	if len(f.TeamIDs) == 0 {
		return a.allows(action, "")
	}
	for _, id := range f.TeamIDs {
		if !a.allows(action, id) {
			return false
		}
	}
	return true
}

// formAction 区分收集资源和平台能力，防止仅持有审批权的用户读取未发布的草稿和人员。
func formAction(action string) bool {
	return strings.HasPrefix(action, "form.") || strings.HasPrefix(action, "entry.") || action == "usage.export" || action == "cycle.read" || action == "cycle.confirm" || action == "workflow.manage"
}

// formPermissions 根据当前身份和表单返回可能的动作列表；管理写入要求全范围，逐行动作不能借草稿查看未发布名单。
// 发布后的指定人员表还须按实际答卷分组校验，避免未限定团队的个人名单被误作面向所有团队。
func (a *monthlyAccess) formPermissions(f *MonthlyForm) []string {
	out := []string{}
	for _, action := range monthlyActions {
		if !formAction(action) {
			continue
		}
		if action == "cycle.read" && (!f.Studio || !f.Linked || f.Status != "published") {
			continue
		}
		if f.Status == "draft" && (strings.HasPrefix(action, "entry.") || action == "usage.export") && !a.Admin {
			continue
		}
		if action == "form.publish" && f.Status == "draft" && f.Studio && f.Linked && !a.covers("cycle.confirm", f) {
			continue
		}
		allowed := false
		if (action == "cycle.confirm" || action == "workflow.manage") && !f.Studio {
			continue
		}
		if action == "form.write" || action == "form.publish" || action == "cycle.confirm" || action == "workflow.manage" {
			allowed = a.covers(action, f)
		} else {
			all, ids := a.scope(action)
			allowed = all
			for _, id := range ids {
				if len(f.TeamIDs) == 0 || slices.Contains(f.TeamIDs, id) {
					allowed = true
				}
			}
		}
		if allowed {
			out = append(out, action)
		}
	}
	return out
}

// MonthlyPermission 为统一 authz 入口提供实时检查；ctx/actor/orgID/action/teamID 指定身份与目标范围。
// action 为空只验证有效组织成员，其他值须为目录动作；返回稳定权限错误，不读取表单内容或改变数据。
func (db *DB) MonthlyPermission(ctx context.Context, by Actor, orgID, action, teamID string) error {
	s := db.session(ctx)
	defer s.Close()
	a, err := monthlyAccessFor(s, by, orgID)
	if err != nil {
		return err
	}
	if action == "" {
		return nil
	}
	if !slices.Contains(monthlyActions, action) || !a.allows(action, teamID) {
		return monthlyError("monthly_forbidden", "action")
	}
	return nil
}

// MonthlyContext 列出当前会话可达组织、动作范围和授权候选项；只向组织/平台管理员返回完整成员选择表。
// 页面初始化调用，失败不返回部分组织数据；角色和旧平台权限互不转换，返回值不得当作长期授权缓存。
func (db *DB) MonthlyContext(ctx context.Context, by Actor) (*MonthlyContext, error) {
	return db.monthlyContext(ctx, by, false)
}

// MonthlyNavigation 为当前会话侧栏读取各组织的独立动作和授权范围，省略团队及成员候选表。
// ctx、by 来自已认证的页面读取。无可达组织则返回空集合，停用和非会话身份拒绝；不产生授权或写入。
func (db *DB) MonthlyNavigation(ctx context.Context, by Actor) (*MonthlyContext, error) {
	return db.monthlyContext(ctx, by, true)
}

// monthlyContext 共用正常页面和导航的组织边界，navigationOnly 为真时不查候选名单。
// 调用方传入请求上下文与操作者；只在全部组织读取成功时返回结果，避免部分失败导致导航与实际权限不一致。
func (db *DB) monthlyContext(ctx context.Context, by Actor, navigationOnly bool) (*MonthlyContext, error) {
	s := db.session(ctx)
	defer s.Close()
	if by.Kind != "session" || by.ID == "" {
		return nil, monthlyError("monthly_forbidden", "actor")
	}
	var user User
	ok, err := s.ID(by.ID).Get(&user)
	if err != nil {
		return nil, err
	}
	if !ok || !user.Active() {
		return nil, monthlyError("monthly_forbidden", "actor")
	}
	orgs := []Organization{}
	q := `SELECT DISTINCT o.* FROM organizations o WHERE o.status=?`
	args := []any{StatusActive}
	if !user.Admin() {
		q += ` AND (EXISTS(SELECT 1 FROM organization_members m WHERE m.organization_id=o.id AND m.user_id=?) OR EXISTS(SELECT 1 FROM team_members m JOIN teams t ON t.id=m.team_id WHERE t.organization_id=o.id AND t.status='active' AND m.user_id=?))`
		args = append(args, by.ID, by.ID)
	}
	if err = s.SQL(q+` ORDER BY o.name`, args...).Find(&orgs); err != nil {
		return nil, err
	}
	out := &MonthlyContext{Organizations: []MonthlyOrganizationContext{}}
	for _, org := range orgs {
		a, err := monthlyAccessFor(s, by, org.ID)
		if err != nil {
			return nil, err
		}
		c := MonthlyOrganizationContext{MonthlyCredits: org.MonthlyCredits, ID: org.ID, Name: org.Name, Permissions: a.Grants, CanManageRoles: a.Admin, Teams: []MonthlyTeam{}}
		// 从其他控制台页面发现入口无需全公司通讯录，也不应触发人员选择器的一万人上限。
		if navigationOnly {
			out.Organizations = append(out.Organizations, c)
			continue
		}
		var teams []Team
		if err = s.Where("organization_id=? AND status=?", org.ID, StatusActive).Asc("name").Find(&teams); err != nil {
			return nil, err
		}
		for _, t := range teams {
			if a.Admin {
				c.Teams = append(c.Teams, MonthlyTeam{ID: t.ID, Name: t.Name})
				continue
			}
			for _, g := range a.Grants {
				if len(g.TeamIDs) == 0 || slices.Contains(g.TeamIDs, t.ID) {
					c.Teams = append(c.Teams, MonthlyTeam{ID: t.ID, Name: t.Name})
					break
				}
			}
		}
		if all, teams := a.scope("form.write"); a.Admin || all || len(teams) > 0 || a.allows("workflow.manage", "") || a.allows("quota.reassign", "") {
			if all || a.allows("workflow.manage", "") || a.allows("quota.reassign", "") {
				teams = nil
			}
			members, err := monthlyMembers(s, org.ID, teams, nil)
			if err != nil {
				return nil, err
			}
			c.Members = members
		}
		out.Organizations = append(out.Organizations, c)
	}
	return out, nil
}

// monthlyMembers 读取组织范围内的活跃成员供发布/授权候选使用；只读取最小身份字段，超过一万人明确失败。
// teams/users 为空表示该维度不限；组织直接成员与团队成员去重后返回，停用团队不参与新增快照。
func monthlyMembers(s *xorm.Session, orgID string, teams, users []string) ([]MonthlyMember, error) {
	rows := []MonthlyMember{}
	query := s.Table("users").Alias("u").Join("LEFT", "team_members m", "m.user_id=u.id").Join("LEFT", "teams t", "t.id=m.team_id AND t.status='active' AND t.organization_id=?", orgID)
	query.Select("u.id,u.name,u.email,coalesce(t.id,'') AS team_id").Where("u.status=?", StatusActive).And("(t.organization_id=? OR EXISTS(SELECT 1 FROM organization_members om WHERE om.user_id=u.id AND om.organization_id=?))", orgID, orgID)
	if len(teams) > 0 {
		query.In("t.id", teams)
	}
	if len(users) > 0 {
		query.In("u.id", users)
	}
	if err := query.Limit(10001).Asc("u.id").Find(&rows); err != nil {
		return nil, err
	}
	if len(rows) > 10000 {
		return nil, monthlyError("monthly_participant_limit", "members")
	}
	return rows, nil
}

// validateMonthlyTeams 确认所有范围团队都属于当前组织且启用；保存配置和角色时调用，不写库。
func validateMonthlyTeams(s *xorm.Session, orgID string, ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	count, err := s.Table(new(Team)).Where("organization_id=? AND status=?", orgID, StatusActive).In("id", ids).Count()
	if err != nil {
		return err
	}
	if count != int64(len(ids)) {
		return monthlyError("monthly_invalid", "team_ids")
	}
	return nil
}

// restrictEntryTeams 按已发布固定名单中实际存在的团队收窄查看与逐行动作。输入为表单快照、初步权限和名单的团队集合，
// 返回新切片，不更改原授权。整团队方案即使尚未有新成员也保持原范围，普通员工本人答卷由读取入口单独授权。
func (a *monthlyAccess) restrictEntryTeams(permissions, teams []string) []string {
	out := make([]string, 0, len(permissions))
	for _, action := range permissions {
		if (action != "form.read" && action != "cycle.read" && !strings.HasPrefix(action, "entry.") && action != "usage.export") || a.allows(action, "") {
			out = append(out, action)
			continue
		}
		for _, team := range teams {
			if a.allows(action, team) {
				out = append(out, action)
				break
			}
		}
	}
	return out
}

// monthlyReadForm 从当前会话读取表单和实时授权；不存在或不可达时不泄漏其组织信息。
func monthlyReadForm(s *xorm.Session, by Actor, id string) (*MonthlyForm, *monthlyAccess, error) {
	var f MonthlyForm
	ok, err := s.ID(id).Get(&f)
	if err != nil {
		return nil, nil, err
	}
	if !ok {
		return nil, nil, monthlyError("monthly_not_found", "form_id")
	}
	a, err := monthlyAccessFor(s, by, f.OrganizationID)
	if err != nil {
		return nil, nil, err
	}
	f.State = monthlyFormState(&f, time.Now())
	f.Permissions = a.formPermissions(&f)
	// 指定人员的方案允许不选团队，或团队筛选包含最终未勾选的团队，故不能只凭表单上的团队过滤器授权。
	if f.Status == "published" && len(f.UserIDs) > 0 && !a.Admin && len(f.Permissions) > 0 {
		var teams []string
		if err := s.SQL("SELECT DISTINCT team_id FROM monthly_entries WHERE form_id=?", f.ID).Find(&teams); err != nil {
			return nil, nil, err
		}
		f.Permissions = a.restrictEntryTeams(f.Permissions, teams)
	}
	var own MonthlyEntry
	ok, err = s.Where("form_id=? AND user_id=?", f.ID, by.ID).Get(&own)
	if err != nil {
		return nil, nil, err
	}
	if ok {
		monthlyDecorateEntry(&f, a, &own, time.Now())
		f.MyEntry = &own
	}
	if f.MyEntry == nil && len(f.Permissions) == 0 {
		return nil, nil, monthlyError("monthly_forbidden", "form_id")
	}
	count, err := s.Table(new(MonthlyEntry)).Where("form_id=?", f.ID).Count()
	if err != nil {
		return nil, nil, err
	}
	f.ParticipantCount = int(count)
	sort.Strings(f.Permissions)
	return &f, a, nil
}

// monthlyVisibleForm 仅在对外返回时收窄名单元数据；内部月度读写仍使用完整配置，避免裁剪范围导致写入授权扩大。
// 完整表单读/写/发布权限保留配置；其他读者只看到可操作团队及本人，AudienceLimited 明确空名单不是全组织。
func monthlyVisibleForm(s *xorm.Session, f *MonthlyForm, a *monthlyAccess) error {
	// 内部执行主体不随表单公开。新草稿在发布前就明确告知发放方式。
	f.Automatic = f.Studio && f.Linked && (f.Status == "draft" || f.AutoPublisher != "")
	if a.covers("form.read", f) || a.covers("form.write", f) || a.covers("form.publish", f) {
		return nil
	}
	f.AudienceLimited = true
	all, teams := false, []string{}
	for _, grant := range a.Grants {
		// 发放记录权限只通过真实回执返回收款人，不可扩展其他已授权团队的填报名单。
		if !formAction(grant.Action) || grant.Action == "cycle.read" {
			continue
		}
		if len(grant.TeamIDs) == 0 {
			all = true
		}
		for _, id := range grant.TeamIDs {
			if !slices.Contains(teams, id) {
				teams = append(teams, id)
			}
		}
	}
	// 草稿尚无答卷，只有显式指定名单需要逐个过滤；组织级草稿不能靠空范围暴露全部候选人。
	if f.Status == "draft" {
		if !all {
			visibleTeams := []string{}
			for _, id := range teams {
				if len(f.TeamIDs) == 0 || slices.Contains(f.TeamIDs, id) {
					visibleTeams = append(visibleTeams, id)
				}
			}
			if len(f.UserIDs) > 0 {
				members, err := monthlyMembers(s, f.OrganizationID, f.TeamIDs, f.UserIDs)
				if err != nil {
					return err
				}
				f.UserIDs = []string{}
				for _, member := range members {
					if member.ID == a.UserID || slices.Contains(teams, member.TeamID) {
						f.UserIDs = append(f.UserIDs, member.ID)
					}
				}
			}
			f.TeamIDs = visibleTeams
		}
		return nil
	}
	entries := []MonthlyEntry{}
	q := s.Table(new(MonthlyEntry)).Select("user_id,team_id").Where("form_id=?", f.ID)
	if !all {
		if len(teams) == 0 {
			q.And("user_id=?", a.UserID)
		} else {
			q.And("(team_id IN ("+strings.TrimSuffix(strings.Repeat("?,", len(teams)), ",")+") OR user_id=?)", monthlyScopeArgs(teams, a.UserID)...)
		}
	}
	if err := q.Limit(10001).Find(&entries); err != nil {
		return err
	}
	if len(entries) > 10000 {
		return monthlyError("monthly_participant_limit", "members")
	}
	rows := make([]MonthlyExportRow, 0, len(entries))
	for _, entry := range entries {
		rows = append(rows, MonthlyExportRow{MonthlyEntry: entry})
	}
	// 借用导出投影的名单去重，但保留本人答卷和实时权限，供前端填写与按钮状态使用。
	myEntry, permissions := f.MyEntry, f.Permissions
	monthlyExportFormScope(f, rows)
	f.MyEntry, f.Permissions = myEntry, permissions
	return nil
}

// supplementWindow 用填报开放时刻与额度业务时钟判断能否代改。收集期间代改不剥夺员工继续提交的权利。
// 名单和写接口共用，已执行、权限和修订号另行校验，独立问卷不受虚拟的统计期末限制。
func supplementWindow(f *MonthlyForm, now, cycleNow time.Time) bool {
	if f.AutoPublisher != "" && !cycleNow.Before(f.PeriodStart) {
		// 周期开始后只能申请改选，重试窗口内也不能通过补录绕开审批。
		return false
	}
	return f.Status == "published" && !f.Voided && (!f.Studio || (!now.Before(f.OpensAt) && (!f.Linked || cycleNow.Before(f.PeriodEnd))))
}

// monthlyDecorateEntry 根据当前身份和额度时钟设置有效选项及可操作标记。调用方传入的行仅作返回，不持久化。
func monthlyDecorateEntry(f *MonthlyForm, a *monthlyAccess, e *MonthlyEntry, cycleNow time.Time) {
	monthlyEffectiveEntry(f, e)
	e.CanSubmit = e.UserID == a.UserID && monthlyFormState(f, time.Now()) == "open"
	e.CanSupplement = supplementWindow(f, time.Now(), cycleNow) && a.allows("entry.supplement", e.TeamID)
}
