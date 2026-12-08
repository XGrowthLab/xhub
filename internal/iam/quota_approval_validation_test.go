package iam

import (
	"math"
	"slices"
	"testing"
	"time"
)

// approvalPolicyInput 构建两级通用审批规则，供纯函数与数据库测试使用；金额阈值只在测试中配置，不修改全局规则。
func approvalPolicyInput(first, last string) QuotaApprovalPolicyInput {
	return QuotaApprovalPolicyInput{Enabled: true, NotificationsEnabled: true, Steps: []QuotaApprovalStepRule{{ID: "department", Name: "Department reviewer", Metric: "total", When: "always", ApproverType: "user", ApproverID: first}, {ID: "final", Name: "Final reviewer", Metric: "total", When: "gt", Threshold: 200, ApproverType: "user", ApproverID: last}}}
}

// TestQuotaApprovalPolicyValidation 覆盖正常规则、首步必审、条件边界和非法配置；纯函数不产生外部数据，验证输入切片未被修改。
func TestQuotaApprovalPolicyValidation(t *testing.T) {
	in := approvalPolicyInput("a", "b")
	out, err := normalizeQuotaApprovalPolicy(in)
	if err != nil || len(out.Steps) != 2 {
		t.Fatal("正常规则被拒绝", err)
	}
	out.Steps[0].Name = "changed"
	if in.Steps[0].Name == "changed" {
		t.Fatal("规则规范化复用调用者切片")
	}
	cases := []struct {
		name   string
		change func(*QuotaApprovalPolicyInput)
	}{
		{"负版本", func(p *QuotaApprovalPolicyInput) { p.Revision = -1 }}, {"空流程", func(p *QuotaApprovalPolicyInput) { p.Steps = nil }}, {"过多节点", func(p *QuotaApprovalPolicyInput) { p.Steps = make([]QuotaApprovalStepRule, 9) }}, {"空名称", func(p *QuotaApprovalPolicyInput) { p.Steps[0].Name = " " }}, {"重复编号", func(p *QuotaApprovalPolicyInput) { p.Steps[1].ID = p.Steps[0].ID }}, {"错误计量", func(p *QuotaApprovalPolicyInput) { p.Steps[0].Metric = "spent" }}, {"未知条件", func(p *QuotaApprovalPolicyInput) { p.Steps[0].When = "lt" }}, {"首步条件", func(p *QuotaApprovalPolicyInput) { p.Steps[0].When = "gt" }}, {"负阈值", func(p *QuotaApprovalPolicyInput) { p.Steps[1].Threshold = -1 }}, {"非数字阈值", func(p *QuotaApprovalPolicyInput) { p.Steps[1].Threshold = math.NaN() }}, {"缺失审批人", func(p *QuotaApprovalPolicyInput) { p.Steps[1].ApproverID = "" }}, {"未知审批类型", func(p *QuotaApprovalPolicyInput) { p.Steps[1].ApproverType = "role" }}, {"团队自动匹配带编号", func(p *QuotaApprovalPolicyInput) { p.Steps[1].ApproverType = "team_admin" }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			p := approvalPolicyInput("a", "b")
			tc.change(&p)
			if _, err := normalizeQuotaApprovalPolicy(p); err == nil {
				t.Fatal("非法规则被接受")
			}
		})
	}
	disabled, err := normalizeQuotaApprovalPolicy(QuotaApprovalPolicyInput{})
	if err != nil || disabled.Enabled {
		t.Fatal("默认关闭应允许空节点")
	}
	for _, tc := range []struct {
		when, metric string
		total, delta float64
		want         bool
	}{{"always", "total", 0, 0, true}, {"gt", "total", 200, 100, false}, {"gt", "total", 201, 101, true}, {"gte", "total", 200, 100, true}, {"gt", "delta", 300, 200, false}, {"gte", "delta", 300, 200, true}, {"unknown", "total", 300, 300, false}} {
		rule := QuotaApprovalStepRule{When: tc.when, Metric: tc.metric, Threshold: 200}
		if got := quotaStepMatches(rule, tc.total, tc.delta); got != tc.want {
			t.Fatalf("条件边界 %s/%s: %v", tc.when, tc.metric, got)
		}
	}
}

// TestQuotaApprovalCommandAndDelegationBoundaries 覆盖幂等指纹、必填原因、操作范围和代理半开区间；纯内存，无清理资源。
func TestQuotaApprovalCommandAndDelegationBoundaries(t *testing.T) {
	for _, tc := range []struct {
		rev         int64
		key, reason string
		required    bool
		valid       bool
	}{{1, "key", "", false, true}, {1, "key", "why", true, true}, {0, "key", "why", true, false}, {1, " ", "why", true, false}, {1, "key", " ", true, false}, {1, "key", string(make([]rune, 2001)), false, false}} {
		if got := quotaCommandValidation(tc.rev, tc.key, tc.reason, tc.required); (got == nil) != tc.valid {
			t.Fatalf("输入校验与预期不符: %+v, %v", tc, got)
		}
	}
	a := quotaFingerprint("approve", "id", QuotaApprovalCommandInput{Revision: 1, IdempotencyKey: "k", Reason: "x"})
	if a != quotaFingerprint("approve", "id", QuotaApprovalCommandInput{Revision: 1, IdempotencyKey: "k", Reason: "x"}) || a == quotaFingerprint("reject", "id", QuotaApprovalCommandInput{Revision: 1, IdempotencyKey: "k", Reason: "x"}) {
		t.Fatal("幂等命令指纹未包含操作")
	}
	now := time.Date(2035, 1, 1, 0, 0, 0, 0, time.UTC)
	d := QuotaDelegation{Enabled: true, PrincipalID: "p", DelegateID: "d", TeamIDs: []string{"a"}, StartsAt: now, EndsAt: now.Add(time.Hour)}
	for _, tc := range []struct {
		team string
		at   time.Time
		want bool
	}{{"a", now, true}, {"a", now.Add(-time.Nanosecond), false}, {"a", d.EndsAt, false}, {"b", now, false}} {
		if quotaDelegationMatches(d, "p", "d", tc.team, tc.at) != tc.want {
			t.Fatal("代理时间或范围边界错误", tc)
		}
	}
	d.TeamIDs = nil
	if !quotaDelegationMatches(d, "p", "d", "b", now) {
		t.Fatal("组织代理未覆盖组织内团队")
	}
	d.Enabled = false
	if quotaDelegationMatches(d, "p", "d", "a", now) {
		t.Fatal("停用代理仍有效")
	}
	access := &monthlyAccess{Grants: []MonthlyGrant{{Action: "quota.review", TeamIDs: []string{"a"}}, {Action: "quota.delegate", TeamIDs: []string{"b"}}}}
	if quotaCoversTeams(access, "quota.review", nil) || quotaCoversTeams(access, "quota.delegate", []string{"a"}) || !quotaCoversTeams(access, "quota.delegate", []string{"b"}) {
		t.Fatal("动作与范围错误组合")
	}
	for _, action := range []string{"quota.request", "quota.review", "quota.configure", "quota.delegate", "quota.reassign"} {
		if !slices.Contains(monthlyActions, action) {
			t.Fatal("角色目录缺少审批动作", action)
		}
	}
}
