package iam

import (
	"testing"
	"time"
)

// TestStudioVoteAmount 验证首位审批人可以部分批准，后续票不能改变已签字的金额；仅使用内存票据，无需清理。
func TestStudioVoteAmount(t *testing.T) {
	ticket := CycleTicket{Kind: "increase", Payload: TicketBody{Delta: 800, Accepted: 800}}
	approve := StudioCommand{Action: "approve", Amount: 300}
	if lockVoteAmount(&ticket, approve) != nil || ticket.Payload.Accepted != 300 {
		t.Fatal("首个赞成票没有锁定部分增额")
	}
	ticket.Payload.Votes = []StudioVote{{Action: "approve"}}
	for _, value := range []float64{0, 300, 301, 900, -10} {
		approve.Amount = value
		err := lockVoteAmount(&ticket, approve)
		if (err != nil) != (value != 0 && value != 300) || ticket.Payload.Accepted != 300 {
			t.Fatalf("会签改额 %v 处理错误 %v", value, err)
		}
	}
	ticket.Kind = "change"
	approve.Amount = 1
	if lockVoteAmount(&ticket, approve) == nil {
		t.Fatal("不能以投票手改方案金额")
	}
}

// TestStudioStepRules 逐项检验会签、或签、拒绝和跨节点隔离；仅操作内存票据，无需数据库清理。
func TestStudioStepRules(t *testing.T) {
	cases := []struct {
		mode  string
		votes []string
		want  string
	}{
		{"all", []string{"approve"}, "pending"}, {"all", []string{"reject"}, "reject"}, {"all", []string{"approve", "approve"}, "approve"},
		{"any", []string{"reject"}, "pending"}, {"any", []string{"reject", "reject"}, "reject"}, {"any", []string{"approve"}, "approve"},
		{"single", []string{"approve"}, "approve"}}
	for _, c := range cases {
		reviewers := []string{"one", "two"}
		if c.mode == "single" {
			reviewers = reviewers[:1]
		}
		b := TicketBody{Steps: []StudioStep{{Mode: c.mode, Reviewers: reviewers}}, Votes: []StudioVote{{Action: "reject", Step: 1}}}
		for i, v := range c.votes {
			b.Votes = append(b.Votes, StudioVote{Action: v, Principal: reviewers[i]})
		}
		if got := stepResult(b); got != c.want {
			t.Fatalf("模式 %s 票 %v 结果 %s 预期 %s", c.mode, c.votes, got, c.want)
		}
	}
}

// TestStudioValidations 限制未定义的模板和重复人员，覆盖零额、跨月、部分计入及过期角色；不写入数据库。
func TestStudioValidations(t *testing.T) {
	now := time.Date(2027, 1, 30, 18, 0, 0, 0, time.UTC)
	zero := 0.0
	plan := StudioCommand{Name: "A", Kind: "plan", Spec: TemplateSpec{Default: "c", Options: []MonthlyOption{{ID: "b", Label: "B", AmountUSD: &zero}, {ID: "c", Label: "C", AmountUSD: &zero}}}}
	if err := validStudioSpec(plan, now); err != nil {
		t.Fatal(err)
	}
	plan.Spec.Default = ""
	if validStudioSpec(plan, now) == nil {
		t.Fatal("选项组缺少默认项仍能保存")
	}
	plan.Spec.Default = "c"
	plan.Spec.Options[0].PoolUSD = &zero
	if validStudioSpec(plan, now) == nil {
		t.Fatal("部门池未逐项配置时不应生效")
	}
	for _, s := range []StudioStep{{Mode: "single", Name: "one"}, {Mode: "all", Name: "two", Reviewers: []string{"a", "a"}}, {Mode: "any", Name: "x", Reviewers: []string{"one"}}, {Name: "one", Mode: "single", Lead: true, Reviewers: []string{"a"}}, {Name: "x", Mode: "invalid", Lead: true}} {
		if validStudioSteps([]StudioStep{s}) == nil {
			t.Fatalf("错误节点通过 %v", s)
		}
	}
	if validStudioSteps([]StudioStep{{Name: "one", Mode: "single", Lead: true}}) != nil {
		t.Fatal("有效节点被拒")
	}
	yesterday := time.Now().Add(-time.Hour)
	if _, err := validateMonthlyRole(MonthlyRoleInput{Name: "Role", ExpiresAt: &yesterday, Grants: []MonthlyGrant{{Action: "cycle.confirm"}}}); err == nil {
		t.Fatal("接受已过期的角色")
	}
	if _, err := validateMonthlyRole(MonthlyRoleInput{Name: "Role", Grants: []MonthlyGrant{{Action: "workflow.manage", TeamIDs: []string{"t"}}}}); err == nil {
		t.Fatal("组织配置权限不接受团队范围")
	}
}

// TestDispatchRevision 旧周期的确认使用冻结版本，下一期用新规则；不保留任何全局时钟。
func TestDispatchRevision(t *testing.T) {
	now := time.Now()
	p := BudgetCyclePeriod{StartAt: now, PolicyRevision: 3}
	policy := &BudgetCyclePolicy{Revision: 7}
	if dispatchRevision(p, policy, MonthlyForm{PeriodStart: now}) != 3 || dispatchRevision(p, policy, MonthlyForm{PeriodStart: now.AddDate(0, 1, 0)}) != 7 {
		t.Fatal("周期版本被其它期次覆盖")
	}
}

// TestStudioReassignment 验证待表决的两人可同时改派，旧版单人命令兼容。重复接手、申请人和已投票席位必须拒绝，快照全程只读。
func TestStudioReassignment(t *testing.T) {
	ticket := CycleTicket{Requester: "owner", Payload: TicketBody{Steps: []StudioStep{{Reviewers: []string{"a", "b"}}}}}
	in := StudioCommand{Replacements: []ReviewerChange{{"a", "c"}, {"b", "d"}}}
	if got, err := reviewerChanges(in, ticket); err != nil || len(got) != 2 {
		t.Fatalf("合法多人改派失败 %v", err)
	}
	if _, err := reviewerChanges(StudioCommand{Previous: "b", Option: "x"}, ticket); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []ReviewerChange{{"b", "c"}, {"a", "d"}, {"b", "a"}, {"b", "owner"}, {"b", ""}} {
		in.Replacements[1] = bad
		if _, err := reviewerChanges(in, ticket); err == nil {
			t.Fatalf("接受无效改派 %v", bad)
		}
	}
	ticket.Payload.Votes = []StudioVote{{Action: "approve", Principal: "a"}}
	if _, err := reviewerChanges(StudioCommand{Previous: "a", Option: "x"}, ticket); err == nil {
		t.Fatal("允许改派已投票席位")
	}
}

// TestBudgetCycleDispatchTokenBounds 在没有待确认旧表的独立库校验补确认的数量上限与过期快照。
// 合法数量进入行版本校验，空集合和超上限应在发放前被拒绝，均不产生发放记录。会话与测试库在结束时关闭并清理。
func TestBudgetCycleDispatchTokenBounds(t *testing.T) {
	db := testDB(t)
	s := db.Engine.NewSession()
	defer s.Close()
	a := &monthlyAccess{Admin: true, OrganizationID: "isolated", UserID: "operator"}
	for _, tc := range []struct {
		count       int
		code, field string
	}{
		{0, "monthly_invalid", "tokens"}, {1, "monthly_conflict", "revision"},
		{1000, "monthly_conflict", "revision"}, {1001, "monthly_invalid", "tokens"},
	} {
		in := StudioCommand{Org: a.OrganizationID, Action: "confirm", Reason: "Confirm old plan", Tokens: make([]string, tc.count)}
		for i := range in.Tokens {
			in.Tokens[i] = "missing"
		}
		result, err := dispatchCommand(s, a, in, time.Date(2027, 2, 1, 0, 0, 0, 0, time.UTC))
		e, ok := err.(*MonthlyError)
		if !ok || e.Code != tc.code || e.Field != tc.field || result.Count != 0 {
			t.Fatalf("补确认 %d 项应拒绝并保留原发放，得到 %v，处理 %d 项", tc.count, err, result.Count)
		}
	}
	if n, err := s.Count(new(CycleDispatch)); err != nil || n != 0 {
		t.Fatalf("无效补确认不应产生发放记录，记录数=%d 错误=%v", n, err)
	}
}
