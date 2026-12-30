package iam

import (
	"strings"
	"time"

	"xorm.io/xorm"
)

// DraftApproval 描述某一表单动作的新旧审批版本。保存草稿与设置关联共用事务，空新版本显式恢复上级规则。
type DraftApproval struct {
	Template string `json:"template"`
	Previous string `json:"previous"`
}

// configureDraft 在表单写事务 s 内按授权 a 为草稿 f 关联选项、排期和审批。输入 in 的手填时间由 now 校验。
// 新建和编辑共用此路径。返回首个校验或写入错误，调用方回滚本次保存。
func configureDraft(s *xorm.Session, a *monthlyAccess, f *MonthlyForm, in MonthlyFormInput, now time.Time) error {
	if in.DirectWindow && (in.PlanID == "" || in.QuotaMonth != "" || !in.Studio || in.Linked) {
		return monthlyError("monthly_invalid", "period_start")
	}
	// 禁止旧客户端在自然月组织绕过月份约束，同时保留历史已发布单据的只读访问。
	if a.Monthly && f.QuotaMonth == "" && (f.Linked || in.PlanID != "") {
		return monthlyError("monthly_invalid", "quota_month")
	}
	if f.QuotaMonth != "" {
		if err := bindCreditMonth(s, a, f, in, now); err != nil {
			return err
		}
		in.PlanID = ""
		in.DraftUntil = nil
	}
	if in.PlanID == "" && len(in.Approvals) == 0 && in.DraftUntil == nil {
		return nil
	}
	if !f.Studio || f.Status != "draft" || (in.PlanID == "" && in.DraftUntil != nil) {
		return monthlyError("monthly_invalid", "template")
	}
	if in.PlanID != "" {
		if f.Linked || !a.covers("cycle.confirm", f) {
			return monthlyError("monthly_forbidden", "cycle.confirm")
		}
		// 兼容已有模板的起止校验。手填时间由绑定事务同时校验与保存。
		if !in.DirectWindow {
			p, err := policyForStart(s, f.OrganizationID, in.PeriodStart, now, in.PeriodEnd)
			if err != nil {
				return err
			}
			end, err := plannedCycleEnd(p)
			if err != nil {
				return err
			}
			if !end.Equal(in.PeriodEnd) {
				return monthlyError("monthly_cycle_mismatch", "period_end")
			}
		}
		_, err := templateCommand(s, a, StudioCommand{Action: "bind", DirectWindow: in.DirectWindow, Org: f.OrganizationID, Form: f.ID, Version: f.Revision, Template: in.PlanID, Previous: in.BundleID, Start: &in.PeriodStart, End: &in.PeriodEnd, Until: in.DraftUntil}, now)
		if err != nil {
			return err
		}
	}
	// 仅表单配置权限不包含工作流管理权限；使用原版本号防止覆盖其他管理员并发修改。
	for kind, change := range in.Approvals {
		if !a.allows("workflow.manage", "") {
			return monthlyError("monthly_forbidden", "workflow")
		}
		if !draftApprovalMatches(kind, f.Linked || in.PlanID != "") {
			return monthlyError("monthly_invalid", "kind")
		}
		if change.Template == "" {
			if change.Previous == "" {
				return monthlyError("monthly_invalid", "template")
			}
			r, err := s.Exec("DELETE FROM cycle_links WHERE org=? AND trigger_name=? AND scope=? AND template_id=?", f.OrganizationID, kind, "form:"+f.ID, change.Previous)
			if err != nil {
				return err
			}
			if n, err := r.RowsAffected(); err != nil {
				return err
			} else if n != 1 {
				return monthlyError("monthly_conflict", "template")
			}
		} else if _, err := templateCommand(s, a, StudioCommand{Action: "link", Kind: kind, Org: f.OrganizationID, Form: f.ID, Template: change.Template, Previous: change.Previous}, now); err != nil {
			return err
		}
	}
	return writeAudit(s, Actor{Kind: "session", ID: a.UserID}, Audit{Action: "monthly.form.configure", ObjectType: "monthly_form", ObjectID: f.ID, Detail: map[string]any{"plan": in.PlanID, "approvals": in.Approvals, "organization_id": f.OrganizationID}})
}

// draftApprovalMatches 用于保存草稿和组合模板。仅关联额度的表可指定个人提额和改选审批，团队提额按团队或组织设置。
func draftApprovalMatches(kind string, linked bool) bool {
	return linked && (kind == "increase" || kind == "change")
}

// audienceScope 校验人员模板结构与编辑范围。空名单表示按团队动态选人，空团队表示组织范围，必须拥有相应写权限。
func audienceScope(a *monthlyAccess, spec TemplateSpec) (*MonthlyForm, error) {
	if len(spec.Options) > 0 || spec.Default != "" || len(spec.Steps) > 0 {
		return nil, monthlyError("monthly_invalid", "spec")
	}
	teams, err := monthlyIDs(spec.Teams, 10000, "team_ids")
	if err != nil {
		return nil, err
	}
	users, err := monthlyIDs(spec.Users, 10000, "user_ids")
	if err != nil {
		return nil, err
	}
	f := &MonthlyForm{OrganizationID: a.OrganizationID, TeamIDs: teams, UserIDs: users}
	if !a.covers("form.write", f) {
		return nil, monthlyError("monthly_forbidden", "form.write")
	}
	return f, nil
}

// saveAudience 在工作区写事务中校验团队与成员并创建不可变版本。重名须提交已读取的版本，不能用不可见的同名模板覆盖他人名单。
func saveAudience(s *xorm.Session, a *monthlyAccess, in StudioCommand) (string, error) {
	name := strings.TrimSpace(in.Name)
	if !quotaText(name, 80, true) {
		return "", monthlyError("monthly_invalid", "name")
	}
	f, err := audienceScope(a, in.Spec)
	if err != nil {
		return "", err
	}
	if err = validateMonthlyAudience(s, f); err != nil {
		return "", err
	}
	var last CycleTemplate
	ok, err := s.Where("org=? AND name=? AND kind='audience'", a.OrganizationID, name).Desc("version").Get(&last)
	if err != nil {
		return "", err
	}
	if !presetVersionMatches(last, in.Version) {
		return "", monthlyError("monthly_conflict", "version")
	}
	if ok && !last.Archived {
		if _, err = audienceScope(a, last.Spec); err != nil {
			return "", err
		}
	}
	t := CycleTemplate{ID: newID(), Org: a.OrganizationID, Kind: "audience", Name: name, Version: last.Version + 1, Spec: TemplateSpec{Teams: f.TeamIDs, Users: f.UserIDs}}
	_, err = s.Insert(&t)
	return t.ID, err
}

// filterAudiences 按当前授权和成员归属过滤人员模板，仅保留最新版本。人员离开范围时整份隐藏，不能静默退回到全员。
func filterAudiences(s *xorm.Session, a *monthlyAccess, v *CycleStudioView) error {
	seen := map[string]bool{}
	keep := v.Templates[:0]
	for _, t := range v.Templates {
		// 只过滤输出副本。历史方案中的归档和批次关联不再随新草稿复制，也不要求收表人有流程管理权。
		if b := t.Spec.Bundle; b != nil {
			delete(b.Approvals, "archive")
			delete(b.Approvals, "batch")
		}
		if t.Kind == "bundle" {
			key := "bundle:" + t.Name
			if seen[key] {
				continue
			}
			seen[key] = true
			if err := bundleScope(s, a, t.Spec.Bundle); err != nil {
				if _, invalid := err.(*MonthlyError); invalid {
					continue
				}
				return err
			}
		}
		if t.Kind == "audience" {
			if seen["audience:"+t.Name] {
				continue
			}
			seen["audience:"+t.Name] = true
			f, err := audienceScope(a, t.Spec)
			if err != nil {
				continue
			}
			if err = validateMonthlyAudience(s, f); err != nil {
				if _, invalid := err.(*MonthlyError); invalid {
					continue
				}
				return err
			}
		}
		keep = append(keep, t)
	}
	v.Templates = keep
	return nil
}

// workflowMember 限定被查询账号在本组织内。预览姓名与失效诊断共用该条件，不能借模板探测外部账号的状态。
const workflowMember = `(EXISTS(SELECT 1 FROM organization_members m WHERE m.organization_id=? AND m.user_id=u.id) OR EXISTS(SELECT 1 FROM team_members m JOIN teams t ON m.team_id=t.id WHERE m.user_id=u.id AND t.organization_id=? AND t.status=?))`

// workflowNames 仅查询当前组织、已可见流程节点中的在职姓名。传入已授权单据或预览路径，返回姓名表或查询错误。
// 失败诊断同样不返回跨组织或停用账号的姓名，也不查询邮箱。
func workflowNames(s *xorm.Session, org string, tickets []CycleTicket) (map[string]string, error) {
	ids := map[string]bool{}
	for _, t := range tickets {
		for _, step := range t.Payload.Steps {
			for _, id := range step.Reviewers {
				ids[id] = true
			}
		}
	}
	return workflowUserNames(s, org, ids)
}

// workflowUserNames 按已获准查看的审批人集合查询本组织有效姓名。输入当前事务、组织及去重编号，
// 返回部分可见的姓名映射和数据库错误。空集合不查库，停用或已离开组织的人员保留空位。
func workflowUserNames(s *xorm.Session, org string, ids map[string]bool) (map[string]string, error) {
	out := map[string]string{}
	if len(ids) == 0 {
		return out, nil
	}
	users := make([]string, 0, len(ids))
	for id := range ids {
		users = append(users, id)
	}
	var rows []User
	if err := s.Table("users").Alias("u").Select("u.id,u.name").In("u.id", users).Where("u.status=? AND "+workflowMember, StatusActive, org, org, StatusActive).Find(&rows); err != nil {
		return nil, err
	}
	for _, r := range rows {
		if strings.TrimSpace(r.Name) != "" {
			out[r.ID] = r.Name
		}
	}
	return out, nil
}

// pathNames 将已授权流程中的人员编号按节点顺序映射为姓名；缺失项不回显编号和邮箱，界面按人数提示。
func pathNames(ids []string, names map[string]string) []string {
	var out []string
	for _, id := range ids {
		if names[id] != "" {
			out = append(out, names[id])
		}
	}
	return out
}
