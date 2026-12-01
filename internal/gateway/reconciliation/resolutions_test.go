package reconciliation

import (
	"testing"
	"time"
)

// TestPrepareResolution 验证人工状态追加、同一批次范围、过期版本冲突及非法理由/身份。
// 使用内存不可变 finding，无数据库副作用；正常、边界和失败输入均不能改写原账单。
func TestPrepareResolution(t *testing.T) {
	run := Run{ID: "run", Findings: []Finding{{ID: "finding", Status: "difference", Difference: "0.01"}}}
	actor := ResolutionActor{ID: "admin", Kind: "session", Name: "管理员"}
	now := time.Date(2026, 12, 1, 8, 0, 0, 0, time.UTC)
	input := ResolutionInput{FindingID: "finding", Action: "accept_difference", Reason: "Quota rounding confirmed."}
	first, err := prepareResolution(run, nil, input, actor, now)
	if err != nil || first.State != "accepted" || first.Revision != 1 || first.Actor.ID != "admin" || first.CreatedAt != "2026-12-01T08:00:00Z" {
		t.Fatalf("人工确认生成错误: %+v %v", first, err)
	}
	input.Action = "reopen"
	input.ExpectedRevision = 1
	input.Reason = "New supplier evidence."
	second, err := prepareResolution(run, &first, input, actor, now.Add(time.Minute))
	if err != nil || second.PreviousState != "accepted" || second.State != "open" || second.Revision != 2 || second.ID == first.ID {
		t.Fatalf("重新打开不是独立追加事件: %+v %v", second, err)
	}
	if run.Findings[0].Difference != "0.01" || first.State != "accepted" {
		t.Fatal("人工处理改写了原始证据")
	}
	for _, name := range []string{"unknown_finding", "stale_revision", "empty_reason", "invalid_action", "reopen_new", "missing_actor"} {
		t.Run(name, func(t *testing.T) {
			request := ResolutionInput{FindingID: "finding", Action: "waiting_supplier", Reason: "Supplier review pending.", ExpectedRevision: 1}
			previous := &first
			who := actor
			want := 400
			switch name {
			case "unknown_finding":
				request.FindingID = "other"
				want = 404
			case "stale_revision":
				request.ExpectedRevision = 0
				want = 409
			case "empty_reason":
				request.Reason = "  "
			case "invalid_action":
				request.Action = "overwrite_amount"
			case "reopen_new":
				request.Action = "reopen"
				request.ExpectedRevision = 0
				previous = nil
			case "missing_actor":
				who.ID = ""
			}
			event, e := prepareResolution(run, previous, request, who, now)
			status, _ := StringError(e)
			if e == nil || status != want || event.ID != "" {
				t.Fatalf("无效处理 %s 没有被拒绝: %+v %v", name, event, e)
			}
		})
	}
}
