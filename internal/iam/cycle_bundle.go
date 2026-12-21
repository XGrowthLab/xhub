package iam

import (
	"strings"
	"xorm.io/xorm"
)

// bundleScope 按当前授权重新检查可复用方案。名单失效或团队范围缩小，隐藏整份模板，不能裁剪名单后以全员代替。
func bundleScope(s *xorm.Session, a *monthlyAccess, b *MonthlyFormInput) error {
	if b == nil || !b.Studio || b.Linked {
		return monthlyError("monthly_invalid", "spec")
	}
	f, err := validateMonthlyForm(*b)
	if err != nil {
		return err
	}
	f.OrganizationID = a.OrganizationID
	if !a.covers("form.write", f) || (b.PlanID != "" && !a.covers("cycle.confirm", f)) || (len(b.Approvals) > 0 && !a.allows("workflow.manage", "")) {
		return monthlyError("monthly_forbidden", "template")
	}
	return validateMonthlyAudience(s, f)
}

// saveBundle 在工作区写锁内保存可复用选项、名单与审批。调用方传入操作者及模板命令，返回新版本标识或权限、字段冲突。
// 普通收集时间仅用于兼容表单结构校验，模板不查询执行日历。正式草稿建立时重新校验当次的真实日期。
func saveBundle(s *xorm.Session, a *monthlyAccess, in StudioCommand) (string, error) {
	b := in.Spec.Bundle
	name := strings.TrimSpace(in.Name)
	if !quotaText(name, 80, true) {
		return "", monthlyError("monthly_invalid", "name")
	}
	if err := bundleScope(s, a, b); err != nil {
		return "", err
	}
	if b.PlanID != "" {
		// 按期方案的个人改选期限只属于当次发布，不继承前次失效时间。
		b.DraftUntil = nil
		var plan CycleTemplate
		if ok, er := s.Where("org=? AND id=? AND kind='plan'", a.OrganizationID, b.PlanID).Get(&plan); er != nil {
			return "", er
		} else if !ok {
			return "", monthlyError("monthly_not_found", "template")
		}
		if plan.Archived {
			if err := allowSavedOptions(s, a, plan, b.BundleID); err != nil {
				return "", err
			}
		}
		b.BundleID = ""
		b.Options, b.DefaultOptionID = plan.Spec.Options, plan.Spec.Default
	} else if b.DraftUntil != nil {
		return "", monthlyError("monthly_invalid", "template")
	}
	for kind, link := range b.Approvals {
		if !draftApprovalMatches(kind, b.PlanID != "") || link.Previous != "" {
			return "", monthlyError("monthly_invalid", "kind")
		}
		if ok, er := s.Where("org=? AND id=? AND kind='flow'", a.OrganizationID, link.Template).Exist(new(CycleTemplate)); er != nil {
			return "", er
		} else if !ok {
			return "", monthlyError("monthly_not_found", "template")
		}
	}
	var prev CycleTemplate
	found, err := s.Where("org=? AND name=? AND kind='bundle'", a.OrganizationID, name).Desc("version").Get(&prev)
	if err != nil {
		return "", err
	}
	if prev.Version != in.Version {
		return "", monthlyError("monthly_conflict", "version")
	}
	if found {
		if err = bundleScope(s, a, prev.Spec.Bundle); err != nil {
			return "", err
		}
	}
	t := CycleTemplate{ID: newID(), Org: a.OrganizationID, Kind: "bundle", Name: name, Version: in.Version + 1, Spec: TemplateSpec{Bundle: b}}
	_, err = s.Insert(&t)
	return t.ID, err
}
