package iam

import (
	"testing"
	"time"
)

// TestMonthlyReviewWindow 模拟真实截止点、独立业务时钟和旧表，验证开放前禁止代改、开放后允许、额度生效后禁止，纯内存无需清理。
func TestMonthlyReviewWindow(t *testing.T) {
	now := time.Now()
	f := MonthlyForm{Studio: true, Status: "published", OpensAt: now.Add(-time.Hour), ClosesAt: now, PeriodEnd: now.Add(time.Hour), Linked: true}
	if supplementWindow(&f, f.OpensAt.Add(-time.Second), now) || !supplementWindow(&f, f.OpensAt, now) || !supplementWindow(&f, now.Add(-time.Second), now) || !supplementWindow(&f, now, now) || supplementWindow(&f, now, f.PeriodEnd) {
		t.Fatal("补录截止或期末边界错误")
	}
	f.AutoPublisher, f.PeriodStart = "publisher", now.Add(time.Minute)
	if supplementWindow(&f, now, f.PeriodStart) || !supplementWindow(&f, now, f.PeriodStart.Add(-time.Second)) {
		t.Fatal("生效时刻必须转入改选审批")
	}
	f.AutoPublisher = ""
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

// TestMonthlyEntryTeamAccess 输入一组分开授权的查看与导出权限，校验草稿无逐行控制、固定名单不可越权，空范围不扩权。无持久化。
func TestMonthlyEntryTeamAccess(t *testing.T) {
	a := monthlyAccess{Grants: []MonthlyGrant{{Action: "entry.read", TeamIDs: []string{"a"}}, {Action: "entry.export", TeamIDs: []string{"b"}}}}
	f := MonthlyForm{Status: "draft", Studio: true}
	if len(a.formPermissions(&f)) != 0 {
		t.Fatal("草稿误向答卷读取者开放")
	}
	f.Status = "published"
	possible := a.formPermissions(&f)
	got := a.restrictEntryTeams(possible, []string{"a"})
	if len(got) != 1 || got[0] != "entry.read" || len(a.restrictEntryTeams(possible, nil)) != 0 || len(possible) != 2 {
		t.Fatalf("跨动作或空团队错误授权：%v", got)
	}
	// 仅给 A 团队查账时，不应读到问卷、草稿或仅有 B 团队人员的发放记录。
	ledger := monthlyAccess{Grants: []MonthlyGrant{{Action: "cycle.read", TeamIDs: []string{"a"}}}}
	if len(ledger.formPermissions(&f)) != 0 {
		t.Error("发放权限不能读独立问卷")
	}
	f.Linked = true
	visible := ledger.formPermissions(&f)
	if len(ledger.restrictEntryTeams(visible, []string{"a"})) != 1 || len(ledger.restrictEntryTeams(visible, []string{"b"})) != 0 {
		t.Fatal("发放记录未按实际团队裁剪")
	}
	f.Status = "draft"
	if len(ledger.formPermissions(&f)) != 0 {
		t.Fatal("发放权限不能读草稿")
	}
}
