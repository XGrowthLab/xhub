package iam

import "xorm.io/xorm"

// presetVersionMatches 在保存可复用配置时比较客户端版本。删除后同名重建从空版本开始，库内版本仍连续，避免旧请求误改新模板。
func presetVersionMatches(last CycleTemplate, version int64) bool {
	if last.Archived {
		return version == 0
	}
	return last.Version == version
}

// editablePreset 在工作区写事务内核对待编辑或删除的原版本、租户和管理范围，返回最新且有权修改的名单或选项。
// 旧页面、跨团队及不可见记录拒绝操作，避免凭已知标识覆盖他人名单。审批流程与已保存方案不在本入口处理。
func editablePreset(s *xorm.Session, a *monthlyAccess, in StudioCommand) (CycleTemplate, error) {
	var t CycleTemplate
	if in.Kind != "audience" && in.Kind != "plan" || in.ID == "" {
		return t, monthlyError("monthly_invalid", "template")
	}
	if in.Kind == "plan" && !a.allows("cycle.confirm", "") && !a.allows("form.write", "") {
		return t, monthlyError("monthly_forbidden", "template")
	}
	ok, err := s.Where("org=? AND kind=? AND id=? AND NOT archived", a.OrganizationID, in.Kind, in.ID).Get(&t)
	if err != nil {
		return t, err
	}
	if !ok {
		return t, monthlyError("monthly_not_found", "template")
	}
	if t.Kind == "plan" && !canEditOptions(a, t.Spec) {
		return t, monthlyError("monthly_forbidden", "template")
	}
	if t.Kind == "audience" {
		f, e := audienceScope(a, t.Spec)
		if e != nil {
			return t, e
		}
		if !a.Admin {
			if e = validateMonthlyAudience(s, f); e != nil {
				return t, e
			}
		}
	}
	newer, err := s.Where("org=? AND kind=? AND name=? AND version>?", a.OrganizationID, t.Kind, t.Name, t.Version).Exist(new(CycleTemplate))
	if err != nil {
		return t, err
	}
	if newer || t.Version != in.Version {
		return t, monthlyError("monthly_conflict", "version")
	}
	return t, nil
}

// allowSavedOptions 仅允许在原有权限内复用已保存组合携带的选项副本。输入旧选项和组合标识，缺少来源、越权或已撤下均拒绝。
// 原模板的内部版本只用于核验金额，不能仅凭删除前的标识新建关联。
func allowSavedOptions(s *xorm.Session, a *monthlyAccess, plan CycleTemplate, bundleID string) error {
	if bundleID == "" || plan.Kind != "plan" {
		return monthlyError("monthly_not_found", "template")
	}
	var t CycleTemplate
	ok, err := s.Where("org=? AND id=? AND kind='bundle' AND NOT archived", a.OrganizationID, bundleID).Get(&t)
	if err != nil {
		return err
	}
	if !ok || t.Spec.Bundle == nil || t.Spec.Bundle.PlanID != plan.ID {
		return monthlyError("monthly_not_found", "template")
	}
	return bundleScope(s, a, t.Spec.Bundle)
}

// canEditOptions 供模板新建、替换与删除共用。全组织制表人可以维护没有金额的选项组；带额度或报销金额须具备发放配置权。
// 传入同一租户内当前用户授权和待操作快照，不会把单个团队的表单写权限扩为全组织模板管理。
func canEditOptions(a *monthlyAccess, spec TemplateSpec) bool {
	if a.allows("cycle.confirm", "") {
		return true
	}
	if !a.allows("form.write", "") {
		return false
	}
	for _, o := range spec.Options {
		if o.AmountUSD != nil || o.PoolUSD != nil || o.Reimbursement != nil {
			return false
		}
	}
	return true
}
