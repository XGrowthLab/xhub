package iam

import (
	"context"
	"encoding/json"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"
)

// approvalFixture 保存真实隔离数据库中的组织、当前周期、申请及审核角色；testDB 在退出时删除整个 schema。
type approvalFixture struct {
	*monthlyFixture
	period                    BudgetCyclePeriod
	now                       time.Time
	employee, reviewer, final Actor
	policy                    *QuotaApprovalPolicy
	requestRole, reviewRole   *MonthlyRole
}

// approvalGrant 用正式角色 API 授予独立动作与范围；只操作本测试创建的账号，测试结束统一清理。
func approvalGrant(t *testing.T, f *monthlyFixture, name string, ids []string, grants ...MonthlyGrant) *MonthlyRole {
	t.Helper()
	role, err := f.db.SaveMonthlyRole(t.Context(), f.admin, f.org.ID, "", MonthlyRoleInput{Name: name, Grants: grants})
	if err != nil {
		t.Fatal(err)
	}
	role, err = f.db.AssignMonthlyRole(t.Context(), f.admin, f.org.ID, role.ID, ids, role.Revision)
	if err != nil {
		t.Fatal(err)
	}
	return role
}

// newApprovalFixture 以正式周期和角色 API 建立可办理的两级流程；不依赖生产凭据或外部供应商。
func newApprovalFixture(t *testing.T) *approvalFixture {
	t.Helper()
	m := newMonthlyFixture(t)
	p, now := cycleTestActivate(t, m, m.alice.ID)
	f := &approvalFixture{monthlyFixture: m, period: p, now: now.Add(time.Hour), employee: Actor{ID: m.alice.ID, Kind: "session"}, reviewer: Actor{ID: m.finance.ID, Kind: "session"}, final: Actor{ID: m.bob.ID, Kind: "session"}}
	f.requestRole = approvalGrant(t, m, "Request own allowance", []string{m.alice.ID}, MonthlyGrant{Action: "quota.request", TeamIDs: []string{m.team.ID}})
	f.reviewRole = approvalGrant(t, m, "Scoped reviewers", []string{m.finance.ID, m.bob.ID}, MonthlyGrant{Action: "quota.review", TeamIDs: []string{m.team.ID}})
	var err error
	f.policy, err = f.db.SaveQuotaApprovalPolicy(t.Context(), f.admin, m.org.ID, approvalPolicyInput(m.finance.ID, m.bob.ID), f.now)
	if err != nil {
		t.Fatal("保存流程失败", err)
	}
	return f
}

// approvalSubmit 用正式领域入口提交合成目标额度；返回快照，任何错误立即定位至提交行为。
func approvalSubmit(t *testing.T, f *approvalFixture, target float64, key string) *QuotaApprovalRequest {
	t.Helper()
	r, err := f.db.CreateQuotaApprovalRequest(t.Context(), f.employee, f.org.ID, QuotaApprovalRequestInput{PeriodID: f.period.ID, PeriodRevision: f.period.Revision, TargetBudget: target, Reason: "Additional research allowance", IdempotencyKey: key}, f.now)
	if err != nil {
		t.Fatal("申请提交失败", err)
	}
	return r
}

// approvalDecision 对真实待办执行指定决定；每次命令使用明确版本与幂等键，测试不绕过授权。
func approvalDecision(t *testing.T, f *approvalFixture, by Actor, r *QuotaApprovalRequest, decision, key string) *QuotaApprovalRequest {
	t.Helper()
	got, err := f.db.DecideQuotaApprovalRequest(t.Context(), by, f.org.ID, r.ID, QuotaApprovalDecisionInput{Revision: r.Revision, IdempotencyKey: key, Decision: decision, Reason: "Reviewed for current period"}, f.now)
	if err != nil {
		t.Fatal("审批处理失败", err)
	}
	return got
}

// TestQuotaApprovalLifecycleAndBudgetExpiry 覆盖两级真实审批、不可变规则、周期调额流水、真实扣费和下期恢复；隔离 schema 自动清理。
func TestQuotaApprovalLifecycleAndBudgetExpiry(t *testing.T) {
	f := newApprovalFixture(t)
	ctx := t.Context()
	r := approvalSubmit(t, f, 250, "submit")
	if r.Status != "pending" || len(r.Steps) != 2 || r.OriginalBudget != 100 || !slices.Contains(r.Permissions, "withdraw") {
		t.Fatalf("申请快照错误: %+v", r)
	}
	policy := approvalPolicyInput(f.finance.ID, f.admin.ID)
	policy.Revision = f.policy.Revision
	policy.Steps[1].Threshold = 1000
	if _, err := f.db.SaveQuotaApprovalPolicy(ctx, f.admin, f.org.ID, policy, f.now); err != nil {
		t.Fatal(err)
	}
	r = approvalDecision(t, f, f.reviewer, r, "approve", "first")
	if r.Status != "pending" || r.CurrentStep != 1 || r.Steps[1].ApproverID != f.bob.ID || r.PolicyRevision != 1 {
		t.Fatal("规则变更改写已提交申请", r)
	}
	u, _ := f.db.GetUser(ctx, f.alice.ID)
	if *u.MaxBudget != 100 {
		t.Fatal("非最终批准提前调额")
	}
	r = approvalDecision(t, f, f.final, r, "approve", "final")
	if r.Status != "applied" || r.FailureCode != "" {
		t.Fatalf("批准后未生效: %+v", r)
	}
	u, _ = f.db.GetUser(ctx, f.alice.ID)
	if *u.MaxBudget != 250 {
		t.Fatal("实际个人额度没有变更", u.MaxBudget)
	}
	cycleTestUsage(t, f.monthlyFixture, "approval-paid-use", f.now.Add(time.Minute), 3)
	if err := f.db.ReconcileManagedBudgetCycles(ctx, f.period.EndAt); err != nil {
		t.Fatal(err)
	}
	u, _ = f.db.GetUser(ctx, f.alice.ID)
	if *u.MaxBudget != 100 || u.Spend != 0 {
		t.Fatal("临时提额跨期没有恢复")
	}
	periods, err := f.db.ListBudgetCyclePeriods(ctx, f.admin, f.org.ID, f.period.EndAt)
	if err != nil || len(periods) != 2 || periods[1].Spend != 3 || periods[1].Adjustment != 150 {
		t.Fatal("历史消费或调整丢失", periods, err)
	}
	var count int64
	_, err = f.db.Engine.SQL("SELECT count(*) FROM budget_cycle_adjustments WHERE period_id=?", r.PeriodID).Get(&count)
	if err != nil || count != 1 {
		t.Fatal("真实调额流水不是一条", count, err)
	}
}

// TestQuotaApprovalThresholdEquality 验证总额恰等于门槛无需追加审批，而 gte 和增加额阈值按配置生效；隔离数据自动删除。
func TestQuotaApprovalThresholdEquality(t *testing.T) {
	f := newApprovalFixture(t)
	r := approvalSubmit(t, f, 200, "equal")
	if len(r.Steps) != 1 {
		t.Fatal("gt 条件把等于门槛也升级审批")
	}
	r = approvalDecision(t, f, f.reviewer, r, "approve", "equal-approve")
	if r.Status != "applied" {
		t.Fatal("单级批准未生效")
	}
	input := approvalPolicyInput(f.finance.ID, f.bob.ID)
	input.Revision = f.policy.Revision
	input.Steps[1].Metric = "delta"
	input.Steps[1].When = "gte"
	input.Steps[1].Threshold = 50
	if _, err := f.db.SaveQuotaApprovalPolicy(t.Context(), f.admin, f.org.ID, input, f.now); err != nil {
		t.Fatal(err)
	}
	f.period.Revision++
	r = approvalSubmit(t, f, 250, "delta-equal")
	if len(r.Steps) != 2 {
		t.Fatal("增加额等于 gte 阈值未升级")
	}
}

// TestQuotaApprovalParentShortageAndRetry 验证父级不足只持久批准失败且回滚额度；修复后真实重试只写一次，不放宽上级预算。
func TestQuotaApprovalParentShortageAndRetry(t *testing.T) {
	f := newApprovalFixture(t)
	r := approvalSubmit(t, f, 300, "shortage")
	r = approvalDecision(t, f, f.reviewer, r, "approve", "shortage-first")
	if _, err := f.db.Engine.Exec("UPDATE teams SET max_budget=1200 WHERE id=?", f.team.ID); err != nil {
		t.Fatal(err)
	}
	r = approvalDecision(t, f, f.final, r, "approve", "shortage-final")
	if r.Status != "execution_failed" || r.FailureCode != "budget_cycle_allocation" {
		t.Fatal("预算不足没有明确失败状态", r)
	}
	u, _ := f.db.GetUser(t.Context(), f.alice.ID)
	if *u.MaxBudget != 100 {
		t.Fatal("失败调额未回滚")
	}
	var count int64
	_, _ = f.db.Engine.SQL("SELECT count(*) FROM budget_cycle_adjustments WHERE period_id=?", r.PeriodID).Get(&count)
	if count != 0 {
		t.Fatal("失败产生了财务调整")
	}
	if _, err := f.db.Engine.Exec("UPDATE teams SET max_budget=1500 WHERE id=?", f.team.ID); err != nil {
		t.Fatal(err)
	}
	in := QuotaApprovalCommandInput{Revision: r.Revision, IdempotencyKey: "retry-fixed", Reason: "Parent allocation corrected"}
	got, err := f.db.RetryQuotaApprovalRequest(t.Context(), f.final, f.org.ID, r.ID, in, f.now)
	if err != nil || got.Status != "applied" {
		t.Fatal("修复后无法生效", got, err)
	}
	again, err := f.db.RetryQuotaApprovalRequest(t.Context(), f.final, f.org.ID, r.ID, in, f.now)
	if err != nil || again.Status != "applied" {
		t.Fatal("重试没有幂等", again, err)
	}
	u, _ = f.db.GetUser(t.Context(), f.alice.ID)
	if *u.MaxBudget != 300 {
		t.Fatal("重复重试改变额度")
	}
}

// TestQuotaApprovalConcurrentReplayAcrossInstances 验证独立数据库实例并发提交与批准只有一个申请和一笔调额；重开连接模拟进程重启，schema统一清理。
func TestQuotaApprovalConcurrentReplayAcrossInstances(t *testing.T) {
	f := newApprovalFixture(t)
	second, err := Open(t.Context(), f.db.Engine.DataSourceName())
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	input := QuotaApprovalRequestInput{PeriodID: f.period.ID, PeriodRevision: f.period.Revision, TargetBudget: 150, Reason: "Concurrent allowance", IdempotencyKey: "concurrent-submit"}
	var wg sync.WaitGroup
	results := make(chan *QuotaApprovalRequest, 2)
	failures := make(chan error, 2)
	for _, db := range []*DB{f.db, second} {
		wg.Add(1)
		go func(db *DB) {
			defer wg.Done()
			r, err := db.CreateQuotaApprovalRequest(context.Background(), f.employee, f.org.ID, input, f.now)
			results <- r
			failures <- err
		}(db)
	}
	wg.Wait()
	close(results)
	close(failures)
	for err := range failures {
		if err != nil {
			t.Fatal("并发提交失败", err)
		}
	}
	var request *QuotaApprovalRequest
	for r := range results {
		if request != nil && request.ID != r.ID {
			t.Fatal("并发产生两个申请")
		}
		request = r
	}
	decision := QuotaApprovalDecisionInput{Revision: 1, IdempotencyKey: "concurrent-approve", Decision: "approve"}
	failures = make(chan error, 2)
	for _, db := range []*DB{f.db, second} {
		wg.Add(1)
		go func(db *DB) {
			defer wg.Done()
			_, err := db.DecideQuotaApprovalRequest(context.Background(), f.reviewer, f.org.ID, request.ID, decision, f.now)
			failures <- err
		}(db)
	}
	wg.Wait()
	close(failures)
	for err := range failures {
		if err != nil {
			t.Fatal("并发批准失败", err)
		}
	}
	var n int64
	_, _ = f.db.Engine.SQL("SELECT count(*) FROM budget_cycle_adjustments WHERE period_id=?", f.period.ID).Get(&n)
	if n != 1 {
		t.Fatal("并发重复调额", n)
	}
	input.TargetBudget = 160
	_, err = second.CreateQuotaApprovalRequest(t.Context(), f.employee, f.org.ID, input, f.now)
	monthlyAssertError(t, err, "quota_approval_conflict", "idempotency_key")
}

// TestQuotaApprovalExplicitPermissionsAndPrivacy 验证动作范围不拼接、管理员不越过节点、跨组织和普通用户无权读取他人申请；撤权立即生效。
func TestQuotaApprovalExplicitPermissionsAndPrivacy(t *testing.T) {
	f := newApprovalFixture(t)
	r := approvalSubmit(t, f, 250, "permissions")
	ctx := t.Context()
	_, err := f.db.DecideQuotaApprovalRequest(ctx, f.admin, f.org.ID, r.ID, QuotaApprovalDecisionInput{Revision: 1, IdempotencyKey: "admin-bypass", Decision: "approve"}, f.now)
	monthlyAssertError(t, err, "monthly_forbidden", "")
	_, err = f.db.GetQuotaApprovalRequest(ctx, Actor{ID: f.outsider.ID, Kind: "session"}, f.org.ID, r.ID, f.now)
	monthlyAssertError(t, err, "monthly_forbidden", "")
	_, err = f.db.GetQuotaApprovalRequest(ctx, f.reviewer, f.otherOrg.ID, r.ID, f.now)
	monthlyAssertError(t, err, "monthly_forbidden", "")
	if _, err = f.db.AssignMonthlyRole(ctx, f.admin, f.org.ID, f.reviewRole.ID, []string{f.bob.ID}, f.reviewRole.Revision); err != nil {
		t.Fatal(err)
	}
	_, err = f.db.GetQuotaApprovalRequest(ctx, f.reviewer, f.org.ID, r.ID, f.now)
	monthlyAssertError(t, err, "monthly_forbidden", "request_id")
	_, err = f.db.DecideQuotaApprovalRequest(ctx, f.reviewer, f.org.ID, r.ID, QuotaApprovalDecisionInput{Revision: 1, IdempotencyKey: "revoked", Decision: "approve"}, f.now)
	monthlyAssertError(t, err, "monthly_forbidden", "")
	managed, err := f.db.ListQuotaApprovalRequests(ctx, f.admin, f.org.ID, "managed", f.now)
	if err != nil || len(managed) != 1 {
		t.Fatal("管理员管理范围丢失", managed, err)
	}
}

// TestQuotaApprovalDelegationValidityAndRevocation 验证委托不转移权限、有效代理实际身份留痕、到期即失效；所有记录由隔离schema清理。
func TestQuotaApprovalDelegationValidityAndRevocation(t *testing.T) {
	f := newApprovalFixture(t)
	ctx := t.Context()
	input := QuotaDelegationInput{PrincipalID: f.finance.ID, DelegateID: f.bob.ID, TeamIDs: []string{f.team.ID}, StartsAt: f.now, EndsAt: f.now.Add(time.Hour), Enabled: true}
	d, err := f.db.SaveQuotaDelegation(ctx, f.admin, f.org.ID, "", input, f.now)
	if err != nil {
		t.Fatal(err)
	}
	r := approvalSubmit(t, f, 150, "delegation")
	inbox, err := f.db.ListQuotaApprovalRequests(ctx, f.final, f.org.ID, "inbox", f.now)
	if err != nil || len(inbox) != 1 {
		t.Fatal("代理未看到待办", inbox, err)
	}
	_, err = f.db.DecideQuotaApprovalRequest(ctx, f.final, f.org.ID, r.ID, QuotaApprovalDecisionInput{Revision: 1, IdempotencyKey: "expired-delegate", Decision: "approve"}, d.EndsAt)
	monthlyAssertError(t, err, "monthly_forbidden", "")
	r = approvalDecision(t, f, f.final, r, "approve", "delegate-approve")
	if r.Status != "applied" || r.Steps[0].ActedBy != f.bob.ID || r.Steps[0].DelegationID != d.ID || r.Steps[0].ApproverID != f.finance.ID {
		t.Fatal("代理办理证据不完整", r)
	}
	list, err := f.db.ListQuotaDelegations(ctx, f.final, f.org.ID, f.now)
	if err != nil || len(list) != 1 || list[0].PrincipalName != "Finance" {
		t.Fatal("代理人员名称未展示", list, err)
	}
	input.Revision = d.Revision
	input.Enabled = false
	input.EndsAt = d.EndsAt
	if _, err = f.db.SaveQuotaDelegation(ctx, f.admin, f.org.ID, d.ID, input, f.now); err != nil {
		t.Fatal("无法关闭代理", err)
	}
}

// TestQuotaApprovalFailureRetryRevalidatesDelegatedHistory 验证最终重试重新校验已完成代理节点，到期审批不能在修复预算后继续放行。
func TestQuotaApprovalFailureRetryRevalidatesDelegatedHistory(t *testing.T) {
	f := newApprovalFixture(t)
	ctx := t.Context()
	d, err := f.db.SaveQuotaDelegation(ctx, f.admin, f.org.ID, "", QuotaDelegationInput{PrincipalID: f.finance.ID, DelegateID: f.bob.ID, TeamIDs: []string{f.team.ID}, StartsAt: f.now, EndsAt: f.now.Add(time.Hour), Enabled: true}, f.now)
	if err != nil {
		t.Fatal(err)
	}
	r := approvalSubmit(t, f, 300, "delegate-retry")
	r = approvalDecision(t, f, f.final, r, "approve", "delegate-first")
	_, _ = f.db.Engine.Exec("UPDATE teams SET max_budget=1200 WHERE id=?", f.team.ID)
	r = approvalDecision(t, f, f.final, r, "approve", "delegate-last")
	if r.Status != "execution_failed" {
		t.Fatal("预置预算不足失败未成立")
	}
	_, _ = f.db.Engine.Exec("UPDATE teams SET max_budget=1500 WHERE id=?", f.team.ID)
	r, err = f.db.RetryQuotaApprovalRequest(ctx, f.final, f.org.ID, r.ID, QuotaApprovalCommandInput{Revision: r.Revision, IdempotencyKey: "retry-after-expiry", Reason: "Budget restored"}, d.EndsAt)
	if err != nil || r.Status != "execution_failed" || r.FailureCode != "quota_approval_invalid_delegation" {
		t.Fatal("代理到期后历史审批仍放行", r, err)
	}
	u, _ := f.db.GetUser(ctx, f.alice.ID)
	if *u.MaxBudget != 100 {
		t.Fatal("失效授权写入了额度")
	}
}

// TestQuotaApprovalReassignmentAndWithdrawal 验证改派保留前后处理人，旧处理人失权，新处理人可拒绝；再次申请可撤回且不得再次生效。
func TestQuotaApprovalReassignmentAndWithdrawal(t *testing.T) {
	f := newApprovalFixture(t)
	ctx := t.Context()
	r := approvalSubmit(t, f, 150, "reassign")
	changed, err := f.db.ReassignQuotaApprovalRequest(ctx, f.admin, f.org.ID, r.ID, QuotaApprovalReassignInput{Revision: r.Revision, IdempotencyKey: "route-to-final", ApproverID: f.bob.ID, Reason: "Reviewer leave"}, f.now)
	if err != nil || changed.Steps[0].ApproverID != f.bob.ID || changed.History[1].FromUserID != f.finance.ID {
		t.Fatal("改派未留痕", changed, err)
	}
	_, err = f.db.DecideQuotaApprovalRequest(ctx, f.reviewer, f.org.ID, r.ID, QuotaApprovalDecisionInput{Revision: changed.Revision, IdempotencyKey: "old-person", Decision: "approve"}, f.now)
	monthlyAssertError(t, err, "monthly_forbidden", "")
	r = approvalDecision(t, f, f.final, changed, "reject", "rejected")
	if r.Status != "rejected" {
		t.Fatal("拒绝状态错误")
	}
	r = approvalSubmit(t, f, 160, "after-rejection")
	r, err = f.db.WithdrawQuotaApprovalRequest(ctx, f.employee, f.org.ID, r.ID, QuotaApprovalCommandInput{Revision: r.Revision, IdempotencyKey: "withdraw", Reason: "No longer needed"}, f.now)
	if err != nil || r.Status != "withdrawn" {
		t.Fatal("撤回失败", r, err)
	}
	_, err = f.db.DecideQuotaApprovalRequest(ctx, f.reviewer, f.org.ID, r.ID, QuotaApprovalDecisionInput{Revision: r.Revision, IdempotencyKey: "after-withdraw", Decision: "approve"}, f.now)
	monthlyAssertError(t, err, "quota_approval_not_pending", "status")
	u, _ := f.db.GetUser(ctx, f.alice.ID)
	if *u.MaxBudget != 100 {
		t.Fatal("拒绝或撤回改变额度")
	}
}

// TestQuotaApprovalStaleBudgetAndExpiredPeriod 验证手工调额后不会被旧申请覆写，以及截止瞬间拒绝批准；历史读取显示明确过期状态。
func TestQuotaApprovalStaleBudgetAndExpiredPeriod(t *testing.T) {
	f := newApprovalFixture(t)
	ctx := t.Context()
	r := approvalSubmit(t, f, 150, "stale")
	if _, err := f.db.AdjustBudgetCycle(ctx, f.admin, f.org.ID, f.period.ID, BudgetCycleAdjustmentInput{Revision: f.period.Revision, Amount: 20, Reason: "Manual change", IdempotencyKey: "manual"}, f.now); err != nil {
		t.Fatal(err)
	}
	r = approvalDecision(t, f, f.reviewer, r, "approve", "stale-final")
	if r.Status != "execution_failed" || r.FailureCode != "quota_approval_stale" {
		t.Fatal("旧申请覆盖新的额度", r)
	}
	u, _ := f.db.GetUser(ctx, f.alice.ID)
	if *u.MaxBudget != 120 {
		t.Fatal("并发调整被覆写")
	}
	got, err := f.db.GetQuotaApprovalRequest(ctx, f.employee, f.org.ID, r.ID, f.period.EndAt)
	if err != nil || got.Status != "expired" || len(got.Permissions) != 0 {
		t.Fatal("截止显示仍可办理", got, err)
	}
	_, err = f.db.RetryQuotaApprovalRequest(ctx, f.reviewer, f.org.ID, r.ID, QuotaApprovalCommandInput{Revision: r.Revision, IdempotencyKey: "expired-retry", Reason: "Late approval"}, f.period.EndAt)
	monthlyAssertError(t, err, "quota_approval_expired", "period_id")
}

// TestQuotaApprovalSelfAndTeamAdminResolution 验证缺失/多个团队负责人不猜测，唯一有效负责人可办理；申请者本人不能成为任何节点。
func TestQuotaApprovalSelfAndTeamAdminResolution(t *testing.T) {
	f := newApprovalFixture(t)
	ctx := t.Context()
	input := approvalPolicyInput("", f.bob.ID)
	input.Steps[0].ApproverType = "team_admin"
	input.Revision = f.policy.Revision
	if _, err := f.db.SaveQuotaApprovalPolicy(ctx, f.admin, f.org.ID, input, f.now); err != nil {
		t.Fatal(err)
	}
	request := QuotaApprovalRequestInput{PeriodID: f.period.ID, PeriodRevision: f.period.Revision, TargetBudget: 150, Reason: "Team leader case", IdempotencyKey: "team-leader"}
	_, err := f.db.CreateQuotaApprovalRequest(ctx, f.employee, f.org.ID, request, f.now)
	monthlyAssertError(t, err, "quota_approval_no_approver", "")
	if err = f.db.SetMemberRole(ctx, f.admin, f.team.ID, f.finance.ID, TeamAdmin); err != nil {
		t.Fatal(err)
	}
	r, err := f.db.CreateQuotaApprovalRequest(ctx, f.employee, f.org.ID, request, f.now)
	if err != nil || r.Steps[0].ApproverID != f.finance.ID {
		t.Fatal("唯一负责人未匹配", r, err)
	}
	_, err = f.db.ReassignQuotaApprovalRequest(ctx, f.admin, f.org.ID, r.ID, QuotaApprovalReassignInput{Revision: r.Revision, IdempotencyKey: "self-route", ApproverID: f.alice.ID, Reason: "Self"}, f.now)
	monthlyAssertError(t, err, "quota_approval_self_review", "")
	_, err = f.db.DecideQuotaApprovalRequest(ctx, f.employee, f.org.ID, r.ID, QuotaApprovalDecisionInput{Revision: r.Revision, IdempotencyKey: "self-approve", Decision: "approve"}, f.now)
	monthlyAssertError(t, err, "quota_approval_self_review", "")
}

// TestQuotaApprovalContextNotificationsAndDisabledPolicy 验证默认关闭、最小上下文、显式申请权限及通知最小载荷；关通知不影响已有流程办理。
func TestQuotaApprovalContextNotificationsAndDisabledPolicy(t *testing.T) {
	f := newApprovalFixture(t)
	ctx := t.Context()
	view, err := f.db.GetQuotaApprovalContext(ctx, f.employee, f.org.ID, f.now)
	if err != nil || !view.CanRequest || view.Policy != nil || len(view.Members) != 0 || len(view.Periods) != 1 {
		t.Fatal("员工上下文泄露或缺能力", view, err)
	}
	admin, err := f.db.GetQuotaApprovalContext(ctx, f.admin, f.org.ID, f.now)
	if err != nil || !admin.CanConfigure || len(admin.Members) == 0 {
		t.Fatal("管理员缺少候选", admin, err)
	}
	r := approvalSubmit(t, f, 150, "minimal-notice")
	var notice struct {
		Data string `xorm:"data"`
	}
	ok, err := f.db.Engine.SQL("SELECT data::text AS data FROM quota_approval_outbox WHERE request_id=?", r.ID).Get(&notice)
	if err != nil || !ok {
		t.Fatal("待办事件未写入", err)
	}
	var data map[string]any
	if err = json.Unmarshal([]byte(notice.Data), &data); err != nil || len(data) != 4 || data["event"] != "pending" || data["request_id"] != r.ID {
		t.Fatal("通知携带敏感正文或缺ID", data, err)
	}
	in := approvalPolicyInput(f.finance.ID, f.bob.ID)
	in.Revision = f.policy.Revision
	in.Enabled = false
	in.NotificationsEnabled = false
	if _, err = f.db.SaveQuotaApprovalPolicy(ctx, f.admin, f.org.ID, in, f.now); err != nil {
		t.Fatal(err)
	}
	r = approvalDecision(t, f, f.reviewer, r, "approve", "disabled-existing")
	if r.Status != "applied" {
		t.Fatal("关闭新申请阻断已存在流程")
	}
	var n int64
	_, _ = f.db.Engine.SQL("SELECT count(*) FROM quota_approval_outbox WHERE request_id=?", r.ID).Get(&n)
	if n != 1 {
		t.Fatal("关闭通知后仍产生事件", n)
	}
	f.period.Revision++
	_, err = f.db.CreateQuotaApprovalRequest(ctx, f.employee, f.org.ID, QuotaApprovalRequestInput{PeriodID: f.period.ID, PeriodRevision: f.period.Revision, TargetBudget: 160, Reason: "Disabled", IdempotencyKey: "disabled"}, f.now)
	monthlyAssertError(t, err, "quota_approval_disabled", "enabled")
	missing, err := f.db.GetQuotaApprovalContext(ctx, f.admin, f.otherOrg.ID, f.now)
	if err != nil || missing.Enabled || missing.Policy.Revision != 0 {
		t.Fatal("新组织默认启用", missing, err)
	}
}

// TestQuotaApprovalInputAndVersionErrors 覆盖申请/命令/代理的失败输入及重复待办；失败不得改变任何额度或审批状态，schema自动清理。
func TestQuotaApprovalInputAndVersionErrors(t *testing.T) {
	f := newApprovalFixture(t)
	ctx := t.Context()
	for i, target := range []float64{0, 99, 100, -1, 1e13} {
		_, err := f.db.CreateQuotaApprovalRequest(ctx, f.employee, f.org.ID, QuotaApprovalRequestInput{PeriodID: f.period.ID, PeriodRevision: f.period.Revision, TargetBudget: target, Reason: "Invalid target", IdempotencyKey: fmt.Sprint("invalid", i)}, f.now)
		if err == nil {
			t.Fatal("非法或非提升目标通过", target)
		}
	}
	r := approvalSubmit(t, f, 150, "first")
	_, err := f.db.CreateQuotaApprovalRequest(ctx, f.employee, f.org.ID, QuotaApprovalRequestInput{PeriodID: f.period.ID, PeriodRevision: f.period.Revision, TargetBudget: 160, Reason: "Duplicate active", IdempotencyKey: "second"}, f.now)
	monthlyAssertError(t, err, "quota_approval_pending", "period_id")
	_, err = f.db.DecideQuotaApprovalRequest(ctx, f.reviewer, f.org.ID, r.ID, QuotaApprovalDecisionInput{Revision: 2, IdempotencyKey: "wrong-version", Decision: "approve"}, f.now)
	monthlyAssertError(t, err, "quota_approval_conflict", "revision")
	_, err = f.db.DecideQuotaApprovalRequest(ctx, f.reviewer, f.org.ID, r.ID, QuotaApprovalDecisionInput{Revision: 1, IdempotencyKey: "missing-reason", Decision: "reject"}, f.now)
	monthlyAssertError(t, err, "monthly_invalid", "reason")
	_, err = f.db.SaveQuotaDelegation(ctx, f.admin, f.org.ID, "", QuotaDelegationInput{PrincipalID: f.finance.ID, DelegateID: f.finance.ID, StartsAt: f.now, EndsAt: f.now.Add(time.Hour), Enabled: true}, f.now)
	monthlyAssertError(t, err, "quota_approval_invalid_delegation", "")
	_, err = f.db.ListQuotaApprovalRequests(ctx, f.employee, f.org.ID, "arbitrary", f.now)
	monthlyAssertError(t, err, "monthly_invalid", "view")
	_, err = f.db.GetQuotaApprovalRequest(ctx, f.employee, f.org.ID, "missing", f.now)
	monthlyAssertError(t, err, "monthly_not_found", "request_id")
}

// TestQuotaApprovalDisableStalePolicyAndDelegation 验证负责人撤权及部门停用后仍可关闭原流程/代理，停用不能顺带偷换目标范围；隔离schema清理。
func TestQuotaApprovalDisableStalePolicyAndDelegation(t *testing.T) {
	f := newApprovalFixture(t)
	ctx := t.Context()
	in := QuotaDelegationInput{PrincipalID: f.finance.ID, DelegateID: f.bob.ID, TeamIDs: []string{f.team.ID}, StartsAt: f.now, EndsAt: f.now.Add(time.Hour), Enabled: true}
	d, err := f.db.SaveQuotaDelegation(ctx, f.admin, f.org.ID, "", in, f.now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.db.AssignMonthlyRole(ctx, f.admin, f.org.ID, f.reviewRole.ID, []string{}, f.reviewRole.Revision); err != nil {
		t.Fatal(err)
	}
	policy := approvalPolicyInput(f.finance.ID, f.bob.ID)
	policy.Revision = f.policy.Revision
	policy.Enabled = false
	if _, err = f.db.SaveQuotaApprovalPolicy(ctx, f.admin, f.org.ID, policy, f.now); err != nil {
		t.Fatal("审批人撤权后无法关闭流程", err)
	}
	if _, err = f.db.Engine.Exec("UPDATE teams SET status=? WHERE id=?", StatusBlocked, f.team.ID); err != nil {
		t.Fatal(err)
	}
	in.Enabled = false
	in.Revision = d.Revision
	if _, err = f.db.SaveQuotaDelegation(ctx, f.admin, f.org.ID, d.ID, in, f.now); err != nil {
		t.Fatal("部门停用后无法关闭原代理", err)
	}
	in.Revision++
	in.DelegateID = f.outsider.ID
	_, err = f.db.SaveQuotaDelegation(ctx, f.admin, f.org.ID, d.ID, in, f.now)
	monthlyAssertError(t, err, "quota_approval_invalid_delegation", "disabled_target")
}

// TestQuotaApprovalPaginationBeyondHistoryLimit 验证超过一千条已办历史仍按稳定游标完整读取、跨组织游标拒绝；直接批量造合成历史，schema自动删除。
func TestQuotaApprovalPaginationBeyondHistoryLimit(t *testing.T) {
	f := newApprovalFixture(t)
	ctx := t.Context()
	prototype := approvalSubmit(t, f, 150, "page-seed")
	prototype = approvalDecision(t, f, f.reviewer, prototype, "reject", "page-reject")
	rows := make([]QuotaApprovalRequest, 1100)
	for i := range rows {
		rows[i] = *prototype
		rows[i].ID = fmt.Sprintf("history-%04d", i)
		rows[i].CreatedAt = f.now.Add(time.Duration(i+1) * time.Second)
		rows[i].UpdatedAt = rows[i].CreatedAt
	}
	if _, err := f.db.Engine.Insert(&rows); err != nil {
		t.Fatal("历史准备失败", err)
	}
	seen := map[string]bool{}
	before := ""
	pages := 0
	for {
		page, err := f.db.ListQuotaApprovalRequestsPage(ctx, f.employee, f.org.ID, "mine", before, f.now.Add(2*time.Hour))
		if err != nil {
			t.Fatal("历史分页被数量上限阻断", err)
		}
		pages++
		if len(page.Requests) > 100 {
			t.Fatal("单页超过100条")
		}
		for _, r := range page.Requests {
			if seen[r.ID] {
				t.Fatal("游标分页重复记录", r.ID)
			}
			seen[r.ID] = true
		}
		if page.NextCursor == "" {
			break
		}
		before = page.NextCursor
		if pages > 20 {
			t.Fatal("分页无法终止")
		}
	}
	if len(seen) != 1101 || pages != 12 {
		t.Fatal("历史分页漏记录", len(seen), pages)
	}
	_, err := f.db.ListQuotaApprovalRequestsPage(ctx, f.admin, f.otherOrg.ID, "managed", prototype.ID, f.now)
	monthlyAssertError(t, err, "monthly_not_found", "")
	_, err = f.db.ListQuotaApprovalRequestsPage(ctx, f.employee, f.org.ID, "mine", "missing", f.now)
	monthlyAssertError(t, err, "monthly_not_found", "")
}

// TestQuotaApprovalInboxOnlyCurrentStepAndSparseCandidates 验证未来节点不占待办页、因角色撤权过滤的候选不截断后续；造合成只读候选，schema自动清理。
func TestQuotaApprovalInboxOnlyCurrentStepAndSparseCandidates(t *testing.T) {
	f := newApprovalFixture(t)
	ctx := t.Context()
	r := approvalSubmit(t, f, 250, "inbox-seed")
	rows := make([]QuotaApprovalRequest, 1005)
	for i := range rows {
		rows[i] = *r
		rows[i].ID = fmt.Sprintf("future-step-%04d", i)
		rows[i].CreatedAt = f.now.Add(time.Duration(i+1) * time.Second)
	}
	if _, err := f.db.Engine.Insert(&rows); err != nil {
		t.Fatal(err)
	}
	// 最终审批人在未来节点出现1000余次仍不应触发旧候选数量上限，也不会得到未轮到自己的任务。
	page, err := f.db.ListQuotaApprovalRequestsPage(ctx, f.final, f.org.ID, "inbox", "", f.now)
	if err != nil || len(page.Requests) != 0 || page.NextCursor != "" {
		t.Fatal("未来节点污染待办", page, err)
	}
	list, err := f.db.ListQuotaApprovalRequests(ctx, f.final, f.org.ID, "inbox", f.now)
	if err != nil || len(list) != 0 {
		t.Fatal("旧兼容列表未来节点未收窄", len(list), err)
	}
	r = approvalDecision(t, f, f.reviewer, r, "approve", "inbox-advance")
	page, err = f.db.ListQuotaApprovalRequestsPage(ctx, f.final, f.org.ID, "inbox", "", f.now)
	if err != nil || len(page.Requests) != 1 || page.Requests[0].ID != r.ID {
		t.Fatal("真实当前待办被历史挤掉", page, err)
	}
}

// TestQuotaApprovalRevokedPriorNodeAndTeamTransfer 验证批准后撤权在最终执行时被重检，转岗阻止沿用旧部门申请并显示具体原因；隔离schema清理。
func TestQuotaApprovalRevokedPriorNodeAndTeamTransfer(t *testing.T) {
	f := newApprovalFixture(t)
	ctx := t.Context()
	r := approvalSubmit(t, f, 250, "prior-revoke")
	r = approvalDecision(t, f, f.reviewer, r, "approve", "prior-first")
	if _, err := f.db.AssignMonthlyRole(ctx, f.admin, f.org.ID, f.reviewRole.ID, []string{f.bob.ID}, f.reviewRole.Revision); err != nil {
		t.Fatal(err)
	}
	r = approvalDecision(t, f, f.final, r, "approve", "prior-final")
	if r.Status != "execution_failed" || r.FailureCode != "monthly_forbidden" {
		t.Fatal("旧审批权限未在执行时重检", r)
	}
	if _, err := f.db.Engine.Exec("UPDATE team_members SET team_id=? WHERE user_id=?", f.second.ID, f.alice.ID); err != nil {
		t.Fatal(err)
	}
	got, err := f.db.GetQuotaApprovalRequest(ctx, f.employee, f.org.ID, r.ID, f.now)
	if err != nil || got.FailureCode != "quota_approval_stale" || slices.Contains(got.Permissions, "retry") {
		t.Fatal("转岗没有明确失效诊断", got, err)
	}
	view, err := f.db.GetQuotaApprovalContext(ctx, f.employee, f.org.ID, f.now)
	if err != nil || view.CanRequest {
		t.Fatal("转岗仍显示可对旧部门申请", view, err)
	}
	_, err = f.db.GetQuotaApprovalRequest(ctx, f.final, f.org.ID, r.ID, f.now)
	monthlyAssertError(t, err, "monthly_forbidden", "request_id")
}

// TestQuotaApprovalMultipleTeamAdminsAndSelfConfiguration 验证多个合格负责人不会猜测、指定申请者本人也明确拒绝；角色和数据均为合成并自动清理。
func TestQuotaApprovalMultipleTeamAdminsAndSelfConfiguration(t *testing.T) {
	f := newApprovalFixture(t)
	ctx := t.Context()
	approvalGrant(t, f.monthlyFixture, "Applicant review capability", []string{f.alice.ID}, MonthlyGrant{Action: "quota.review", TeamIDs: []string{f.team.ID}})
	if err := f.db.SetMemberRole(ctx, f.admin, f.team.ID, f.finance.ID, TeamAdmin); err != nil {
		t.Fatal(err)
	}
	if err := f.db.SetMemberRole(ctx, f.admin, f.team.ID, f.alice.ID, TeamAdmin); err != nil {
		t.Fatal(err)
	}
	policy := approvalPolicyInput("", f.bob.ID)
	policy.Steps[0].ApproverType = "team_admin"
	policy.Revision = f.policy.Revision
	saved, err := f.db.SaveQuotaApprovalPolicy(ctx, f.admin, f.org.ID, policy, f.now)
	if err != nil {
		t.Fatal(err)
	}
	in := QuotaApprovalRequestInput{PeriodID: f.period.ID, PeriodRevision: f.period.Revision, TargetBudget: 150, Reason: "Ambiguous lead", IdempotencyKey: "ambiguous"}
	_, err = f.db.CreateQuotaApprovalRequest(ctx, f.employee, f.org.ID, in, f.now)
	monthlyAssertError(t, err, "quota_approval_no_approver", "department")
	policy = approvalPolicyInput(f.alice.ID, f.bob.ID)
	policy.Revision = saved.Revision
	if _, err = f.db.SaveQuotaApprovalPolicy(ctx, f.admin, f.org.ID, policy, f.now); err != nil {
		t.Fatal(err)
	}
	_, err = f.db.CreateQuotaApprovalRequest(ctx, f.employee, f.org.ID, in, f.now)
	monthlyAssertError(t, err, "quota_approval_self_review", "department")
}

// TestQuotaApprovalScopeIsolationForConfigurationDelegationAndReassignment 验证各管理动作与团队范围不能跨角色拼接，局部流程配置也不能覆盖组织；隔离数据自动删除。
func TestQuotaApprovalScopeIsolationForConfigurationDelegationAndReassignment(t *testing.T) {
	f := newApprovalFixture(t)
	ctx := t.Context()
	approvalGrant(t, f.monthlyFixture, "Scoped workflow operator", []string{f.finance.ID}, MonthlyGrant{Action: "quota.configure", TeamIDs: []string{f.team.ID}}, MonthlyGrant{Action: "quota.delegate", TeamIDs: []string{f.second.ID}}, MonthlyGrant{Action: "quota.reassign", TeamIDs: []string{f.second.ID}})
	in := approvalPolicyInput(f.finance.ID, f.bob.ID)
	in.Revision = f.policy.Revision
	_, err := f.db.SaveQuotaApprovalPolicy(ctx, f.reviewer, f.org.ID, in, f.now)
	monthlyAssertError(t, err, "monthly_forbidden", "quota.configure")
	_, err = f.db.SaveQuotaDelegation(ctx, f.reviewer, f.org.ID, "", QuotaDelegationInput{PrincipalID: f.finance.ID, DelegateID: f.bob.ID, TeamIDs: []string{f.team.ID}, StartsAt: f.now, EndsAt: f.now.Add(time.Hour), Enabled: true}, f.now)
	monthlyAssertError(t, err, "monthly_forbidden", "quota.delegate")
	r := approvalSubmit(t, f, 150, "scoped-reassign")
	_, err = f.db.ReassignQuotaApprovalRequest(ctx, f.reviewer, f.org.ID, r.ID, QuotaApprovalReassignInput{Revision: r.Revision, IdempotencyKey: "out-of-scope-route", ApproverID: f.bob.ID, Reason: "Incorrect scope"}, f.now)
	monthlyAssertError(t, err, "monthly_forbidden", "quota.reassign")
	view, err := f.db.GetQuotaApprovalContext(ctx, f.reviewer, f.org.ID, f.now)
	if err != nil || view.CanConfigure || !view.CanDelegate || !view.CanReassign {
		t.Fatal("范围能力展示错误", view, err)
	}
	for _, team := range view.Teams {
		if team.ID != f.second.ID {
			t.Fatal("管理候选团队泄露另一动作范围", view.Teams)
		}
	}
}

// TestQuotaApprovalRetryUsesExactHistoricalDelegation 验证重叠代理不会取代已完成节点的原证据；原记录仍有效可重试，过期原记录不能借新代理复活。
// 前置隔离PG的真实两级审批及父级不足；修改合成代理ID仅让排序确定，所有数据由schema清理。
func TestQuotaApprovalRetryUsesExactHistoricalDelegation(t *testing.T) {
	f := newApprovalFixture(t)
	ctx := t.Context()
	input := QuotaDelegationInput{PrincipalID: f.finance.ID, DelegateID: f.bob.ID, TeamIDs: []string{f.team.ID}, StartsAt: f.now, EndsAt: f.now.Add(time.Hour), Enabled: true}
	original, err := f.db.SaveQuotaDelegation(ctx, f.admin, f.org.ID, "", input, f.now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.db.Engine.Exec("UPDATE quota_approval_delegations SET id=? WHERE id=?", "zz-approved-delegation", original.ID); err != nil {
		t.Fatal(err)
	}
	r := approvalSubmit(t, f, 300, "overlap-proxy")
	r = approvalDecision(t, f, f.final, r, "approve", "original-proxy")
	if r.Steps[0].DelegationID != "zz-approved-delegation" {
		t.Fatal("未保存原代理记录")
	}
	if _, err = f.db.Engine.Exec("UPDATE teams SET max_budget=1200 WHERE id=?", f.team.ID); err != nil {
		t.Fatal(err)
	}
	r = approvalDecision(t, f, f.final, r, "approve", "overlap-final")
	if r.Status != "execution_failed" {
		t.Fatal("测试前提应为额度不足")
	}
	input.EndsAt = original.EndsAt.Add(time.Hour)
	if _, err = f.db.SaveQuotaDelegation(ctx, f.admin, f.org.ID, "", input, f.now); err != nil {
		t.Fatal("新增重叠代理失败", err)
	}
	if _, err = f.db.Engine.Exec("UPDATE teams SET max_budget=1500 WHERE id=?", f.team.ID); err != nil {
		t.Fatal(err)
	}
	r, err = f.db.RetryQuotaApprovalRequest(ctx, f.final, f.org.ID, r.ID, QuotaApprovalCommandInput{Revision: r.Revision, IdempotencyKey: "overlap-retry", Reason: "Capacity available"}, f.now)
	if err != nil || r.Status != "applied" || r.Steps[0].DelegationID != "zz-approved-delegation" {
		t.Fatal("新增代理错误地使原审批失效", r, err)
	}
	session := f.db.session(ctx)
	defer session.Close()
	err = quotaApprovedChain(session, r, original.EndsAt)
	monthlyAssertError(t, err, "quota_approval_invalid_delegation", "delegation_id")
}
