package iam

import (
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"slices"
	"strings"
	"unicode/utf8"
)

// quotaApprovalSchemaSQL 只添加流程和审计表；不自动启用组织，也不改变现有预算或角色。
//
//go:embed quota_approval_schema.sql
var quotaApprovalSchemaSQL string

// quotaText 校验标识或说明的实际字符数；拒绝空白、过长内容，不翻译或改写用户输入。
func quotaText(value string, max int, required bool) bool {
	return (!required || strings.TrimSpace(value) != "") && utf8.RuneCountInString(value) <= max
}

// normalizeQuotaApprovalPolicy 校验完整有序规则并复制切片；保存时调用，拒绝隐式跳过首节点和未知条件。
func normalizeQuotaApprovalPolicy(in QuotaApprovalPolicyInput) (QuotaApprovalPolicyInput, error) {
	if in.Revision < 0 || len(in.Steps) > 8 || (in.Enabled && len(in.Steps) == 0) {
		return in, monthlyError("monthly_invalid", "steps")
	}
	seen := map[string]bool{}
	in.Steps = slices.Clone(in.Steps)
	if in.Steps == nil {
		in.Steps = []QuotaApprovalStepRule{}
	}
	for i, s := range in.Steps {
		if !quotaText(s.ID, 64, true) || !quotaText(s.Name, 120, true) || seen[s.ID] {
			return in, monthlyError("monthly_invalid", "steps.id")
		}
		seen[s.ID] = true
		if !slices.Contains([]string{"total", "delta"}, s.Metric) || !slices.Contains([]string{"always", "gt", "gte"}, s.When) || !budgetCycleAmount(s.Threshold) || (i == 0 && s.When != "always") {
			return in, monthlyError("monthly_invalid", "steps.condition")
		}
		if (s.ApproverType != "user" && s.ApproverType != "team_admin") || (s.ApproverType == "user" && !quotaText(s.ApproverID, 128, true)) || (s.ApproverType == "team_admin" && s.ApproverID != "") {
			return in, monthlyError("monthly_invalid", "steps.approver_id")
		}
	}
	return in, nil
}

// quotaStepMatches 以冻结目标总额及增加额计算节点条件；不会随等待中的其他调额漂移。
func quotaStepMatches(rule QuotaApprovalStepRule, total, delta float64) bool {
	value := total
	if rule.Metric == "delta" {
		value = delta
	}
	switch rule.When {
	case "always":
		return true
	case "gt":
		return value > rule.Threshold
	case "gte":
		return value >= rule.Threshold
	default:
		return false
	}
}

// quotaCommandValidation 验证所有状态命令的版本、幂等键和原因；纯校验，错误准确指出输入字段。
func quotaCommandValidation(revision int64, key, reason string, required bool) error {
	if revision < 1 {
		return monthlyError("monthly_invalid", "revision")
	}
	if !quotaText(key, 128, true) {
		return monthlyError("monthly_invalid", "idempotency_key")
	}
	if !quotaText(reason, 2000, required) {
		return monthlyError("monthly_invalid", "reason")
	}
	return nil
}

// quotaFingerprint 对命令种类、资源和完整输入生成稳定摘要；存库用于检测同幂等键被换载荷或换操作者。
func quotaFingerprint(action, id string, input any) string {
	data, _ := json.Marshal([]any{action, id, input})
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}
