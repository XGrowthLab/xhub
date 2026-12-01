package reconciliation

import (
	"context"
	"testing"
)

// TestResolutionHistory 验证追加三种动作、倒序分页、未知目标、非法游标和原始批次不变。
// 使用独立内存，仅验证确定性文档规则；真实原子回滚、并发、权限和重启由后台 regression 覆盖。
func TestResolutionHistory(t *testing.T) {
	ctx := context.Background()
	st := memoryStore{}
	run := Run{ID: "run", Findings: []Finding{{ID: "finding"}}}
	body, _ := encode(run)
	if err := st.PutKV(runKind, run.ID, body); err != nil {
		t.Fatal(err)
	}
	svc := Service{Store: st, Actor: ResolutionActor{ID: "admin", Kind: "session", Name: "Original name"}}
	initial, err := svc.Resolutions(ctx, run.ID, "finding", 0, 0)
	if err != nil || initial.Latest != nil || initial.Data == nil || len(initial.Data) != 0 {
		t.Fatalf("未处理差异应为空历史: %+v %v", initial, err)
	}
	for revision, action := range []string{"accept_difference", "waiting_supplier", "reopen"} {
		event, err := svc.AddResolution(ctx, run.ID, ResolutionInput{FindingID: "finding", Action: action, Reason: "User evidence", ExpectedRevision: revision})
		if err != nil || event.Revision != revision+1 {
			t.Fatalf("追加版本%d失败: %+v %v", revision, event, err)
		}
	}
	page, err := svc.Resolutions(ctx, run.ID, "finding", 0, 2)
	if err != nil || page.Latest.Revision != 3 || len(page.Data) != 2 || page.Data[1].Revision != 2 || page.NextBeforeRevision != 2 {
		t.Fatalf("首页或下一页游标错误: %+v %v", page, err)
	}
	page, err = svc.Resolutions(ctx, run.ID, "finding", page.NextBeforeRevision, 2)
	if err != nil || page.Latest.Revision != 3 || len(page.Data) != 1 || page.Data[0].Revision != 1 || page.NextBeforeRevision != 0 {
		t.Fatalf("历史分页应保持最新状态: %+v %v", page, err)
	}
	for _, tc := range []struct {
		finding               string
		before, limit, status int
	}{{"", 0, 0, 400}, {"missing", 0, 0, 404}, {"finding", -1, 0, 400}, {"finding", 0, 101, 400}} {
		_, err := svc.Resolutions(ctx, run.ID, tc.finding, tc.before, tc.limit)
		status, _ := StringError(err)
		if status != tc.status {
			t.Fatalf("非法查询%+v应返回%d，得到%d", tc, tc.status, status)
		}
	}
	if _, err = svc.AddResolution(ctx, run.ID, ResolutionInput{FindingID: "finding", Action: "waiting_supplier", Reason: "stale", ExpectedRevision: 0}); err == nil {
		t.Fatal("过期版本不能覆盖历史")
	}
	read, _ := svc.GetRun(run.ID)
	after, _ := encode(read)
	if after != body {
		t.Fatal("人工处理不应改变原批次")
	}
	if err = st.DeleteKV(resolutionEventKind, resolutionKey(run.ID, "finding")+":2"); err != nil {
		t.Fatal(err)
	}
	if _, err = svc.Resolutions(ctx, run.ID, "finding", 0, 0); err == nil {
		t.Fatal("历史缺口不能冒充完整成功")
	}
}
