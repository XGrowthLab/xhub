package reconciliation

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/iam"
	"github.com/sunqirui1987/xhub/internal/store"
)

// jobMemory 为并发采集单元测试提供独立锁；真实跨进程持久化由 PostgreSQL regression 验证。
type jobMemory struct {
	data   memoryStore
	mu     sync.Mutex
	scopes sync.Map
}

// AppendAudit 对并发测试的审计写入加数据锁；跨表事务原子性不由内存夹具模拟。
func (m *jobMemory) AppendAudit(ctx context.Context, actor iam.Actor, event iam.Audit) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.data.AppendAudit(ctx, actor, event)
}

// ListKV 返回快照列表，避免后台观察任务时访问未加锁的内存映射。
func (m *jobMemory) ListKV(k string) ([]map[string]any, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.data.ListKV(k)
}

// GetKV 返回单条只读记录，写操作总是替换完整对象。
func (m *jobMemory) GetKV(k, id string) (map[string]any, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.data.GetKV(k, id)
}

// GetKVs 在并发夹具中一次读取指定压缩块/处理记录，保持与真实事务存储相同的批量能力；内存随测试释放。
func (m *jobMemory) GetKVs(ctx context.Context, kind string, ids []string) (map[string]map[string]any, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.data.GetKVs(ctx, kind, ids)
}

// GetKVsBounded 对并发压缩读取加入同一内存锁并验证字节预算；真实 SQL 先限长行为由存储回归覆盖。
func (m *jobMemory) GetKVsBounded(ctx context.Context, kind string, ids []string, valueBytes, totalBytes int) (map[string]map[string]any, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.data.GetKVsBounded(ctx, kind, ids, valueBytes, totalBytes)
}

// PutKV 模拟序列化后持久化，禁止共享待写对象。
func (m *jobMemory) PutKV(k, id, b string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.data.PutKV(k, id, b)
}

// DeleteKV 只删除目标测试元数据。
func (m *jobMemory) DeleteKV(k, id string) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.data.DeleteKV(k, id)
}

// CreateKVIfAbsent 在内存中模拟原子批次保存。
func (m *jobMemory) CreateKVIfAbsent(ctx context.Context, k, id, b string) (bool, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.data.CreateKVIfAbsent(ctx, k, id, b)
}

// WithKVLock 按来源互斥，不把业务存储 mutex 持有到外部 HTTP。
func (m *jobMemory) WithKVLock(_ context.Context, scope string, fn func(Store) error) error {
	v, _ := m.scopes.LoadOrStore(scope, &sync.Mutex{})
	lock := v.(*sync.Mutex)
	lock.Lock()
	defer lock.Unlock()
	return fn(m)
}

// jobFixture 创建来源、受控时钟和本地账单上游；t.Cleanup 自动关 HTTP，不使用外部凭据。
func jobFixture(t *testing.T, handler http.HandlerFunc) (*Collector, Source, *time.Time) {
	t.Helper()
	up := httptest.NewServer(handler)
	t.Cleanup(up.Close)
	svc := &Service{Store: &jobMemory{data: memoryStore{}}, Key: "job-fixture", ReadLocal: func(context.Context, Source, time.Time, time.Time) ([]LocalRecord, error) { return nil, nil }}
	src := fixtureSource()
	src.BaseURL = up.URL
	src.Credential = "fixture-token"
	saved, err := svc.Save(t.Context(), "", src)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 2, 0, 0, 0, 0, time.UTC)
	return &Collector{Service: svc, Now: func() time.Time { return now }}, saved, &now
}

// emptyBilling 以真实 NewAPI 状态和 NDJSON 终止行契约返回空完整账期，用于测试调度而不复制匹配测试。
func emptyBilling(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/api/status" {
		_, _ = w.Write([]byte(`{"success":true,"data":{"quota_per_unit":500000}}`))
		return
	}
	_, _ = w.Write([]byte("{\"success\":true,\"data\":{\"count\":0}}\n"))
}

// TestCollectionJobLifecycle 验证同窗口去重、范围冲突、持久化成功和重启读取；所有数据在内存夹具中清理。
func TestCollectionJobLifecycle(t *testing.T) {
	var calls atomic.Int32
	c, src, _ := jobFixture(t, func(w http.ResponseWriter, r *http.Request) { calls.Add(1); emptyBilling(w, r) })
	input := RunInput{From: "2026-12-01", To: "2026-12-01"}
	job, err := c.Enqueue(t.Context(), src.ID, input)
	if err != nil {
		t.Fatal(err)
	}
	again, err := c.Enqueue(t.Context(), src.ID, input)
	if err != nil || again.ID != job.ID {
		t.Fatal("重复点击应返回在途任务", err)
	}
	if _, err = c.Enqueue(t.Context(), src.ID, RunInput{From: "2026-11-30", To: "2026-12-01"}); err == nil {
		t.Fatal("同来源不得并发采集不同窗口")
	}
	if _, err = c.Enqueue(t.Context(), src.ID, RunInput{From: input.From, To: input.To, Records: []map[string]any{}}); err == nil {
		t.Fatal("异步网络任务不得混入文件记录")
	}
	if err = c.Process(t.Context(), job.ID); err != nil {
		t.Fatal(err)
	}
	restarted := Collector{Service: c.Service}
	finished, err := restarted.Job(job.ID)
	if err != nil || finished.State != "succeeded" || finished.RunID == "" || finished.Attempts != 1 {
		t.Fatalf("任务终态丢失: %+v %v", finished, err)
	}
	if err = c.Process(t.Context(), job.ID); err != nil || calls.Load() != 2 {
		t.Fatal("终态任务不应重发网络请求", err, calls.Load())
	}
	if _, err = c.Service.GetRun(finished.RunID); err != nil {
		t.Fatal("成功任务必须指向持久化结果", err)
	}
	if PublicJob(CollectionJob{LeaseToken: "private"}).LeaseToken != "" {
		t.Fatal("内部租约不能公开")
	}
}

// TestCollectionRetryAndLease 验证退避、三次上限、进程中断租约恢复和迟到响应隔离；夹具关闭本地 HTTP。
func TestCollectionRetryAndLease(t *testing.T) {
	c, src, now := jobFixture(t, func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(503) })
	job, err := c.Enqueue(t.Context(), src.ID, RunInput{From: "2026-12-01", To: "2026-12-01"})
	if err != nil {
		t.Fatal(err)
	}
	for attempt := 1; attempt <= 3; attempt++ {
		if err = c.Process(t.Context(), job.ID); err != nil {
			t.Fatal(err)
		}
		got, _ := c.Job(job.ID)
		if got.Attempts != attempt {
			t.Fatal("重试次数不符", got)
		}
		if attempt < 3 {
			if got.State != "retry_wait" || got.NotBefore == "" {
				t.Fatal("临时错误必须退避", got)
			}
			_ = c.Process(t.Context(), job.ID)
			same, _ := c.Job(job.ID)
			if same.Attempts != attempt {
				t.Fatal("退避期不应外发")
			}
			*now = now.Add(6 * time.Minute)
		} else if got.State != "failed" {
			t.Fatal("超上限必须明确失败", got)
		}
	}
	c2, src2, clock := jobFixture(t, emptyBilling)
	queued, _ := c2.Enqueue(t.Context(), src2.ID, RunInput{From: "2026-12-01", To: "2026-12-01"})
	old, claimed, err := c2.claim(t.Context(), queued.ID)
	if err != nil || !claimed {
		t.Fatal(err)
	}
	if _, claimed, err = c2.claim(t.Context(), queued.ID); err != nil || claimed {
		t.Fatal("未到期租约不得被接管")
	}
	*clock = clock.Add(6 * time.Minute)
	if err = c2.Process(t.Context(), queued.ID); err != nil {
		t.Fatal(err)
	}
	if err = c2.finish(t.Context(), old, Run{ID: "stale-result"}, nil); err != nil {
		t.Fatal(err)
	}
	got, _ := c2.Job(queued.ID)
	if got.State != "succeeded" || got.RunID == "stale-result" || got.Attempts != 2 {
		t.Fatal("迟到实例覆盖了新结果", got)
	}
}

// TestCollectionCancellationAndSourceChange 验证取消和改源不会复用旧授权范围；无后台常驻进程。
func TestCollectionCancellationAndSourceChange(t *testing.T) {
	c, src, _ := jobFixture(t, emptyBilling)
	job, _ := c.Enqueue(t.Context(), src.ID, RunInput{From: "2026-12-01", To: "2026-12-01"})
	if _, err := c.Cancel(t.Context(), job.ID); err != nil {
		t.Fatal(err)
	}
	_ = c.Process(t.Context(), job.ID)
	got, _ := c.Job(job.ID)
	if got.State != "canceled" || got.Attempts != 0 {
		t.Fatal("取消任务仍执行", got)
	}
	job, _ = c.Enqueue(t.Context(), src.ID, RunInput{From: "2026-12-01", To: "2026-12-01"})
	src.UpstreamKeyIDs = []string{"changed-scope"}
	if _, err := c.Service.Save(t.Context(), src.ID, src); err != nil {
		t.Fatal(err)
	}
	_ = c.Process(t.Context(), job.ID)
	got, _ = c.Job(job.ID)
	if got.State != "failed" || got.LastError != "reconciliation_source_changed" {
		t.Fatal("旧任务不得按新映射核对", got)
	}
	job, _ = c.Enqueue(t.Context(), src.ID, RunInput{From: "2026-12-01", To: "2026-12-01"})
	if err := c.Service.Delete(src.ID); err != nil {
		t.Fatal(err)
	}
	got, _ = c.Job(job.ID)
	if got.State != "canceled" {
		t.Fatal("删除来源必须取消未完成任务", got)
	}
}

// TestCollectionScheduleCalendar 验证默认关闭、T+1重叠窗口、DST和停用；只修改夹具日历并清理内存。
func TestCollectionScheduleCalendar(t *testing.T) {
	c, src, now := jobFixture(t, emptyBilling)
	plan, err := c.Schedule(src.ID)
	if err != nil || plan.Enabled {
		t.Fatal("同步必须默认关闭")
	}
	plan, err = c.SaveSchedule(t.Context(), src.ID, CollectionSchedule{Enabled: true, Hour: 2, LookbackDays: 3})
	if err != nil {
		t.Fatal(err)
	}
	due, _ := time.Parse(time.RFC3339Nano, plan.NextRun)
	*now = due
	if err = c.queueSchedule(t.Context(), plan); err != nil {
		t.Fatal(err)
	}
	jobs, _ := c.Jobs(src.ID)
	if len(jobs) != 1 || jobs[0].From != "2026-11-29T00:00:00Z" || jobs[0].To != "2026-12-02T00:00:00Z" {
		t.Fatal("T+1窗口不符", jobs)
	}
	if err = c.queueSchedule(t.Context(), plan); err != nil {
		t.Fatal("重复调度应保持幂等", err)
	}
	if _, err = c.SaveSchedule(t.Context(), src.ID, CollectionSchedule{Enabled: false, Hour: 2, LookbackDays: 3}); err != nil {
		t.Fatal(err)
	}
	job, _ := c.Job(jobs[0].ID)
	if job.State != "canceled" {
		t.Fatal("停用必须取消定时队列", job)
	}
	loc, _ := time.LoadLocation("America/New_York")
	before := time.Date(2026, 3, 7, 3, 0, 0, 0, loc)
	next := nextDaily(before, 2, loc)
	if next.Day() != 8 || next.Hour() != 3 {
		t.Fatal("DST跳时应选该日下一个有效小时", next)
	}
	next = nextDaily(next, 2, loc)
	if next.Day() != 9 || next.Hour() != 2 {
		t.Fatal("DST后必须恢复配置小时", next)
	}
	if _, err = c.SaveSchedule(t.Context(), src.ID, CollectionSchedule{Enabled: true, Hour: 24, LookbackDays: 0}); err == nil {
		t.Fatal("非法计划应失败")
	}
}

// TestCollectionConcurrentClaim 验证两个进程对象只领取一次任务；HTTP 延迟由通道控制，结束时自动释放。
func TestCollectionConcurrentClaim(t *testing.T) {
	c, src, _ := jobFixture(t, emptyBilling)
	job, _ := c.Enqueue(t.Context(), src.ID, RunInput{From: "2026-12-01", To: "2026-12-01"})
	var count atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, ok, err := c.claim(t.Context(), job.ID)
			if err != nil {
				t.Error(err)
			}
			if ok {
				count.Add(1)
			}
		}()
	}
	wg.Wait()
	if count.Load() != 1 {
		t.Fatal("多实例重复领取", count.Load())
	}
	got, _ := c.Job(job.ID)
	raw, _ := json.Marshal(PublicJob(got))
	if string(raw) == "" {
		t.Fatal("公开状态应可序列化")
	}
}

// TestSourceScopeRevision 验证范围字段变化会失效，而名称、授权轮换和集合排序不误伤任务及计划；纯函数无资源。
func TestSourceScopeRevision(t *testing.T) {
	src := fixtureSource()
	src.SupplierNames = []string{"supplier-a", "supplier-b"}
	src.UpstreamKeyIDs = []string{"1", "2"}
	baseline := SourceScopeRevision(src)
	metadata := src
	metadata.Name = "new display"
	metadata.UpdatedAt = "later"
	metadata.Credential = "rotated"
	metadata.RefreshToken = "rotated-refresh"
	metadata.AuthorizationStatus = "refreshing"
	metadata.HasCredential = true
	metadata.SupplierNames = []string{"supplier-b", "supplier-a", "supplier-a"}
	metadata.UpstreamKeyIDs = []string{"2", "1"}
	if SourceScopeRevision(metadata) != baseline {
		t.Fatal("元数据/授权/排序不得改变范围")
	}
	changes := []func(*Source){func(s *Source) { s.Platform = "sub2api" }, func(s *Source) { s.BaseURL = "https://changed.invalid" }, func(s *Source) { s.AccountID = "other" }, func(s *Source) { s.UpstreamKeyIDs = []string{"9"} }, func(s *Source) { s.SupplierIDs = []string{"other"} }, func(s *Source) { s.SupplierNames = []string{"other"} }, func(s *Source) { s.Timezone = "Asia/Tokyo" }, func(s *Source) { s.UsageContract = "newapi_04dfcbb7" }}
	for i, change := range changes {
		v := src
		change(&v)
		if SourceScopeRevision(v) == baseline {
			t.Fatalf("范围字段%d未参与围栏", i)
		}
	}
}

// sourceReadHook 在来源快照刚读到时模拟管理员提交更新；仅测试并发边界，事务内部仍使用原存储。
type sourceReadHook struct {
	Store
	armed  bool
	change func()
}

// GetKV 返回调用前快照并触发一次配置变化，用于证明后续计算不会二次读取新账号。
func (s *sourceReadHook) GetKV(kind, key string) (map[string]any, error) {
	row, e := s.Store.GetKV(kind, key)
	if e == nil && kind == sourceKind && s.armed {
		s.armed = false
		s.change()
	}
	return row, e
}

// TestCollectionFrozenSourceRace 验证检查后换账号不会使旧任务读取新账号或发布错范围Run；本地HTTP及内存自动清理。
func TestCollectionFrozenSourceRace(t *testing.T) {
	c, src, _ := jobFixture(t, emptyBilling)
	job, e := c.Enqueue(t.Context(), src.ID, RunInput{From: "2026-12-01", To: "2026-12-01"})
	if e != nil {
		t.Fatal(e)
	}
	observed := ""
	c.Service.ReadLocal = func(_ context.Context, s Source, _, _ time.Time) ([]LocalRecord, error) {
		observed = s.AccountID
		return nil, nil
	}
	hook := &sourceReadHook{Store: c.Service.Store, armed: true}
	hook.change = func() {
		updated := src
		updated.AccountID = "changed-account"
		updated.Credential = "new-account-credential"
		if _, e := c.Service.Save(t.Context(), src.ID, updated); e != nil {
			t.Fatal(e)
		}
	}
	c.Service.Store = hook
	if e = c.Process(t.Context(), job.ID); e != nil {
		t.Fatal(e)
	}
	done, _ := c.Job(job.ID)
	runs, _ := c.Service.Runs(src.ID)
	if observed != src.AccountID || done.State != "failed" || done.LastError != "reconciliation_source_changed" || len(runs) != 0 {
		t.Fatalf("旧任务越过冻结来源/发布围栏: observed=%s job=%+v runs=%d", observed, done, len(runs))
	}
}

// TestCollectionPublicationFence 验证结果准备完成后取消、换范围、删除、租约过期都不能发布孤立Run；夹具逐项清理。
func TestCollectionPublicationFence(t *testing.T) {
	for _, scenario := range []string{"cancel", "scope", "delete", "expired"} {
		t.Run(scenario, func(t *testing.T) {
			c, src, clock := jobFixture(t, emptyBilling)
			queued, e := c.Enqueue(t.Context(), src.ID, RunInput{From: "2026-12-01", To: "2026-12-01"})
			if e != nil {
				t.Fatal(e)
			}
			owned, ok, e := c.claim(t.Context(), queued.ID)
			if e != nil || !ok {
				t.Fatal("不能领取", e)
			}
			prepared, e := c.Service.PrepareRun(t.Context(), src.ID, RunInput{From: owned.From, To: owned.To}, owned.SourceRevision)
			if e != nil {
				t.Fatal(e)
			}
			if rows, _ := c.Service.Runs(src.ID); len(rows) != 0 {
				t.Fatal("准备阶段不得发布Run")
			}
			switch scenario {
			case "cancel":
				_, e = c.Cancel(t.Context(), owned.ID)
			case "scope":
				src.UpstreamKeyIDs = []string{"other"}
				_, e = c.Service.Save(t.Context(), src.ID, src)
			case "delete":
				e = c.Service.Delete(src.ID)
			case "expired":
				*clock = clock.Add(6 * time.Minute)
			}
			if e != nil {
				t.Fatal(e)
			}
			if e = c.finish(t.Context(), owned, prepared, nil); e != nil {
				t.Fatal(e)
			}
			if rows, _ := c.Service.Runs(src.ID); len(rows) != 0 {
				t.Fatal("已取消/失效的任务仍新增Run")
			}
			got, _ := c.Job(owned.ID)
			if got.State == "succeeded" || got.RunID != "" {
				t.Fatal("无效任务伪报成功", got)
			}
		})
	}
}

// TestCollectionMetadataScheduleContinuity 验证重命名及手工换token保留每日计划，真范围变化仍明确失败；模拟日历不用等待。
func TestCollectionMetadataScheduleContinuity(t *testing.T) {
	c, src, clock := jobFixture(t, emptyBilling)
	plan, e := c.SaveSchedule(t.Context(), src.ID, CollectionSchedule{Enabled: true, Hour: 1, LookbackDays: 3})
	if e != nil {
		t.Fatal(e)
	}
	src.Name = "renamed"
	src.Credential = "rotated-pat"
	if _, e = c.Service.Save(t.Context(), src.ID, src); e != nil {
		t.Fatal(e)
	}
	due, _ := time.Parse(time.RFC3339Nano, plan.NextRun)
	*clock = due
	if e = c.Tick(t.Context()); e != nil {
		t.Fatal(e)
	}
	current, _ := c.Schedule(src.ID)
	jobs, _ := c.Jobs(src.ID)
	if !current.Enabled || current.LastError != "" || current.NextRun == plan.NextRun || len(jobs) != 1 || jobs[0].State != "succeeded" {
		t.Fatalf("元数据更新打断计划: %+v jobs=%+v", current, jobs)
	}
	src.UpstreamKeyIDs = []string{"different-key"}
	if _, e = c.Service.Save(t.Context(), src.ID, src); e != nil {
		t.Fatal(e)
	}
	due, _ = time.Parse(time.RFC3339Nano, current.NextRun)
	*clock = due
	if e = c.Tick(t.Context()); e != nil {
		t.Fatal(e)
	}
	current, _ = c.Schedule(src.ID)
	if current.LastError != "reconciliation_source_changed" {
		t.Fatal("真实范围变化必须明确要求重新确认计划", current)
	}
}

// TestCollectionScheduleVersion 验证旧编辑版本不能覆盖他人计划，省略version兼容旧接口；全部使用内存夹具。
func TestCollectionScheduleVersion(t *testing.T) {
	c, src, _ := jobFixture(t, emptyBilling)
	one, e := c.SaveSchedule(t.Context(), src.ID, CollectionSchedule{Hour: 1, LookbackDays: 3})
	if e != nil {
		t.Fatal(e)
	}
	two, e := c.SaveSchedule(t.Context(), src.ID, CollectionSchedule{Version: one.Version, Hour: 2, LookbackDays: 3})
	if e != nil {
		t.Fatal(e)
	}
	if _, e = c.SaveSchedule(t.Context(), src.ID, CollectionSchedule{Version: one.Version, Hour: 3, LookbackDays: 3}); e == nil {
		t.Fatal("过期计划版本覆盖新编辑")
	}
	stored, _ := c.Schedule(src.ID)
	if stored.Version != two.Version || stored.Hour != 2 {
		t.Fatal("版本冲突改变持久化")
	}
	if _, e = c.SaveSchedule(t.Context(), src.ID, CollectionSchedule{Hour: 4, LookbackDays: 3}); e != nil {
		t.Fatal("旧API省略版本应兼容", e)
	}
}

// ReadRunSummaries 对并发内存夹具的摘要分页加数据锁；数据库查询由真实回归覆盖。
func (m *jobMemory) ReadRunSummaries(ctx context.Context, q store.RunSummaryQuery) ([]map[string]any, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.data.ReadRunSummaries(ctx, q)
}

// TestScheduleEditPreservesRunning 验证修改启用计划不会使已发送窗口失效，显式停用仍取消；内存夹具无持久数据。
func TestScheduleEditPreservesRunning(t *testing.T) {
	c, src, clock := jobFixture(t, emptyBilling)
	plan, err := c.SaveSchedule(t.Context(), src.ID, CollectionSchedule{Enabled: true, Hour: 1, LookbackDays: 3})
	if err != nil {
		t.Fatal(err)
	}
	*clock, _ = time.Parse(time.RFC3339Nano, plan.NextRun)
	if err = c.queueSchedule(t.Context(), plan); err != nil {
		t.Fatal(err)
	}
	jobs, _ := c.Jobs(src.ID)
	owned, claimed, err := c.claim(t.Context(), jobs[0].ID)
	if err != nil || !claimed {
		t.Fatal("未领取定时窗口", err)
	}
	prepared, err := c.Service.PrepareRun(t.Context(), src.ID, RunInput{From: owned.From, To: owned.To}, owned.SourceRevision)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = c.SaveSchedule(t.Context(), src.ID, CollectionSchedule{Enabled: true, Hour: 4, LookbackDays: 7}); err != nil {
		t.Fatal(err)
	}
	if err = c.finish(t.Context(), owned, prepared, nil); err != nil {
		t.Fatal(err)
	}
	finished, _ := c.Job(owned.ID)
	if finished.State != "succeeded" || finished.RunID == "" {
		t.Fatal("编辑计划丢弃了已完成采集", finished)
	}
}

// TestScheduleFailureBackoff 验证忙碌退避持久化且不改变账期，重启不重复审计，范围变更停用待确认；夹具自动释放。
func TestScheduleFailureBackoff(t *testing.T) {
	c, src, clock := jobFixture(t, emptyBilling)
	plan, _ := c.SaveSchedule(t.Context(), src.ID, CollectionSchedule{Enabled: true, Hour: 1, LookbackDays: 3})
	*clock, _ = time.Parse(time.RFC3339Nano, plan.NextRun)
	if _, err := c.Enqueue(t.Context(), src.ID, RunInput{From: "2026-11-30", To: "2026-11-30"}); err != nil {
		t.Fatal(err)
	}
	if err := c.Tick(t.Context()); err != nil {
		t.Fatal(err)
	}
	delayed, _ := c.Schedule(src.ID)
	if delayed.NotBefore == "" || delayed.NextRun != plan.NextRun || delayed.Failures != 1 || !delayed.Enabled {
		t.Fatal("忙碌应保留原窗口并退避", delayed)
	}
	audit, _ := c.Service.Store.ListKV("audit")
	restarted := &Collector{Service: c.Service, Now: c.Now}
	if err := restarted.Tick(t.Context()); err != nil {
		t.Fatal(err)
	}
	same, _ := restarted.Schedule(src.ID)
	nextAudit, _ := c.Service.Store.ListKV("audit")
	if same != delayed || len(audit) != len(nextAudit) {
		t.Fatal("重启或扫描绕过退避", same)
	}
	*clock, _ = time.Parse(time.RFC3339Nano, delayed.NotBefore)
	if err := restarted.Tick(t.Context()); err != nil {
		t.Fatal(err)
	}
	advanced, _ := c.Schedule(src.ID)
	if advanced.NextRun == plan.NextRun || advanced.NotBefore != "" || advanced.Failures != 0 {
		t.Fatal("恢复后未清除退避", advanced)
	}
	src.UpstreamKeyIDs = []string{"new-key"}
	if _, err := c.Service.Save(t.Context(), src.ID, src); err != nil {
		t.Fatal(err)
	}
	*clock, _ = time.Parse(time.RFC3339Nano, advanced.NextRun)
	if err := c.Tick(t.Context()); err != nil {
		t.Fatal(err)
	}
	stopped, _ := c.Schedule(src.ID)
	if stopped.Enabled || stopped.LastError != "reconciliation_source_changed" {
		t.Fatal("范围变化必须停用等待确认", stopped)
	}
	audit, _ = c.Service.Store.ListKV("audit")
	*clock = clock.Add(2 * time.Second)
	if err := c.Tick(t.Context()); err != nil {
		t.Fatal(err)
	}
	same, _ = c.Schedule(src.ID)
	nextAudit, _ = c.Service.Store.ListKV("audit")
	if same != stopped || len(audit) != len(nextAudit) {
		t.Fatal("确定错误仍反复写审计")
	}
}

// TestScheduleCorruptionIsolation 验证损坏计划/任务只登记一次摘要审计且不阻塞健康来源，原行保持供排查；内存清理。
func TestScheduleCorruptionIsolation(t *testing.T) {
	c, src, clock := jobFixture(t, emptyBilling)
	plan, _ := c.SaveSchedule(t.Context(), src.ID, CollectionSchedule{Enabled: true, Hour: 1, LookbackDays: 3})
	*clock, _ = time.Parse(time.RFC3339Nano, plan.NextRun)
	_ = c.Service.Store.PutKV(scheduleKind, "broken-plan", `{"id":"broken-plan","source_id":"broken","hour":{}}`)
	_ = c.Service.Store.PutKV(jobKind, "broken-job", `{"id":"broken-job","source_id":"broken","attempts":{}}`)
	for i := 0; i < 2; i++ {
		if err := c.Tick(t.Context()); err == nil {
			t.Fatal("损坏必须报告给宿主")
		}
	}
	jobs, err := c.Jobs(src.ID)
	if err != nil || len(jobs) != 1 || jobs[0].State != "succeeded" {
		t.Fatal("损坏行阻断健康来源", jobs, err)
	}
	markers, _ := c.Service.Store.ListKV("reconciliation_corruption")
	if len(markers) != 2 {
		t.Fatal("重复扫描应仅两条隔离诊断", len(markers))
	}
	if _, err := c.Service.Store.GetKV(scheduleKind, "broken-plan"); err != nil {
		t.Fatal("不能删除原始损坏证据")
	}
}

// TestScheduleFailureStaleAndCap 验证迟到错误不覆盖新计划，临时错误退避封顶并对非法日期停用；无外部网络。
func TestScheduleFailureStaleAndCap(t *testing.T) {
	c, src, clock := jobFixture(t, emptyBilling)
	original, _ := c.SaveSchedule(t.Context(), src.ID, CollectionSchedule{Enabled: true, Hour: 1, LookbackDays: 3})
	newer, _ := c.SaveSchedule(t.Context(), src.ID, CollectionSchedule{Enabled: true, Hour: 2, LookbackDays: 3})
	if err := c.recordScheduleFailure(t.Context(), original, failure("source_changed", 409)); err != nil {
		t.Fatal(err)
	}
	got, _ := c.Schedule(src.ID)
	if got != newer {
		t.Fatal("迟到错误覆盖新版本")
	}
	for i := 0; i < 8; i++ {
		if err := c.recordScheduleFailure(t.Context(), got, failure("storage", 500)); err != nil {
			t.Fatal(err)
		}
		got, _ = c.Schedule(src.ID)
		due, _ := time.Parse(time.RFC3339Nano, got.NotBefore)
		if due.Sub(*clock) > time.Hour {
			t.Fatal("退避超过一小时")
		}
		*clock = due
	}
	got.NotBefore = "bad"
	_ = c.put(scheduleKind, src.ID, got)
	if err := c.Tick(t.Context()); err != nil {
		t.Fatal(err)
	}
	got, _ = c.Schedule(src.ID)
	if got.Enabled || got.LastError != "reconciliation_schedule_corrupt" {
		t.Fatal("损坏调度日期应停用", got)
	}
}

// TestCollectorErrorSignals 验证已隔离坏行与真实I/O错误不混淆，混合错误优先保留存储故障；无需外部资源。
func TestCollectorErrorSignals(t *testing.T) {
	for _, tc := range []struct {
		err  error
		code string
	}{{errCorruptRecord, "reconciliation_corrupt_record"}, {errors.Join(errCorruptRecord, errCorruptRecord), "reconciliation_corrupt_record"}, {errors.Join(errCorruptRecord, failure("storage", 500)), "reconciliation_storage"}, {sql.ErrConnDone, "reconciliation_storage"}} {
		if got := collectorErrorCode(tc.err); got != tc.code {
			t.Fatal("故障分类错误", got, tc.code)
		}
	}
}

// vanishedJobStore 模拟其他实例已经删除过期任务的良性竞态，只改变本单元夹具删除返回值。
type vanishedJobStore struct{ *jobMemory }

// DeleteKV 删除成功后返回sql.ErrNoRows，模拟扫描后另一实例先删除；测试不访问数据库。
func (s vanishedJobStore) DeleteKV(kind, key string) error {
	err := s.jobMemory.DeleteKV(kind, key)
	if kind == jobKind {
		return sql.ErrNoRows
	}
	return err
}

// TestCollectorConcurrentExpiry 验证过期任务已经被另一实例移除时不告警；内存夹具结束释放。
func TestCollectorConcurrentExpiry(t *testing.T) {
	c, src, clock := jobFixture(t, emptyBilling)
	c.Service.Store = vanishedJobStore{c.Service.Store.(*jobMemory)}
	job := CollectionJob{ID: "expired", SourceID: src.ID, State: "succeeded", UpdatedAt: stamp(clock.AddDate(0, 0, -91))}
	body, _ := encode(job)
	_ = c.Service.Store.PutKV(jobKind, job.ID, body)
	if err := c.Tick(t.Context()); err != nil {
		t.Fatal("良性清理竞态误报存储故障", err)
	}
}

// TestCorruptJobCanBeDisabledAndDeleted 验证同来源坏任务保留证据但不阻止显式停用/删除；失败计数不截断为退避阶数。
func TestCorruptJobCanBeDisabledAndDeleted(t *testing.T) {
	c, src, _ := jobFixture(t, emptyBilling)
	_ = c.Service.Store.PutKV(jobKind, "broken", `{"id":"broken","source_id":"`+src.ID+`","attempts":{}}`)
	if _, err := c.SaveSchedule(t.Context(), src.ID, CollectionSchedule{Hour: 2, LookbackDays: 3}); err != nil {
		t.Fatal("坏任务阻止停用", err)
	}
	plan, _ := c.SaveSchedule(t.Context(), src.ID, CollectionSchedule{Enabled: true, Hour: 2, LookbackDays: 3})
	for i := 0; i < 10; i++ {
		if err := c.recordScheduleFailure(t.Context(), plan, failure("storage", 500)); err != nil {
			t.Fatal(err)
		}
		plan, _ = c.Schedule(src.ID)
	}
	if plan.Failures != 10 {
		t.Fatal("真实失败计数被退避阶数截断", plan.Failures)
	}
	if err := c.Service.Delete(src.ID); err != nil {
		t.Fatal("坏任务阻止删除来源", err)
	}
	if _, err := c.Service.Store.GetKV(jobKind, "broken"); err != nil {
		t.Fatal("删除来源不应删坏任务证据", err)
	}
}
