package iam

import (
	"testing"
	"time"
)

// TestMonthlyReviewWindow 模拟真实截止点、独立业务时钟和旧表，验证收集期不可代填、过期不开放，纯内存无需清理。
func TestMonthlyReviewWindow(t *testing.T) {
	now := time.Now()
	f := MonthlyForm{Studio: true, Status: "published", ClosesAt: now, PeriodEnd: now.Add(time.Hour), Linked: true}
	if supplementWindow(&f, now.Add(-time.Second), now) || !supplementWindow(&f, now, now) || supplementWindow(&f, now, f.PeriodEnd) {
		t.Fatal("补录截止或期末边界错误")
	}
	f.Linked = false
	if !supplementWindow(&f, now, f.PeriodEnd) {
		t.Fatal("独立问卷无额度期末")
	}
	f.Studio = false
	if !supplementWindow(&f, now.Add(-time.Hour), now) {
		t.Fatal("旧表兼容性变化")
	}
	f.Voided = true
	if supplementWindow(&f, now, now) {
		t.Fatal("作废表不得补录")
	}
}

// TestStudioBatchExecution 投影同一人员失败再成功的历史，检查唯一成功与缩权、旧指纹和抄送不可见，无真实数据。
func TestStudioBatchExecution(t *testing.T) {
	ticket := CycleTicket{Kind: "batch", State: "approved", Team: "T", FormID: "F", Payload: TicketBody{Rows: []string{"A", "B", "C"}}}
	rows := map[string]DispatchRow{}
	for id, state := range map[string]string{"A": "applied", "B": "scheduled", "C": "failed"} {
		rows[id] = DispatchRow{Team: "T", User: id, Form: "F", State: state, Confirm: true}
	}
	h := map[[2]string][]CycleDispatch{{"F", "A"}: {{Batch: "1"}, {Batch: "2"}}, {"F", "B"}: {{Batch: "1"}}}
	got := batchOutcomeFor(ticket, rows, h)
	if got == nil || got.Applied != 1 || got.Failed != 1 || got.Scheduled != 1 || len(got.Batches) != 2 {
		t.Fatalf("执行摘要错误 %+v", got)
	}
	for _, granted := range []bool{true, false} {
		rows["B"] = DispatchRow{Team: "T", User: "B", Form: "F", State: "expired", Confirm: true, Granted: granted}
		got = batchOutcomeFor(ticket, rows, h)
		if got == nil || got.Applied+got.Expired != 2 || (got.Expired == 0) != granted {
			t.Fatalf("期末确认状态与实际凭据不符 granted=%v outcome=%+v", granted, got)
		}
	}
	delete(rows, "B")
	if batchOutcomeFor(ticket, rows, h) != nil {
		t.Fatal("未授权的批次不应展示")
	}
	ticket.Payload.Rows = nil
	if batchOutcomeFor(ticket, rows, h) != nil {
		t.Fatal("无行摘要不应暴露执行状态")
	}
}
