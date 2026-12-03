package reconciliation

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"
)

// TestCalendarPeriod 验证日周月的来源时区、周一边界、闰月、DST及当前/未来状态；纯函数无需清理。
func TestCalendarPeriod(t *testing.T) {
	now := time.Date(2026, 12, 3, 8, 0, 0, 0, time.UTC)
	for _, tc := range []struct{ zone, grain, date, from, to, state string }{
		{"Asia/Shanghai", "day", "2026-12-02", "2026-12-01T16:00:00Z", "2026-12-02T16:00:00Z", "closed"},
		{"Asia/Shanghai", "week", "2026-12-03", "2026-11-29T16:00:00Z", "2026-12-06T16:00:00Z", "open"},
		{"UTC", "month", "2024-02-29", "2024-02-01T00:00:00Z", "2024-03-01T00:00:00Z", "closed"},
		{"UTC", "month", "2026-12-03", "2026-12-01T00:00:00Z", "2027-01-01T00:00:00Z", "open"},
		{"UTC", "day", "2026-12-04", "2026-12-04T00:00:00Z", "2026-12-05T00:00:00Z", "future"},
		{"UTC", "week", "2021-01-01", "2020-12-28T00:00:00Z", "2021-01-04T00:00:00Z", "closed"},
		{"America/New_York", "day", "2026-03-08", "2026-03-08T05:00:00Z", "2026-03-09T04:00:00Z", "closed"},
		{"America/New_York", "day", "2026-11-01", "2026-11-01T04:00:00Z", "2026-11-02T05:00:00Z", "closed"},
		{"Europe/Berlin", "month", "2026-10-15", "2026-09-30T22:00:00Z", "2026-10-31T23:00:00Z", "closed"},
	} {
		got, err := calendarPeriod(tc.zone, tc.grain, tc.date, now)
		if err != nil || got.From != tc.from || got.To != tc.to || got.State != tc.state || got.Date != tc.date {
			t.Fatalf("自然账期 %+v 错误：%+v %v", tc, got, err)
		}
		if _, _, err := parseRange(tc.zone, got.From, got.To); err != nil {
			t.Fatalf("自然账期必须可提交原采集接口，包含DST 31日+1小时：%+v %v", got, err)
		}
	}
	if got, err := calendarPeriod("Asia/Shanghai", "", "", now); err != nil || got.Date != "2026-12-03" || got.Granularity != "day" {
		t.Fatalf("默认来源时区今天失败：%+v %v", got, err)
	}
	for _, tc := range []struct{ zone, grain, date string }{{"bad", "day", "2026-12-01"}, {"", "day", "2026-12-01"}, {"UTC", "year", "2026-12-01"}, {"UTC", "day", "2026-02-30"}, {"UTC", "day", "bad"}, {"UTC", "month", "9999-12-01"}, {"UTC", "week", "0001-01-01"}, {"UTC", "day", "0000-01-01"}} {
		_, err := calendarPeriod(tc.zone, tc.grain, tc.date, now)
		// 公历元年1月1日恰为周一，仍是合法的完整周。
		if tc.date == "0001-01-01" {
			if err != nil {
				t.Fatal(err)
			}
			continue
		}
		if status, _ := StringError(err); err == nil || status != 400 {
			t.Fatalf("非法自然账期未拒绝：%+v %v", tc, err)
		}
	}
	if _, err := calendarPeriod("UTC", "day", "2026-12-01", time.Time{}); err == nil {
		t.Fatal("空时钟不能计算账期状态")
	}
}

// TestPeriodCrossMidnight 验证期末前开始、期末后完成不能封账，重采会同时刷新起止观察时间且不改旧 Run。
// 对缺失、非法或倒序开始时间保守要求重采；独立内存证据无外部清理需求。
func TestPeriodCrossMidnight(t *testing.T) {
	svc, st, run := periodFixture(t)
	run.collectionStartedAt = time.Date(2026, 12, 1, 23, 59, 59, 0, time.UTC)
	run.CreatedAt = "2026-12-02T00:00:01Z"
	if _, err := svc.PersistRun(t.Context(), run); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 2, 2, 0, 0, 0, time.UTC)
	view, err := svc.Period(t.Context(), run.SourceID, "day", "2026-12-01", now)
	if err != nil || view.Run != nil || !contains(view.Reasons, "period_not_finalized") {
		t.Fatalf("跨午夜采集不能封账：%+v %v", view, err)
	}
	run.collectionStartedAt = time.Date(2026, 12, 2, 1, 0, 0, 0, time.UTC)
	run.CreatedAt = "2026-12-02T01:00:01Z"
	saved, err := svc.PersistRun(t.Context(), run)
	if err != nil || saved.CreatedAt != "2026-12-02T00:00:01Z" {
		t.Fatalf("重采不应改原Run创建时刻：%+v %v", saved, err)
	}
	view, err = svc.Period(t.Context(), run.SourceID, "day", "2026-12-01", now)
	if err != nil || view.Coverage != "complete" || *view.CollectedAt != run.CreatedAt {
		t.Fatalf("封账后重采应刷新时效：%+v %v", view, err)
	}
	key := periodSnapshotKey(run.SourceID, SourceScopeRevision(run.Source), run.From, run.To)
	pointer, _ := snapshotFromRun(run, run.ID)
	for _, started := range []string{"", "invalid", "2026-12-02T01:00:02Z"} {
		pointer.StartedAt = started
		body, _ := encode(pointer)
		_ = st.PutKV(periodSnapshotKind, key, body)
		view, err = svc.Period(t.Context(), run.SourceID, "day", "2026-12-01", now)
		if err != nil || view.Run != nil || !view.CanCollect || !contains(view.Reasons, "period_not_finalized") {
			t.Fatalf("开始时间%q不应被推断为完整：%+v %v", started, view, err)
		}
	}
	for _, started := range []time.Time{{}, now.Add(time.Hour)} {
		run.collectionStartedAt = started
		if err := svc.publishPeriodSnapshot(t.Context(), run, saved); err == nil {
			t.Fatal("缺失或倒序时间不能发布新指针")
		}
	}
}

// periodFixture 创建无网络的独立来源和完整日账快照；固定时刻便于覆盖幂等与封账，内存数据自动释放。
func periodFixture(t *testing.T) (*Service, memoryStore, Run) {
	t.Helper()
	st := memoryStore{}
	source := fixtureSource()
	source.ID, source.HasCredential = "period-source", true
	body, _ := encode(source)
	if err := st.PutKV(sourceKind, source.ID, body); err != nil {
		t.Fatal(err)
	}
	return &Service{Store: st, Actor: ResolutionActor{ID: "admin", Kind: "session"}}, st, Run{ID: "a", SourceID: source.ID, Source: source, From: "2026-12-01T00:00:00Z", To: "2026-12-02T00:00:00Z", CreatedAt: "2026-12-02T01:00:00Z", collectionStartedAt: time.Date(2026, 12, 2, 0, 59, 0, 0, time.UTC), CollectionComplete: true, Totals: Totals{XHubUSD: "1", SupplierUSD: "1", DifferenceUSD: "0"}}
}

// TestPeriodSnapshotLifecycle 验证旧无指针不猜测、导入/在线碰撞兼容、A→B→A、重复采集刷新及重叠窗口不相加。
// 使用独立内存存储；原 Run 和导出事实保持不变，真实事务回滚由 PostgreSQL regression 覆盖。
func TestPeriodSnapshotLifecycle(t *testing.T) {
	svc, st, prepared := periodFixture(t)
	now := time.Date(2026, 12, 3, 8, 0, 0, 0, time.UTC)
	legacy := prepared
	legacy.CollectionComplete = false
	legacy.collectionStartedAt = time.Time{}
	if _, err := svc.PersistRun(t.Context(), legacy); err != nil {
		t.Fatal(err)
	}
	view, err := svc.Period(t.Context(), prepared.SourceID, "day", "2026-12-01", now)
	if err != nil || view.Run != nil || view.Coverage != "collection_required" || !contains(view.Reasons, "period_snapshot_required") {
		t.Fatalf("旧批次不能冒充完整账期：%+v %v", view, err)
	}
	first, err := svc.PersistRun(t.Context(), prepared)
	if err != nil || first.ID == legacy.ID || !first.CollectionComplete {
		t.Fatalf("导入碰撞应创建独立全量快照：%+v %v", first, err)
	}
	old, _ := svc.GetRun(legacy.ID)
	if !reflect.DeepEqual(old, legacy) {
		t.Fatal("导入证据被完整采集覆盖")
	}
	view, err = svc.Period(t.Context(), prepared.SourceID, "day", "2026-12-01", now)
	if err != nil || view.Run.ID != first.ID || view.Coverage != "complete" || *view.CollectedAt != prepared.CreatedAt {
		t.Fatalf("完整账期读取错误：%+v %v", view, err)
	}
	prepared.CreatedAt = "2026-12-03T01:00:00Z"
	prepared.collectionStartedAt = time.Date(2026, 12, 3, 0, 59, 0, 0, time.UTC)
	reused, err := svc.PersistRun(t.Context(), prepared)
	if err != nil || reused.ID != first.ID || reused.CreatedAt != first.CreatedAt {
		t.Fatalf("相同内容应复用旧证据：%+v %v", reused, err)
	}
	view, _ = svc.Period(t.Context(), prepared.SourceID, "day", "2026-12-01", now)
	if *view.CollectedAt != prepared.CreatedAt {
		t.Fatal("相同Run未刷新采集时刻")
	}
	second := prepared
	second.ID, second.CreatedAt, second.Totals.SupplierUSD = "b", "2026-12-03T02:00:00Z", "2"
	if _, err := svc.PersistRun(t.Context(), second); err != nil {
		t.Fatal(err)
	}
	prepared.CreatedAt = "2026-12-03T03:00:00Z"
	prepared.collectionStartedAt = time.Date(2026, 12, 3, 2, 59, 0, 0, time.UTC)
	if _, err := svc.PersistRun(t.Context(), prepared); err != nil {
		t.Fatal(err)
	}
	view, _ = svc.Period(t.Context(), prepared.SourceID, "day", "2026-12-01", now)
	if view.Run.ID != first.ID || view.Run.Totals.SupplierUSD != "1" {
		t.Fatal("A→B→A必须按采集指针选最新A，不能按创建时间或相加")
	}
	second.CreatedAt = "2026-12-03T00:00:00Z"
	second.collectionStartedAt = time.Date(2026, 12, 2, 23, 59, 0, 0, time.UTC)
	if _, err := svc.PersistRun(t.Context(), second); err != nil {
		t.Fatal(err)
	}
	view, _ = svc.Period(t.Context(), prepared.SourceID, "day", "2026-12-01", now)
	if view.Run.ID != first.ID {
		t.Fatal("旧采集晚发布覆盖了新指针")
	}
	month, err := svc.Period(t.Context(), prepared.SourceID, "month", "2026-12-01", now)
	if err != nil || month.Run != nil {
		t.Fatal("日批次不能累加冒充月账")
	}
	source := prepared.Source
	source.Name = "renamed"
	body, _ := encode(source)
	_ = st.PutKV(sourceKind, source.ID, body)
	if view, err = svc.Period(t.Context(), source.ID, "day", "2026-12-01", now); err != nil || view.Run == nil {
		t.Fatal("仅改名不应丢失相同范围快照")
	}
	source.UpstreamKeyIDs = []string{"new-key"}
	body, _ = encode(source)
	_ = st.PutKV(sourceKind, source.ID, body)
	if view, err = svc.Period(t.Context(), source.ID, "day", "2026-12-01", now); err != nil || view.Run != nil {
		t.Fatal("来源范围改变后串入旧账单")
	}
}

// TestPeriodOpenAndClosed 验证进行中只显示采集快照，跨期后需重采，未来与无授权不能采集；固定时钟无清理需求。
func TestPeriodOpenAndClosed(t *testing.T) {
	svc, st, run := periodFixture(t)
	run.CreatedAt = "2026-12-01T12:00:00Z"
	run.collectionStartedAt = time.Date(2026, 12, 1, 11, 59, 0, 0, time.UTC)
	if _, err := svc.PersistRun(t.Context(), run); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 1, 13, 0, 0, 0, time.UTC)
	view, err := svc.Period(t.Context(), run.SourceID, "day", "2026-12-01", now)
	if err != nil || view.Run == nil || view.Coverage != "as_of" {
		t.Fatalf("进行中账期不能声称整期完成：%+v %v", view, err)
	}
	now = time.Date(2026, 12, 2, 0, 0, 0, 0, time.UTC)
	view, err = svc.Period(t.Context(), run.SourceID, "day", "2026-12-01", now)
	if err != nil || view.Run != nil || !contains(view.Reasons, "period_not_finalized") {
		t.Fatalf("跨期后旧快照不能自动封账：%+v %v", view, err)
	}
	run.CreatedAt = stamp(now)
	run.collectionStartedAt = now
	if _, err := svc.PersistRun(t.Context(), run); err != nil {
		t.Fatal(err)
	}
	view, err = svc.Period(t.Context(), run.SourceID, "day", "2026-12-01", now)
	if err != nil || view.Coverage != "complete" {
		t.Fatalf("期末边界成功采集应完整：%+v %v", view, err)
	}
	view, err = svc.Period(t.Context(), run.SourceID, "day", "2026-12-03", now)
	if err != nil || view.CanCollect || view.Run != nil || !contains(view.Reasons, "period_not_started") {
		t.Fatalf("未来账期不应可采集：%+v %v", view, err)
	}
	for _, auth := range []string{"credential_required", "reauthorization_required"} {
		source := run.Source
		if auth == "credential_required" {
			source.HasCredential = false
		} else {
			source.AuthorizationStatus = auth
		}
		body, _ := encode(source)
		_ = st.PutKV(sourceKind, source.ID, body)
		view, err = svc.Period(t.Context(), source.ID, "day", "2026-12-01", now)
		if err != nil || view.CanCollect || view.Run == nil || !contains(view.Reasons, auth) {
			t.Fatalf("授权失效仍可读证据但不能采集：%+v %v", view, err)
		}
	}
}

// periodErrorStore 对指定文档读取注入存储故障，验证 period 接口不将故障伪装为没有账单；只用于内存测试。
type periodErrorStore struct {
	Store
	kind string
}

// GetKV 对目标类别返回确定性错误，其余委托原存储；不修改数据，供来源/指针/Run失败分支共用。
func (s periodErrorStore) GetKV(kind, key string) (map[string]any, error) {
	if kind == s.kind {
		return nil, errors.New("fixture unavailable")
	}
	return s.Store.GetKV(kind, key)
}

// TestPeriodCorruption 验证读取故障、损坏或跨窗口指针、缺失Run与非法输入返回明确错误；内存数据每例独立。
func TestPeriodCorruption(t *testing.T) {
	for _, scenario := range []string{"source_error", "pointer_error", "run_error", "pointer_identity", "pointer_time", "pointer_window", "run_missing", "run_incomplete", "run_window", "run_scope", "run_identity", "collected_before_run", "canceled"} {
		t.Run(scenario, func(t *testing.T) {
			svc, st, run := periodFixture(t)
			if _, err := svc.PersistRun(t.Context(), run); err != nil {
				t.Fatal(err)
			}
			key := periodSnapshotKey(run.SourceID, SourceScopeRevision(run.Source), run.From, run.To)
			pointer, _ := snapshotFromRun(run, run.ID)
			ctx := t.Context()
			switch scenario {
			case "source_error":
				svc.Store = periodErrorStore{st, sourceKind}
			case "pointer_error":
				svc.Store = periodErrorStore{st, periodSnapshotKind}
			case "run_error":
				svc.Store = periodErrorStore{st, runKind}
			case "pointer_identity":
				pointer.SourceID = "other"
			case "pointer_time":
				pointer.CollectedAt = "bad"
			case "pointer_window":
				pointer.To = "2026-12-02T00:00:00.000000001Z"
			case "run_missing":
				pointer.RunID = "missing"
			case "run_incomplete":
				run.CollectionComplete = false
			case "run_window":
				run.To = "2026-12-02T00:00:00.000000001Z"
			case "run_scope":
				run.Source.AccountID = "wrong"
			case "run_identity":
				run.ID = "wrong"
			case "collected_before_run":
				pointer.CollectedAt = "2026-12-02T00:00:00Z"
			case "canceled":
				var cancel context.CancelFunc
				ctx, cancel = context.WithCancel(ctx)
				cancel()
			}
			body, _ := encode(pointer)
			_ = st.PutKV(periodSnapshotKind, key, body)
			body, _ = encode(run)
			_ = st.PutKV(runKind, "a", body)
			view, err := svc.Period(ctx, "period-source", "day", "2026-12-01", time.Date(2026, 12, 3, 0, 0, 0, 0, time.UTC))
			if status, _ := StringError(err); err == nil || status != 500 || view.Run != nil {
				t.Fatalf("损坏%s必须500而非空成功：%+v %v", scenario, view, err)
			}
		})
	}
	svc, _, _ := periodFixture(t)
	for _, tc := range []struct {
		source, grain, date string
		status              int
	}{{"missing", "day", "2026-12-01", 404}, {"period-source", "year", "2026-12-01", 400}, {"period-source", "day", "bad", 400}} {
		_, err := svc.Period(t.Context(), tc.source, tc.grain, tc.date, time.Now())
		if status, _ := StringError(err); err == nil || status != tc.status {
			t.Fatalf("非法查询错误状态：%+v %v", tc, err)
		}
	}
}

// TestSnapshotPublishingValidation 验证发布拒绝损坏时间、身份、相同采集时刻的冲突与旧指针故障；不涉及外部服务。
func TestSnapshotPublishingValidation(t *testing.T) {
	for _, field := range []string{"complete", "id", "source", "from", "to", "created"} {
		_, _, run := periodFixture(t)
		switch field {
		case "complete":
			run.CollectionComplete = false
		case "id":
			run.SourceID = ""
		case "source":
			run.Source.ID = "wrong"
		case "from":
			run.From = "bad"
		case "to":
			run.To = run.From
		case "created":
			run.CreatedAt = "bad"
		}
		if _, err := snapshotFromRun(run, run.ID); err == nil {
			t.Fatalf("损坏发布字段%s未拒绝", field)
		}
	}
	svc, st, run := periodFixture(t)
	if _, err := svc.PersistRun(t.Context(), run); err != nil {
		t.Fatal(err)
	}
	other := run
	other.ID = "b"
	if _, err := svc.PersistRun(t.Context(), other); err == nil {
		t.Fatal("同一采集时刻不同证据不能猜最新")
	}
	key := periodSnapshotKey(run.SourceID, SourceScopeRevision(run.Source), run.From, run.To)
	_ = st.PutKV(periodSnapshotKind, key, `{}`)
	run.CreatedAt = "2026-12-03T00:00:00Z"
	if _, err := svc.PersistRun(t.Context(), run); err == nil {
		t.Fatal("损坏既有指针不能静默覆盖")
	}
}
