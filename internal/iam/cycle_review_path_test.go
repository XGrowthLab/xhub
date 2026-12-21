package iam

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
)

// TestStudioReviewGrantReason 以目标团队和交叉角色检查授权诊断，其他动作或团队的到期记录不得干扰本次判断。
// 同时验证内部故障保留原错误，不变成审批人失效。只用内存数据，无需清理。
func TestStudioReviewGrantReason(t *testing.T) {
	other := reviewGrant{Grants: []MonthlyGrant{{Action: "quota.review", TeamIDs: []string{"B"}}}}
	expired := reviewGrant{Expired: true, Grants: []MonthlyGrant{{Action: "quota.review", TeamIDs: []string{"A"}}}}
	unrelated := reviewGrant{Expired: true, Grants: []MonthlyGrant{{Action: "entry.read"}}}
	for _, test := range []struct {
		grants []reviewGrant
		want   string
	}{
		{nil, "missing_permission"},
		{[]reviewGrant{unrelated}, "missing_permission"},
		{[]reviewGrant{{Grants: other.Grants, Expired: true}}, "missing_permission"},
		{[]reviewGrant{unrelated, other}, "outside_scope"},
		{[]reviewGrant{other, expired}, "expired"},
		{[]reviewGrant{{Expired: true, Grants: []MonthlyGrant{{Action: "quota.review"}}}}, "expired"},
	} {
		if got := reviewGrantReason(test.grants, "A"); got != test.want {
			t.Errorf("角色 %+v 的拒绝原因应为 %s，实际 %s", test.grants, test.want, got)
		}
	}
	for _, failure := range []error{errors.New("db read error"), monthlyError("monthly_not_found", "organization_id"), monthlyError("monthly_forbidden", "other")} {
		if why, err := reviewDenial(nil, nil, "", failure); err != failure || why != "" {
			t.Errorf("不应把未识别的故障 %v 解释为人员错误 %q", failure, why)
		}
	}
}

// TestStudioReviewPath 在隔离身份库验证路径只按原节点编号暴露安全信息，部分失败不写入申请。
// 覆盖停用、离开组织、不可自审、缺失负责人、同人多次出现和正常节点，testDB 统一删除测试数据。
func TestStudioReviewPath(t *testing.T) {
	f := newMonthlyFixture(t)
	s := f.db.session(t.Context())
	defer s.Close()
	if _, err := s.Exec("UPDATE users SET status=? WHERE id=?", StatusDisabled, f.finance.ID); err != nil {
		t.Fatal(err)
	}
	ticket := &CycleTicket{Org: f.org.ID, Team: f.team.ID, Requester: f.alice.ID, Kind: "change"}
	flow := CycleTemplate{ID: "flow", Name: "多级验证", Spec: TemplateSpec{Steps: []StudioStep{
		{Name: "指定本人", Mode: "single", Reviewers: []string{f.alice.ID}},
		{Name: "已通过校验", Mode: "single", Reviewers: []string{f.admin.ID}},
		{Name: "多人核对", Mode: "all", Reviewers: []string{f.admin.ID, f.finance.ID, f.outsider.ID, "deleted", f.bob.ID}},
		{Name: "团队", Mode: "single", Lead: true},
		{Name: "组织", Mode: "any", OrgAdmin: true},
		{Name: "再次核对", Mode: "single", Reviewers: []string{f.bob.ID}},
	}}}
	err := resolveSteps(s, ticket, flow)
	monthlyAssertError(t, err, "quota_approval_self_review", "reviewers")
	got := err.(*MonthlyError).ReviewPath
	want := &ReviewPathProblems{FlowName: flow.Name, Steps: []ReviewStepProblem{
		{Step: 1, Name: "指定本人", Mode: "single", Source: "named", Matched: 1, Invalid: []ReviewerProblem{{Position: 1, Name: "Alice", Reason: "self"}}},
		{Step: 3, Name: "多人核对", Mode: "all", Source: "named", Matched: 5, Invalid: []ReviewerProblem{{Position: 2, Reason: "inactive"}, {Position: 3, Reason: "not_member"}, {Position: 4, Reason: "not_member"}, {Position: 5, Name: "Bob", Reason: "missing_permission"}}},
		{Step: 4, Name: "团队", Mode: "single", Source: "lead"},
		{Step: 5, Name: "组织", Mode: "any", Source: "org_admin"},
		{Step: 6, Name: "再次核对", Mode: "single", Source: "named", Matched: 1, Invalid: []ReviewerProblem{{Position: 1, Name: "Bob", Reason: "missing_permission"}}},
	}}
	if !reflect.DeepEqual(got, want) || ticket.Payload.Steps != nil || ticket.Payload.Template != "" {
		t.Fatalf("失败节点的原序号、席位或可见姓名错误，或失败写入部分快照 %+v / %+v", got, ticket.Payload)
	}
	raw, _ := json.Marshal(err)
	if strings.Contains(err.Error()+string(raw), "Bob") {
		t.Fatal("通用错误和日志不得包含申请路径姓名")
	}
	flow.Spec.Steps = []StudioStep{flow.Spec.Steps[1], flow.Spec.Steps[1]}
	if err := resolveSteps(s, ticket, flow); err != nil || len(ticket.Payload.Steps) != 2 || ticket.Payload.Template != flow.ID {
		t.Fatalf("两个合法节点使用同一人不应被合并或误拒 %v", err)
	}
	monthlyAssertError(t, resolveSteps(nil, &CycleTicket{}, CycleTemplate{}), "quota_approval_disabled", "template")
	monthlyAssertError(t, resolveSteps(nil, &CycleTicket{}, CycleTemplate{ID: "empty"}), "quota_approval_no_approver", "steps")
}

// TestStudioReviewCandidates 区分无负责人、负责人只有申请人和提额允许自审三种情形。模板不被修改，隔离库自动回收。
func TestStudioReviewCandidates(t *testing.T) {
	f := newMonthlyFixture(t)
	s := f.db.session(t.Context())
	defer s.Close()
	node := StudioStep{Name: "负责人审核", Mode: "single", Lead: true}
	ticket := &CycleTicket{Org: f.org.ID, Team: f.team.ID, Requester: f.alice.ID}
	if _, err := s.Exec("UPDATE team_members SET role=? WHERE team_id=? AND user_id=?", TeamAdmin, f.team.ID, f.alice.ID); err != nil {
		t.Fatal(err)
	}
	for _, allow := range []bool{false, true} {
		result, problem, err := reviewCandidates(s, ticket, node, allow)
		if err != nil || problem.ExcludedSelf == allow || problem.Matched != len(result.Reviewers) || (problem.Matched == 1) != allow || node.Reviewers != nil {
			t.Fatalf("自审开关 %v 未正确解析负责人 %v %+v", allow, err, problem)
		}
	}
}
