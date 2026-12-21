package iam

import (
	"math"
	"testing"
)

// TestStudioCeilingInput 验证累计空值、零值和来源冲突。直接构造边界输入，拒绝非法金额，不产生持久数据。
func TestStudioCeilingInput(t *testing.T) {
	zero, normal, negative, infinity := 0.0, 99.5, -1.0, math.Inf(1)
	for _, c := range []struct {
		in StudioCommand
		ok bool
	}{
		{StudioCommand{Kind: "plan"}, true}, {StudioCommand{Kind: "fixed", Amount: normal}, true},
		{StudioCommand{Kind: "cumulative"}, true}, {StudioCommand{Kind: "cumulative", ClearLimit: true}, true},
		{StudioCommand{Kind: "cumulative", CumulativeLimit: &zero}, true}, {StudioCommand{Kind: "cumulative", CumulativeLimit: &normal}, true},
		{StudioCommand{Kind: "plan", CumulativeLimit: &normal}, false}, {StudioCommand{Kind: "fixed", ClearLimit: true}, false},
		{StudioCommand{Kind: "cumulative", ClearLimit: true, CumulativeLimit: &zero}, false}, {StudioCommand{Kind: "fixed", Amount: negative}, false},
		{StudioCommand{Kind: "cumulative", CumulativeLimit: &negative}, false}, {StudioCommand{Kind: "cumulative", CumulativeLimit: &infinity}, false},
		{StudioCommand{Kind: "bad"}, false},
	} {
		if validCeilingInput(c.in) != c.ok {
			t.Errorf("额度来源 %s 的金额校验与预期 %v 不一致", c.in.Kind, c.ok)
		}
	}
}

// TestPoolRequestTarget 用内存快照验证申请与查看独立。没有在发额度、累计上限或正常可申请时分别返回对应原因。
// 只输出团队标识和名称，不写入数据库，无需清理。
func TestPoolRequestTarget(t *testing.T) {
	for _, c := range []struct {
		mode  string
		count int
		want  string
	}{{"fixed", 0, "inactive"}, {"cumulative", 3, "cumulative"}, {"plan", 1, ""}, {"", 2, ""}} {
		got := requestTarget(CyclePool{Team: "rd", Name: "Research", Count: c.count, Mode: c.mode, Used: 350})
		if got != (poolRequestTarget{Team: "rd", Name: "Research", Block: c.want}) {
			t.Fatalf("团队提额入口错误，来源 %q 人数 %d，得到 %+v", c.mode, c.count, got)
		}
	}
}
