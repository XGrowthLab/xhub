package reconciliation

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"sort"
	"sync"
	"time"
)

const jobKind = "reconciliation_job"
const scheduleKind = "reconciliation_schedule"

// errCorruptRecord 表示已隔离的持久化数据损坏，不等同于数据库读写不可用。
var errCorruptRecord = errors.New("reconciliation_corrupt_record")

// CollectionJob 是可恢复的来源级采集任务；原始账单只保存在不可变 Run，不复制凭据。
type CollectionJob struct {
	ID             string `json:"id"`
	SourceID       string `json:"source_id"`
	SourceRevision string `json:"source_revision"`
	From           string `json:"from"`
	To             string `json:"to"`
	State          string `json:"state"`
	Trigger        string `json:"trigger"`
	Attempts       int    `json:"attempts"`
	CreatedAt      string `json:"created_at"`
	UpdatedAt      string `json:"updated_at"`
	NotBefore      string `json:"not_before,omitempty"`
	LeaseUntil     string `json:"lease_until,omitempty"`
	LeaseToken     string `json:"lease_token,omitempty"`
	RunID          string `json:"run_id,omitempty"`
	LastError      string `json:"last_error,omitempty"`
}

// CollectionSchedule 按来源时区每天采集前一日至 LookbackDays 天；默认关闭，窗口重叠依赖事件幂等。
type CollectionSchedule struct {
	SourceID       string `json:"source_id"`
	SourceRevision string `json:"source_revision"`
	Enabled        bool   `json:"enabled"`
	Hour           int    `json:"hour"`
	LookbackDays   int    `json:"lookback_days"`
	Version        string `json:"version"`
	NextRun        string `json:"next_run,omitempty"`
	UpdatedAt      string `json:"updated_at"`
	LastAttempt    string `json:"last_attempt,omitempty"`
	NotBefore      string `json:"not_before,omitempty"`
	Failures       int    `json:"failures,omitempty"`
	LastError      string `json:"last_error,omitempty"`
}

// Collector 处理持久化任务及计划；Now/Timeout 供隔离测试注入，不进入外部 API。
type Collector struct {
	Service *Service
	Now     func() time.Time
	Timeout time.Duration
}

// withLock 将短来源操作绑定到同一数据库事务；回调不能发网络请求，也不会额外借用连接。
// 克隆宿主以隔离并发协程的 Store，避免为事务切换共享 Service 指针。
func (c *Collector) withLock(ctx context.Context, source string, fn func(*Collector) error) error {
	return c.Service.Store.WithKVLock(ctx, "reconciliation-jobs:"+source, func(tx Store) error {
		service := *c.Service
		service.Store = tx
		scoped := *c
		scoped.Service = &service
		return fn(&scoped)
	})
}

// withSourceLock 以统一auth→jobs顺序冻结来源和任务；Save/Delete也先持auth，避免交叉锁死锁。
// 所有回调KV操作使用同一事务连接，网络及ReadLocal必须在该短事务之外执行。
func (c *Collector) withSourceLock(ctx context.Context, source string, fn func(*Collector) error) error {
	return c.Service.Store.WithKVLock(ctx, authLock(source), func(tx Store) error {
		service := *c.Service
		service.Store = tx
		scoped := *c
		scoped.Service = &service
		return scoped.withLock(ctx, source, fn)
	})
}

// SourceScopeRevision 对实际账单范围生成稳定哈希；普通名称、更新时间和授权轮换不改变范围。
// 参数为公开来源快照，数组排序去重以避免配置顺序误触发失效；用于计划、任务和发布围栏。
func SourceScopeRevision(src Source) string {
	scope := struct {
		Platform, BaseURL, AccountID, Timezone, UsageContract string
		Keys, Suppliers, Names                                []string
	}{src.Platform, src.BaseURL, src.AccountID, src.Timezone, src.UsageContract, unique(src.UpstreamKeyIDs), unique(src.SupplierIDs), unique(src.SupplierNames)}
	if scope.UsageContract == "" {
		scope.UsageContract = "unknown"
	}
	raw, _ := json.Marshal(scope)
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// now 返回 UTC 时刻；测试可固定时钟验证午夜、DST 和崩溃租约。
func (c *Collector) now() time.Time {
	if c.Now != nil {
		return c.Now().UTC()
	}
	return time.Now().UTC()
}

// stamp 统一持久化时刻格式，保留并发操作的纳秒排序依据。
func stamp(t time.Time) string { return t.UTC().Format(time.RFC3339Nano) }

// pending 判断任务是否仍可执行；终态只允许显式重新提交，不隐式抹除失败。
func pending(state string) bool {
	return state == "queued" || state == "running" || state == "retry_wait"
}

// put 保存单个任务/计划快照；调用者负责短来源锁，外部 I/O 永远在锁外进行。
func (c *Collector) put(kind, key string, value any) error {
	body, err := encode(value)
	if err != nil {
		return err
	}
	if c.Service.Store.PutKV(kind, key, body) != nil {
		return failure("storage", 500)
	}
	// 所有调用均位于绑定短事务内；只选择公开状态字段，内部租约令牌永不进入审计。
	switch row := value.(type) {
	case CollectionJob:
		return c.Service.audit(context.Background(), "job."+row.State, "reconciliation_job", key, map[string]any{"source_id": row.SourceID, "source_revision": row.SourceRevision, "run_id": row.RunID, "state": row.State, "trigger": row.Trigger, "attempts": row.Attempts, "last_error": row.LastError})
	case CollectionSchedule:
		return c.Service.audit(context.Background(), "schedule.update", "reconciliation_schedule", key, map[string]any{"source_id": row.SourceID, "enabled": row.Enabled, "hour": row.Hour, "lookback_days": row.LookbackDays, "version": row.Version, "last_error": row.LastError})
	}
	return failure("storage", 500)
}

// Job 读取单笔任务，供管理状态与内部租约复核；缺失不能视为完成。
func (c *Collector) Job(key string) (CollectionJob, error) {
	var job CollectionJob
	row, err := c.Service.Store.GetKV(jobKind, key)
	if errors.Is(err, sql.ErrNoRows) {
		return job, failure("not_found", 404)
	}
	if err != nil {
		return job, failure("storage", 500)
	}
	err = decode(row, &job)
	return job, err
}

// PublicJob 隐藏内部 fencing token，避免将任务控制字段作为可操作凭证暴露。
func PublicJob(job CollectionJob) CollectionJob { job.LeaseToken = ""; return job }

// Jobs 返回来源任务历史，最新优先；仅终态元数据保留九十天，原始批次证据不在此删除。
func (c *Collector) Jobs(source string) ([]CollectionJob, error) {
	rows, err := c.Service.Store.ListKV(jobKind)
	if err != nil {
		return nil, failure("storage", 500)
	}
	out := []CollectionJob{}
	for _, row := range rows {
		// 归属不同或无法读取的行不阻塞其他来源入队；后台扫描会隔离坏行，全局读取仍明确报错。
		if source != "" && textValue(row["source_id"]) != source {
			continue
		}
		var job CollectionJob
		if err = decode(row, &job); err != nil {
			return nil, err
		}
		if source == "" || job.SourceID == source {
			out = append(out, job)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt > out[j].CreatedAt })
	return out, nil
}

// Enqueue 验证来源/账期后登记任务；同来源同时只排一笔，重复点击同窗口返回在途任务。
// input 不允许带导入记录；文件导入继续使用确定性的直接核对接口，无外部等待。
func (c *Collector) Enqueue(ctx context.Context, source string, input RunInput) (CollectionJob, error) {
	key, err := id()
	if err != nil {
		return CollectionJob{}, err
	}
	return c.enqueue(ctx, source, input, key, "manual")
}

// enqueue 在短来源锁中执行范围校验和唯一任务登记，网络采集由后台独立完成。
func (c *Collector) enqueue(ctx context.Context, source string, input RunInput, key, trigger string) (CollectionJob, error) {
	var result CollectionJob
	err := c.withSourceLock(ctx, source, func(c *Collector) error {
		src, _, err := c.Service.Source(source)
		if err != nil {
			return err
		}
		result, err = c.enqueueLocked(src, input, key, trigger)
		return err
	})
	return result, err
}

// enqueueLocked 在已持auth→jobs事务内登记任务；调度调用复用同一来源快照，不能再次改变范围。
// 返回已有幂等任务或新任务，输入含文件记录/计价单位、缺授权和并发窗口均明确失败。
func (c *Collector) enqueueLocked(src Source, input RunInput, key, trigger string) (CollectionJob, error) {
	if !src.HasCredential {
		return CollectionJob{}, failure("credential_required", 400)
	}
	if input.Records != nil || input.QuotaPerUnit != "" {
		return CollectionJob{}, failure("invalid", 400)
	}
	from, to, err := parseRange(src.Timezone, input.From, input.To)
	if err != nil {
		return CollectionJob{}, err
	}
	if from.After(c.now()) {
		return CollectionJob{}, failure("period_not_started", 400)
	}
	jobs, err := c.Jobs(src.ID)
	if err != nil {
		return CollectionJob{}, err
	}
	revision := SourceScopeRevision(src)
	for _, job := range jobs {
		if job.ID == key {
			return job, nil
		}
		if pending(job.State) {
			if trigger == "manual" && job.From == stamp(from) && job.To == stamp(to) && job.SourceRevision == revision {
				return job, nil
			}
			return CollectionJob{}, failure("collection_busy", 409)
		}
	}
	now := stamp(c.now())
	result := CollectionJob{ID: key, SourceID: src.ID, SourceRevision: revision, From: stamp(from), To: stamp(to), State: "queued", Trigger: trigger, CreatedAt: now, UpdatedAt: now}
	return result, c.put(jobKind, key, result)
}

// Cancel 将在途任务标记取消；工作进程轮询租约后停止 I/O，已经提交的证据不会被删除。
func (c *Collector) Cancel(ctx context.Context, key string) (CollectionJob, error) {
	job, err := c.Job(key)
	if err != nil {
		return job, err
	}
	err = c.withLock(ctx, job.SourceID, func(c *Collector) error {
		var err error
		job, err = c.Job(key)
		if err != nil {
			return err
		}
		if !pending(job.State) {
			return failure("job_finished", 409)
		}
		job.State, job.LeaseToken, job.LeaseUntil, job.UpdatedAt = "canceled", "", "", stamp(c.now())
		return c.put(jobKind, key, job)
	})
	return job, err
}

// StopSource 在删除来源的同一事务内取消任务并删除计划；已提交 Run 及其证据永久保留到独立保留策略处理。
// 参数 ctx/key 来自已授权的来源删除，禁止网络调用；失败回滚来源删除以免留下活跃任务。
func (c *Collector) StopSource(ctx context.Context, key string) error {
	return c.withLock(ctx, key, func(c *Collector) error {
		if err := c.cancelSourceJobs(ctx, key, false); err != nil {
			return err
		}
		if err := c.Service.Store.DeleteKV(scheduleKind, key); err != nil && !errors.Is(err, sql.ErrNoRows) {
			return failure("storage", 500)
		}
		return nil
	})
}

// cancelSourceJobs 在已持有来源事务内取消有效任务；同源坏行保留并登记诊断，不阻止停用或删除。
// onlyScheduled 区分停计划与删源，真实存储/审计失败仍回滚整个操作，不能伪报取消成功。
func (c *Collector) cancelSourceJobs(ctx context.Context, source string, onlyScheduled bool) error {
	rows, err := c.Service.Store.ListKV(jobKind)
	if err != nil {
		return failure("storage", 500)
	}
	for _, row := range rows {
		if textValue(row["source_id"]) != source {
			continue
		}
		var job CollectionJob
		if decode(row, &job) != nil || job.ID == "" {
			if err := c.recordCorruption(ctx, jobKind, row); err != nil {
				return err
			}
			continue
		}
		if pending(job.State) && (!onlyScheduled || job.Trigger == "schedule") {
			job.State, job.LeaseToken, job.LeaseUntil, job.UpdatedAt = "canceled", "", "", stamp(c.now())
			if err := c.put(jobKind, job.ID, job); err != nil {
				return err
			}
		}
	}
	return nil
}

// claim 在来源级短锁下获取五分钟租约；采集至多两分钟，过期记录可以在重启后恢复。
func (c *Collector) claim(ctx context.Context, key string) (CollectionJob, bool, error) {
	job, err := c.Job(key)
	if err != nil {
		return job, false, err
	}
	claimed := false
	err = c.withLock(ctx, job.SourceID, func(c *Collector) error {
		var err error
		job, err = c.Job(key)
		if err != nil {
			return err
		}
		if !pending(job.State) {
			return nil
		}
		now := c.now()
		for _, value := range []string{job.NotBefore, job.LeaseUntil} {
			if due, err := time.Parse(time.RFC3339Nano, value); err == nil && now.Before(due) {
				return nil
			}
		}
		if job.Attempts >= 3 {
			job.State, job.LastError, job.UpdatedAt = "failed", "reconciliation_retry_exhausted", stamp(now)
			return c.put(jobKind, key, job)
		}
		token, err := id()
		if err != nil {
			return err
		}
		job.State, job.LeaseToken, job.LeaseUntil = "running", token, stamp(now.Add(5*time.Minute))
		job.Attempts++
		job.NotBefore, job.UpdatedAt = "", stamp(now)
		if err = c.put(jobKind, key, job); err == nil {
			claimed = true
		}
		return err
	})
	return job, claimed, err
}

// Process 执行已登记任务；采集与推理链路隔离，取消/重启/迟到响应不能覆盖新租约。
func (c *Collector) Process(ctx context.Context, key string) error {
	job, claimed, err := c.claim(ctx, key)
	if err != nil || !claimed {
		return err
	}
	timeout := c.Timeout
	if timeout <= 0 || timeout > 2*time.Minute {
		timeout = 2 * time.Minute
	}
	work, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var watcher sync.WaitGroup
	watcher.Add(1)
	go func() { defer watcher.Done(); c.watch(work, cancel, job) }()
	// PrepareRun只读取一次来源并校验排队范围，返回纯计算结果；此处不发布Run。
	run, err := c.Service.PrepareRun(work, job.SourceID, RunInput{From: job.From, To: job.To}, job.SourceRevision)
	cancel()
	watcher.Wait()
	// 即使进程正在退出也保存可恢复状态；写入使用独立短上下文，避免取消丢失失败证据。
	finish, stop := context.WithTimeout(context.Background(), 5*time.Second)
	defer stop()
	return c.finish(finish, job, run, err)
}

// watch 监听跨进程取消或租约替换；源 API 卡住时最多一秒观察到取消，数据库异常也停止外部 I/O。
func (c *Collector) watch(ctx context.Context, cancel context.CancelFunc, job CollectionJob) {
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			current, err := c.Job(job.ID)
			if err != nil || current.State != "running" || current.LeaseToken != job.LeaseToken {
				cancel()
				return
			}
		}
	}
}

// finish 只允许当前租约提交终态；临时错误按一分钟/五分钟退避，授权和范围错误要求人工处理。
func (c *Collector) finish(ctx context.Context, owned CollectionJob, prepared Run, workErr error) error {
	return c.withSourceLock(ctx, owned.SourceID, func(c *Collector) error {
		job, err := c.Job(owned.ID)
		if err != nil {
			return err
		}
		if job.State != "running" || job.LeaseToken != owned.LeaseToken {
			return nil
		}
		until, leaseErr := time.Parse(time.RFC3339Nano, job.LeaseUntil)
		if leaseErr != nil || !c.now().Before(until) {
			return nil
		}
		// 来源范围和租约都在同一事务内核验；取消先提交时上方直接退出，不会发布孤立Run。
		current, _, sourceErr := c.Service.Source(owned.SourceID)
		if sourceErr != nil {
			workErr = sourceErr
		} else if SourceScopeRevision(current) != owned.SourceRevision {
			workErr = failure("source_changed", 409)
		}
		runID := ""
		if workErr == nil {
			if prepared.ID == "" || prepared.SourceID != owned.SourceID || SourceScopeRevision(prepared.Source) != owned.SourceRevision {
				return failure("source_changed", 409)
			}
			saved, err := c.Service.PersistRun(ctx, prepared)
			if err != nil {
				return err
			}
			runID = saved.ID
		}
		job.LeaseToken, job.LeaseUntil, job.UpdatedAt = "", "", stamp(c.now())
		job.State, job.RunID, job.LastError = "succeeded", runID, ""
		if workErr != nil {
			_, code := StringError(workErr)
			job.LastError, job.State = code, "failed"
			switch code {
			case "reconciliation_credential_required", "reconciliation_reauthorization_required":
				job.State = "needs_auth"
			case "reconciliation_upstream", "reconciliation_storage", "reconciliation_refresh_busy", "reconciliation_rate_limited", "reconciliation_collection_incomplete":
				if job.Attempts < 3 {
					job.State = "retry_wait"
					delay := time.Minute
					if job.Attempts > 1 {
						delay = 5 * time.Minute
					}
					job.NotBefore = stamp(c.now().Add(delay))
				}
			}
		}
		return c.put(jobKind, job.ID, job)
	})
}

// Schedule 返回保存的计划或默认关闭的每日计划；读取不启动任务。
func (c *Collector) Schedule(source string) (CollectionSchedule, error) {
	plan := CollectionSchedule{SourceID: source, Hour: 2, LookbackDays: 3}
	row, err := c.Service.Store.GetKV(scheduleKind, source)
	if errors.Is(err, sql.ErrNoRows) {
		return plan, nil
	}
	if err != nil {
		return plan, failure("storage", 500)
	}
	err = decode(row, &plan)
	return plan, err
}

// nextDaily 以来源日历计算下一次整点，DST 转换交给时区库，不用固定二十四小时替代自然日。
func nextDaily(now time.Time, hour int, loc *time.Location) time.Time {
	local := now.In(loc)
	next := time.Date(local.Year(), local.Month(), local.Day(), hour, 0, 0, 0, loc)
	// 夏令时跳过的小时可能被标准库归一到前一小时，取该日第一个有效的后续时刻。
	if next.Hour() < hour {
		next = next.Add(time.Duration(hour-next.Hour()) * time.Hour)
	}
	if !next.After(now) {
		day := local.AddDate(0, 0, 1)
		next = time.Date(day.Year(), day.Month(), day.Day(), hour, 0, 0, 0, loc)
		if next.Hour() < hour {
			next = next.Add(time.Duration(hour-next.Hour()) * time.Hour)
		}
	}
	return next
}

// SaveSchedule 保存明确启停的计划；保持启用的编辑不影响已登记窗口。
// 显式停用取消尚未完成的定时任务并使在途响应失效；手动任务与已发布批次不受影响。
func (c *Collector) SaveSchedule(ctx context.Context, source string, input CollectionSchedule) (CollectionSchedule, error) {
	var result CollectionSchedule
	err := c.withSourceLock(ctx, source, func(c *Collector) error {
		src, _, err := c.Service.Source(source)
		if err != nil {
			return err
		}
		previous, err := c.Schedule(source)
		if err != nil {
			return err
		}
		if input.Version != "" && input.Version != previous.Version {
			return failure("schedule_changed", 409)
		}
		if input.Hour < 0 || input.Hour > 23 || input.LookbackDays < 1 || input.LookbackDays > 31 {
			return failure("invalid", 400)
		}
		if input.Enabled && !src.HasCredential {
			return failure("credential_required", 400)
		}
		version, err := id()
		if err != nil {
			return err
		}
		result = CollectionSchedule{SourceID: source, SourceRevision: SourceScopeRevision(src), Enabled: input.Enabled, Hour: input.Hour, LookbackDays: input.LookbackDays, Version: version, UpdatedAt: stamp(c.now())}
		if result.Enabled {
			loc, _ := time.LoadLocation(src.Timezone)
			result.NextRun = stamp(nextDaily(c.now(), result.Hour, loc))
		}
		if err = c.put(scheduleKind, source, result); err != nil {
			return err
		}
		if result.Enabled {
			return nil
		}
		return c.cancelSourceJobs(ctx, source, true)
	})
	return result, err
}

// queueSchedule 创建有确定身份的每日窗口；崩溃后重复登记仍指向原任务，计划变更以版本隔离。
func (c *Collector) queueSchedule(ctx context.Context, plan CollectionSchedule) error {
	return c.withSourceLock(ctx, plan.SourceID, func(c *Collector) error {
		current, err := c.Schedule(plan.SourceID)
		if err != nil {
			return err
		}
		// Tick可能持有旧快照；已停用、更新或推进的计划不能重新登记旧窗口。
		if !current.Enabled || current.Version != plan.Version || current.NextRun != plan.NextRun {
			return nil
		}
		if current.NotBefore != "" {
			retry, parseErr := time.Parse(time.RFC3339Nano, current.NotBefore)
			if parseErr != nil {
				return failure("schedule_corrupt", 500)
			}
			if c.now().Before(retry) {
				return nil
			}
		}
		due, err := time.Parse(time.RFC3339Nano, current.NextRun)
		if err != nil {
			return failure("schedule_corrupt", 500)
		}
		if c.now().Before(due) {
			return nil
		}
		src, _, err := c.Service.Source(plan.SourceID)
		if err != nil {
			return err
		}
		if SourceScopeRevision(src) != current.SourceRevision {
			return failure("source_changed", 409)
		}
		loc, _ := time.LoadLocation(src.Timezone)
		local := due.In(loc)
		end := time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, loc)
		input := RunInput{From: stamp(end.AddDate(0, 0, -current.LookbackDays)), To: stamp(end)}
		digest := sha256.Sum256([]byte(current.SourceID + "\x00" + current.Version + "\x00" + current.NextRun))
		key := hex.EncodeToString(digest[:])
		if _, err = c.enqueueLocked(src, input, key, "schedule"); err != nil {
			return err
		}
		current.NextRun = stamp(nextDaily(due, current.Hour, loc))
		current.LastAttempt, current.LastError = stamp(c.now()), ""
		current.NotBefore, current.Failures = "", 0
		return c.put(scheduleKind, plan.SourceID, current)
	})
}

// recordScheduleFailure 在原计划版本和窗口仍有效时保存失败；确定配置错误停用等待管理员确认。
// 短暂冲突使用持久化指数退避，NextRun 仍是原账期，不用重试时刻改变账单范围。
func (c *Collector) recordScheduleFailure(ctx context.Context, plan CollectionSchedule, cause error) error {
	return c.withLock(ctx, plan.SourceID, func(c *Collector) error {
		current, err := c.Schedule(plan.SourceID)
		if err != nil {
			return err
		}
		if !current.Enabled || current.Version != plan.Version || current.NextRun != plan.NextRun || current.NotBefore != plan.NotBefore {
			return nil
		}
		_, current.LastError = StringError(cause)
		current.LastAttempt = stamp(c.now())
		current.Failures = max(current.Failures, 0)
		if current.Failures < int(^uint(0)>>1) {
			current.Failures++
		}
		switch current.LastError {
		case "reconciliation_source_changed", "reconciliation_credential_required", "reconciliation_not_found", "reconciliation_invalid", "reconciliation_schedule_corrupt":
			current.Enabled, current.NotBefore = false, ""
		default:
			exponent := min(current.Failures-1, 6)
			current.NotBefore = stamp(c.now().Add(min(time.Minute*time.Duration(1<<exponent), time.Hour)))
		}
		return c.put(scheduleKind, plan.SourceID, current)
	})
}

// recordCorruption 为无法解码的持久化行登记一次隔离诊断；只保留类型、键和摘要，不复制损坏正文。
// 原行保留供修复，相同内容跨进程/重启只写一条审计；诊断与审计在同一事务内提交。
func (c *Collector) recordCorruption(ctx context.Context, kind string, row map[string]any) error {
	raw, err := json.Marshal(row)
	if err != nil {
		return failure("storage", 500)
	}
	digest := sha256.Sum256(append([]byte(kind+"\x00"), raw...))
	key := hex.EncodeToString(digest[:])
	return c.withLock(ctx, "corruption:"+key, func(c *Collector) error {
		detail := map[string]any{"kind": kind, "record_id": textValue(row["id"]), "sha256": key}
		body, err := encode(detail)
		if err != nil {
			return err
		}
		created, err := c.Service.Store.CreateKVIfAbsent(ctx, "reconciliation_corruption", key, body)
		if err != nil {
			return failure("storage", 500)
		}
		if !created {
			return nil
		}
		return c.Service.audit(ctx, "storage.corrupt", kind, textValue(row["id"]), detail)
	})
}

// Tick 扫描启用计划和可执行任务；损坏行隔离并留下审计，不能阻断其他来源。
// 两条来源并行采集；返回本轮存储/执行错误供宿主报告，不删除原始账单或损坏证据。
func (c *Collector) Tick(ctx context.Context) error {
	rows, err := c.Service.Store.ListKV(scheduleKind)
	if err != nil {
		return failure("storage", 500)
	}
	var failures []error
	for _, row := range rows {
		var plan CollectionSchedule
		if decode(row, &plan) != nil || plan.SourceID == "" {
			failures = append(failures, errCorruptRecord, c.recordCorruption(ctx, scheduleKind, row))
			continue
		}
		if !plan.Enabled {
			continue
		}
		if queueErr := c.queueSchedule(ctx, plan); queueErr != nil {
			// 已持久化的业务错误在计划上可见；存储失败必须对宿主报告，不能吞掉后继续伪报健康。
			failures = append(failures, c.recordScheduleFailure(ctx, plan, queueErr))
		}
	}
	rows, err = c.Service.Store.ListKV(jobKind)
	if err != nil {
		return errors.Join(append(failures, failure("storage", 500))...)
	}
	var workers sync.WaitGroup
	workerErrors := make(chan error, len(rows))
	semaphore := make(chan struct{}, 2)
	for _, row := range rows {
		var job CollectionJob
		if decode(row, &job) != nil || job.ID == "" || job.SourceID == "" {
			failures = append(failures, errCorruptRecord, c.recordCorruption(ctx, jobKind, row))
			continue
		}
		if !pending(job.State) {
			updated, parseErr := time.Parse(time.RFC3339Nano, job.UpdatedAt)
			if parseErr == nil && updated.Before(c.now().AddDate(0, 0, -90)) {
				if err := c.Service.Store.DeleteKV(jobKind, job.ID); err != nil && !errors.Is(err, sql.ErrNoRows) {
					failures = append(failures, err)
				}
			}
			continue
		}
		select {
		case <-ctx.Done():
			workers.Wait()
			close(workerErrors)
			for err := range workerErrors {
				failures = append(failures, err)
			}
			return errors.Join(append(failures, ctx.Err())...)
		case semaphore <- struct{}{}:
		}
		workers.Add(1)
		go func(key string) {
			defer workers.Done()
			defer func() { <-semaphore }()
			if err := c.Process(ctx, key); err != nil {
				workerErrors <- err
			}
		}(job.ID)
	}
	workers.Wait()
	close(workerErrors)
	for err := range workerErrors {
		failures = append(failures, err)
	}
	return errors.Join(failures...)
}

// collectorErrorCode 区分已隔离坏行与真实存储/工作进程故障；混合错误优先报告 I/O，禁止泄漏错误正文。
func collectorErrorCode(err error) string {
	if joined, ok := err.(interface{ Unwrap() []error }); ok {
		for _, child := range joined.Unwrap() {
			if collectorErrorCode(child) != "reconciliation_corrupt_record" {
				return "reconciliation_storage"
			}
		}
		return "reconciliation_corrupt_record"
	}
	if errors.Is(err, errCorruptRecord) {
		return "reconciliation_corrupt_record"
	}
	return "reconciliation_storage"
}

// Run 在服务监听期间每两秒推进持久化队列；退出取消外部采集并等待租约状态保存。
func (c *Collector) Run(ctx context.Context) {
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	var lastReported time.Time
	for {
		if err := c.Tick(ctx); err != nil && ctx.Err() == nil && (lastReported.IsZero() || c.now().Sub(lastReported) >= time.Minute) {
			// 仅报告固定错误码，不把外部响应或凭据写日志；持续故障限频，逐行证据已入审计。
			code := collectorErrorCode(err)
			if code == "reconciliation_corrupt_record" {
				slog.WarnContext(ctx, "reconciliation corrupt record isolated", "code", code)
			} else {
				slog.ErrorContext(ctx, "reconciliation collector failed", "code", code)
			}
			lastReported = c.now()
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}
