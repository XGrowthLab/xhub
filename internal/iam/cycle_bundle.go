package iam

import (
	"strings"
	"time"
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

// saveBundle 在工作区写锁内保存组合方案，校验选项版本、时间、名单和审批触发类型。保存方案不会创建草稿、登记门禁或发放额度。
func saveBundle(s *xorm.Session, a *monthlyAccess, in StudioCommand, now time.Time) (string, error) {
	b := in.Spec.Bundle
	name := strings.TrimSpace(in.Name)
	if !quotaText(name, 80, true) {
		return "", monthlyError("monthly_invalid", "name")
	}
	if err := bundleScope(s, a, b); err != nil {
		return "", err
	}
	if b.PlanID != "" {
		p, err := policyForStart(s, a.OrganizationID, b.PeriodStart, now, b.PeriodEnd)
		if err != nil {
			return "", err
		}
		end, err := plannedCycleEnd(p)
		if err != nil {
			return "", err
		}
		if !end.Equal(b.PeriodEnd) || (b.DraftUntil != nil && (b.DraftUntil.Before(b.PeriodStart) || b.DraftUntil.After(end))) {
			return "", monthlyError("monthly_cycle_mismatch", "period_end")
		}
		var plan CycleTemplate
		if ok, er := s.Where("org=? AND id=? AND kind='plan'", a.OrganizationID, b.PlanID).Get(&plan); er != nil {
			return "", er
		} else if !ok {
			return "", monthlyError("monthly_not_found", "template")
		}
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
