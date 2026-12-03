package reconciliation

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"testing"
)

// scopeRunFixture 构造纳秒精度的冻结 Sub2API 或 NewAPI 范围，供原因解释与摘要单元测试。
// 返回独立批次和供应商原始行；不访问当前来源配置，所有数据仅在内存无需外部清理。
func scopeRunFixture(platform string) (Run, map[string]any) {
	run := Run{ID: "run", SourceID: "source", Source: Source{ID: "source", Platform: platform, AccountID: "7", UpstreamKeyIDs: []string{"3"}}, From: "2026-12-02T08:16:04.862826Z", To: "2026-12-02T08:17:28.798092Z"}
	return run, map[string]any{"user_id": "7", "token_id": "3", "api_key_id": "3", "created_at": "2026-12-02T08:16:00Z", "type": "2"}
}

// TestFrozenScopeReasons 验证两家日志的半开时间边界、账号与 Key 缺失、多重排除以及旧快照损坏。
// 全部由冻结输入计算，纳秒边界不会因浏览器毫秒精度改变结论；纯函数无数据库副作用。
func TestFrozenScopeReasons(t *testing.T) {
	cases := []struct {
		name     string
		platform string
		change   func(*Run, map[string]any)
		want     []string
	}{
		{"sub_before", "sub2api", func(*Run, map[string]any) {}, []string{"before_period"}},
		{"new_before", "newapi", func(*Run, map[string]any) {}, []string{"before_period"}},
		{"nanosecond_before", "sub2api", func(_ *Run, row map[string]any) { row["created_at"] = "2026-12-02T08:16:04.862825999Z" }, []string{"before_period"}},
		{"included_start_cannot_explain_outside", "sub2api", func(run *Run, row map[string]any) { row["created_at"] = run.From }, []string{"invalid_scope"}},
		{"excluded_end", "sub2api", func(run *Run, row map[string]any) { row["created_at"] = run.To }, []string{"after_period"}},
		{"nanosecond_inside", "sub2api", func(_ *Run, row map[string]any) { row["created_at"] = "2026-12-02T08:17:28.798091999Z" }, []string{"invalid_scope"}},
		{"timezone_offset_end", "sub2api", func(_ *Run, row map[string]any) { row["created_at"] = "2026-12-02T16:17:28.798092+08:00" }, []string{"after_period"}},
		{"unix_seconds", "newapi", func(_ *Run, row map[string]any) { row["created_at"] = 1 }, []string{"before_period"}},
		{"all_mismatches", "newapi", func(_ *Run, row map[string]any) { row["user_id"], row["token_id"], row["type"] = "8", "4", "5" }, []string{"before_period", "account_mismatch", "key_mismatch", "non_consumption"}},
		{"sub_key_field", "sub2api", func(_ *Run, row map[string]any) { row["api_key_id"] = "4" }, []string{"before_period", "key_mismatch"}},
		{"sub_ignores_newapi_type", "sub2api", func(_ *Run, row map[string]any) { row["type"] = "5" }, []string{"before_period"}},
		{"missing_account", "sub2api", func(_ *Run, row map[string]any) { delete(row, "user_id") }, []string{"before_period", "missing_account"}},
		{"invalid_account", "sub2api", func(_ *Run, row map[string]any) { row["user_id"] = true }, []string{"before_period", "missing_account"}},
		{"missing_new_key", "newapi", func(_ *Run, row map[string]any) { delete(row, "token_id") }, []string{"before_period", "missing_key"}},
		{"missing_sub_key", "sub2api", func(_ *Run, row map[string]any) { delete(row, "api_key_id") }, []string{"before_period", "missing_key"}},
		{"unrestricted_key", "sub2api", func(run *Run, row map[string]any) { run.Source.UpstreamKeyIDs = nil; delete(row, "api_key_id") }, []string{"before_period"}},
		{"missing_event_type", "newapi", func(_ *Run, row map[string]any) { delete(row, "type") }, []string{"before_period", "missing_event_type"}},
		{"invalid_time", "sub2api", func(_ *Run, row map[string]any) { row["created_at"] = "2026-12-02 08:16:00" }, []string{"invalid_time"}},
		{"missing_time", "newapi", func(_ *Run, row map[string]any) { delete(row, "created_at") }, []string{"invalid_time"}},
		{"legacy_source", "sub2api", func(run *Run, _ map[string]any) { run.Source = Source{} }, []string{"invalid_scope", "before_period"}},
		{"invalid_window", "sub2api", func(run *Run, _ map[string]any) { run.To = run.From }, []string{"invalid_scope"}},
		{"missing_window", "sub2api", func(run *Run, _ map[string]any) { run.From = "" }, []string{"invalid_scope"}},
		{"unknown_platform", "sub2api", func(run *Run, _ map[string]any) { run.Source.Platform = "other" }, []string{"invalid_scope", "before_period"}},
		{"missing_scope_account", "sub2api", func(run *Run, _ map[string]any) { run.Source.AccountID = "" }, []string{"invalid_scope", "before_period"}},
		{"empty_scope_key", "sub2api", func(run *Run, _ map[string]any) { run.Source.UpstreamKeyIDs = []string{""} }, []string{"invalid_scope", "before_period", "key_mismatch"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			run, row := scopeRunFixture(tc.platform)
			tc.change(&run, row)
			if got := frozenScopeReasons(run, row); !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("范围解释 %s 错误：得到 %v，应为 %v", tc.name, got, tc.want)
			}
		})
	}
}

// observedSummaryStore 记录摘要的批量查询范围，拒绝分类扫描和逐条读取人工事件；错误只在指定边界注入。
type observedSummaryStore struct {
	memoryStore
	batchCalls int
	keys       []string
	batchError error
}

// GetKVs 记录唯一批量查询并委托隔离内存，供验证大批次复杂度及存储失败不能伪装成功。
func (s *observedSummaryStore) GetKVs(ctx context.Context, kind string, keys []string) (map[string]map[string]any, error) {
	s.batchCalls++
	s.keys = append([]string{}, keys...)
	if s.batchError != nil {
		return nil, s.batchError
	}
	return s.memoryStore.GetKVs(ctx, kind, keys)
}

// GetKV 仅允许读取批次本体；若摘要退化为逐 finding 读取或依赖当前来源，会明确返回错误。
func (s *observedSummaryStore) GetKV(kind, key string) (map[string]any, error) {
	if kind != runKind {
		return nil, errors.New("unexpected individual lookup")
	}
	return s.memoryStore.GetKV(kind, key)
}

// ListKV 始终拒绝全分类扫描，防止读取其他批次或其他来源的人工处理历史。
func (s *observedSummaryStore) ListKV(string) ([]map[string]any, error) {
	return nil, errors.New("unexpected unscoped scan")
}

// TestReviewSummary 验证最新状态仅来自本批次、旧事件兼容、来源冻结、不改 Run，以及一万条记录只执行一次批量读取。
// 使用隔离内存和调用计数替身，真实 SQL 及 HTTP 权限由后台回归覆盖；测试数据自动随内存释放。
func TestReviewSummary(t *testing.T) {
	st := &observedSummaryStore{memoryStore: memoryStore{}}
	run, row := scopeRunFixture("sub2api")
	for i := range 10000 {
		run.Findings = append(run.Findings, Finding{ID: fmt.Sprintf("finding-%d", i)})
	}
	run.Findings[0].Reasons, run.Findings[0].SupplierRecord = []string{"out_of_scope"}, row
	body, _ := encode(run)
	if err := st.PutKV(runKind, run.ID, body); err != nil {
		t.Fatal(err)
	}
	// 最新来源被改为其他账号不影响历史快照；遗留无分类事件也保留其原状态。
	if err := st.PutKV(sourceKind, run.SourceID, `{"id":"source","account_id":"999"}`); err != nil {
		t.Fatal(err)
	}
	event := ResolutionEvent{ID: "event", RunID: run.ID, FindingID: run.Findings[0].ID, Revision: 2, State: "accepted", Action: "accept_difference"}
	eventBody, _ := encode(event)
	if err := st.PutKV(resolutionLatestKind, resolutionKey(run.ID, event.FindingID), eventBody); err != nil {
		t.Fatal(err)
	}
	if err := st.PutKV(resolutionLatestKind, resolutionKey("other-run", "other-finding"), eventBody); err != nil {
		t.Fatal(err)
	}
	svc := Service{Store: st}
	summary, err := svc.ReviewSummary(t.Context(), run.ID)
	if err != nil || summary.RunID != run.ID || len(summary.Resolutions) != 1 || summary.Resolutions[event.FindingID].Revision != 2 || st.batchCalls != 1 || len(st.keys) != 10000 {
		t.Fatalf("摘要应只有本批次最新处理并使用一次批量查询：%+v 调用=%d 键=%d err=%v", summary, st.batchCalls, len(st.keys), err)
	}
	if len(summary.ScopeReasons) != 1 || !reflect.DeepEqual(summary.ScopeReasons[event.FindingID], []string{"before_period"}) {
		t.Fatalf("范围解释应使用冻结配置且只解释 out_of_scope：%+v", summary.ScopeReasons)
	}
	read, _ := svc.GetRun(run.ID)
	after, _ := encode(read)
	if after != body {
		t.Fatal("摘要改变了冻结批次")
	}
	for _, key := range st.keys {
		if key == resolutionKey("other-run", "other-finding") {
			t.Fatal("摘要查询了其他批次的处理记录")
		}
	}
}

// TestReviewSummaryFailures 验证空摘要、未知批次、缺失批量能力、损坏事件及存储错误均有明确契约。
// 单元输入不持久化到外部；所有错误应返回空响应和正确状态，不能把读取失败冒充未处理。
func TestReviewSummaryFailures(t *testing.T) {
	st := &observedSummaryStore{memoryStore: memoryStore{}}
	run := Run{ID: "run", Findings: []Finding{{ID: "finding"}}}
	body, _ := encode(run)
	if err := st.PutKV(runKind, run.ID, body); err != nil {
		t.Fatal(err)
	}
	svc := Service{Store: st}
	result, err := svc.ReviewSummary(t.Context(), run.ID)
	if err != nil || result.Resolutions == nil || result.ScopeReasons == nil || len(result.Resolutions) != 0 {
		t.Fatalf("空摘要必须返回非 nil 映射：%+v %v", result, err)
	}
	if _, err = svc.ReviewSummary(t.Context(), "missing"); err == nil {
		t.Fatal("未知批次不能返回摘要")
	} else if status, _ := StringError(err); status != 404 {
		t.Fatalf("未知批次应404，得到 %v", err)
	}
	for _, bad := range []string{`{}`, `{"id":"event","run_id":"other","finding_id":"finding","revision":1,"state":"accepted"}`, `{"id":"event","run_id":"run","finding_id":"other","revision":1,"state":"accepted"}`, `{"id":"event","run_id":"run","finding_id":"finding","revision":0,"state":"accepted"}`, `{"id":"event","run_id":"run","finding_id":"finding","revision":1,"state":"invalid"}`, `{"id":"event","revision":"bad"}`} {
		if err := st.PutKV(resolutionLatestKind, resolutionKey(run.ID, "finding"), bad); err != nil {
			t.Fatal(err)
		}
		result, err = svc.ReviewSummary(t.Context(), run.ID)
		if status, _ := StringError(err); err == nil || status != 500 || result.RunID != "" {
			t.Fatalf("损坏记录不能返回部分成功：%s %+v %v", bad, result, err)
		}
	}
	st.batchError = errors.New("unavailable")
	if result, err = svc.ReviewSummary(t.Context(), run.ID); err == nil || result.RunID != "" {
		t.Fatal("批量读取失败被掩盖")
	}
	// 仅暴露旧 KVStore 方法，确保可选能力缺失时不会退回一万次查询。
	svc.Store = struct{ Store }{Store: st}
	if _, err = svc.ReviewSummary(t.Context(), run.ID); err == nil {
		t.Fatal("缺少批量能力必须明确失败")
	}
	svc.Store, st.batchError = st, nil
	for _, badRun := range []Run{{ID: "other"}, {ID: run.ID, Findings: []Finding{{ID: ""}}}, {ID: run.ID, Findings: []Finding{{ID: "same"}, {ID: "same"}}}} {
		bad, _ := encode(badRun)
		if err := st.PutKV(runKind, run.ID, bad); err != nil {
			t.Fatal(err)
		}
		if _, err := svc.ReviewSummary(t.Context(), run.ID); err == nil {
			t.Fatalf("批次身份或 finding 标识损坏必须失败：%+v", badRun)
		}
	}
}
