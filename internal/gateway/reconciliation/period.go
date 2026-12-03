package reconciliation

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"time"
)

const periodSnapshotKind = "reconciliation_period_snapshot"

// PeriodWindow 是来源时区的自然日、周或月；From/To 为半开 UTC 窗口，State 区分已结束、进行中和未来。
type PeriodWindow struct {
	Granularity string `json:"granularity"`
	Date        string `json:"date"`
	Timezone    string `json:"timezone"`
	From        string `json:"from"`
	To          string `json:"to"`
	State       string `json:"state"`
}

// PeriodView 将自然账期映射到单次完整采集快照；没有快照时 Run/CollectedAt 为 null，不生成零金额。
// CollectionInput 供显式采集按钮提交现有 jobs 接口；读取本结构不会访问上游或触发任务。
type PeriodView struct {
	SourceID        string       `json:"source_id"`
	ScopeRevision   string       `json:"scope_revision"`
	Period          PeriodWindow `json:"period"`
	Coverage        string       `json:"coverage"`
	CollectedAt     *string      `json:"collected_at"`
	Run             *Run         `json:"run"`
	CollectionInput struct {
		From string `json:"from"`
		To   string `json:"to"`
	} `json:"collection_input"`
	CanCollect bool     `json:"can_collect"`
	Reasons    []string `json:"reasons"`
}

// periodSnapshot 指向指定来源范围和完整窗口最近一次采集；采集时刻独立于幂等复用的 Run.CreatedAt。
// 只保存引用与范围，不复制金额、凭据或处理意见；必须跟成功发布和审计处于同一事务。
type periodSnapshot struct {
	SourceID      string `json:"source_id"`
	ScopeRevision string `json:"scope_revision"`
	From          string `json:"from"`
	To            string `json:"to"`
	RunID         string `json:"run_id"`
	CollectedAt   string `json:"collected_at"`
	StartedAt     string `json:"collection_started_at"`
}

// calendarPeriod 按来源时区及锚点日期计算自然窗口，周从周一开始；空日期默认今天，空粒度默认日。
// now 由 HTTP 或测试传入，返回窗口和明确生命周期；非法时区、日期、粒度及越界年份返回 400。
func calendarPeriod(zone, granularity, date string, now time.Time) (PeriodWindow, error) {
	loc, err := time.LoadLocation(zone)
	if err != nil || zone == "" || now.IsZero() {
		return PeriodWindow{}, failure("invalid", 400)
	}
	if date == "" {
		date = now.In(loc).Format("2006-01-02")
	}
	anchor, err := time.ParseInLocation("2006-01-02", date, loc)
	if err != nil || anchor.Year() < 1 {
		return PeriodWindow{}, failure("invalid", 400)
	}
	if granularity == "" {
		granularity = "day"
	}
	from, to := anchor, anchor.AddDate(0, 0, 1)
	switch granularity {
	case "day":
	case "week":
		from = anchor.AddDate(0, 0, -(int(anchor.Weekday())+6)%7)
		to = from.AddDate(0, 0, 7)
	case "month":
		from = time.Date(anchor.Year(), anchor.Month(), 1, 0, 0, 0, 0, loc)
		to = from.AddDate(0, 1, 0)
	default:
		return PeriodWindow{}, failure("invalid", 400)
	}
	if from.Year() < 1 || to.Year() > 9999 || !from.Before(to) {
		return PeriodWindow{}, failure("invalid", 400)
	}
	state := "open"
	if !now.Before(to) {
		state = "closed"
	} else if now.Before(from) {
		state = "future"
	}
	return PeriodWindow{Granularity: granularity, Date: date, Timezone: zone, From: stamp(from), To: stamp(to), State: state}, nil
}

// periodSnapshotKey 用当前来源身份、范围哈希和纳秒精确窗口生成固定键，防止多来源或重叠窗口串账。
// 输入必须已规范化为 UTC；读写共用该纯函数，不使用模型名、金额或模糊日期匹配。
func periodSnapshotKey(source, revision, from, to string) string {
	body, _ := json.Marshal([]string{source, revision, from, to})
	digest := sha256.Sum256(body)
	return hex.EncodeToString(digest[:])
}

// snapshotFromRun 提取完整采集的可信引用和规范窗口；导入不能调用，坏元数据明确失败而不补造时间。
// prepared 保留本次采集完成时间，runID 可以是内容复用的既有 Run；只用于已持来源锁的发布流程。
func snapshotFromRun(prepared Run, runID string) (periodSnapshot, error) {
	from, e1 := time.Parse(time.RFC3339Nano, prepared.From)
	to, e2 := time.Parse(time.RFC3339Nano, prepared.To)
	collected, e3 := time.Parse(time.RFC3339Nano, prepared.CreatedAt)
	if !prepared.CollectionComplete || prepared.SourceID == "" || prepared.Source.ID != prepared.SourceID || runID == "" || e1 != nil || e2 != nil || e3 != nil || !from.Before(to) || collected.IsZero() {
		return periodSnapshot{}, failure("storage", 500)
	}
	started := ""
	if !prepared.collectionStartedAt.IsZero() {
		started = stamp(prepared.collectionStartedAt)
	}
	return periodSnapshot{SourceID: prepared.SourceID, ScopeRevision: SourceScopeRevision(prepared.Source), From: stamp(from), To: stamp(to), RunID: runID, CollectedAt: stamp(collected), StartedAt: started}, nil
}

// publishPeriodSnapshot 在发布 Run 的同一事务更新最近采集指针与审计；导入不调用，失败由外层全部回滚。
// 旧采集晚获锁时不能覆盖较新的观察；同一内容复用旧 Run 仍刷新 CollectedAt，原 Run 与处理历史不变。
func (s *Service) publishPeriodSnapshot(ctx context.Context, prepared, saved Run) error {
	next, err := snapshotFromRun(prepared, saved.ID)
	if err != nil {
		return err
	}
	started, startedErr := time.Parse(time.RFC3339Nano, next.StartedAt)
	completed, _ := time.Parse(time.RFC3339Nano, next.CollectedAt)
	if startedErr != nil || started.IsZero() || started.After(completed) {
		return failure("storage", 500)
	}
	validated, validateErr := snapshotFromRun(saved, saved.ID)
	if validateErr != nil || validated.SourceID != next.SourceID || validated.ScopeRevision != next.ScopeRevision || validated.From != next.From || validated.To != next.To {
		return failure("storage", 500)
	}
	key := periodSnapshotKey(next.SourceID, next.ScopeRevision, next.From, next.To)
	row, err := s.Store.GetKV(periodSnapshotKind, key)
	if err == nil {
		var previous periodSnapshot
		if decode(row, &previous) != nil || previous.SourceID != next.SourceID || previous.ScopeRevision != next.ScopeRevision || previous.From != next.From || previous.To != next.To || previous.RunID == "" {
			return failure("storage", 500)
		}
		oldTime, oldErr := time.Parse(time.RFC3339Nano, previous.CollectedAt)
		newTime, _ := time.Parse(time.RFC3339Nano, next.CollectedAt)
		if oldErr != nil {
			return failure("storage", 500)
		}
		if newTime.Before(oldTime) || (newTime.Equal(oldTime) && next.RunID == previous.RunID && next.StartedAt == previous.StartedAt) {
			return nil
		}
		if newTime.Equal(oldTime) {
			return failure("storage", 500)
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return failure("storage", 500)
	}
	body, err := encode(next)
	if err != nil || s.Store.PutKV(periodSnapshotKind, key, body) != nil {
		return failure("storage", 500)
	}
	return s.audit(ctx, "period.snapshot", "reconciliation_run", saved.ID, map[string]any{"source_id": next.SourceID, "source_revision": next.ScopeRevision, "from": next.From, "to": next.To, "collected_at": next.CollectedAt, "collection_started_at": next.StartedAt})
}

// Period 只读返回自然账期的最后完整采集，始终按当前来源范围与完整窗口精确匹配一个指针。
// now 为可信当前时刻；旧批次没有指针不猜更新顺序，缺失返回需采集，损坏/跨范围引用返回 500。
func (s *Service) Period(ctx context.Context, sourceID, granularity, date string, now time.Time) (PeriodView, error) {
	if err := ctx.Err(); err != nil {
		return PeriodView{}, failure("storage", 500)
	}
	source, _, err := s.Source(sourceID)
	if err != nil {
		return PeriodView{}, err
	}
	window, err := calendarPeriod(source.Timezone, granularity, date, now)
	if err != nil {
		return PeriodView{}, err
	}
	view := PeriodView{SourceID: sourceID, ScopeRevision: SourceScopeRevision(source), Period: window, Coverage: "collection_required", Reasons: []string{}, CanCollect: source.HasCredential && source.AuthorizationStatus != "reauthorization_required" && window.State != "future"}
	view.CollectionInput.From, view.CollectionInput.To = window.From, window.To
	if !source.HasCredential {
		view.Reasons = append(view.Reasons, "credential_required")
	} else if source.AuthorizationStatus == "reauthorization_required" {
		view.Reasons = append(view.Reasons, "reauthorization_required")
	}
	if window.State == "future" {
		view.Reasons = append(view.Reasons, "period_not_started")
		return view, nil
	}
	key := periodSnapshotKey(sourceID, view.ScopeRevision, window.From, window.To)
	row, err := s.Store.GetKV(periodSnapshotKind, key)
	if errors.Is(err, sql.ErrNoRows) {
		view.Reasons = append(view.Reasons, "period_snapshot_required")
		return view, nil
	}
	if err != nil {
		return PeriodView{}, failure("storage", 500)
	}
	var pointer periodSnapshot
	if decode(row, &pointer) != nil || pointer.SourceID != sourceID || pointer.ScopeRevision != view.ScopeRevision || pointer.From != window.From || pointer.To != window.To || pointer.RunID == "" {
		return PeriodView{}, failure("storage", 500)
	}
	collected, err := time.Parse(time.RFC3339Nano, pointer.CollectedAt)
	if err != nil || collected.IsZero() {
		return PeriodView{}, failure("storage", 500)
	}
	run, err := s.GetRun(pointer.RunID)
	if err != nil {
		return PeriodView{}, failure("storage", 500)
	}
	validated, err := snapshotFromRun(run, run.ID)
	if err != nil || run.ID != pointer.RunID || validated.SourceID != sourceID || validated.ScopeRevision != view.ScopeRevision || validated.From != window.From || validated.To != window.To {
		return PeriodView{}, failure("storage", 500)
	}
	created, _ := time.Parse(time.RFC3339Nano, run.CreatedAt)
	if collected.Before(created) {
		return PeriodView{}, failure("storage", 500)
	}
	view.CollectedAt = &pointer.CollectedAt
	end, _ := time.Parse(time.RFC3339Nano, window.To)
	started, startErr := time.Parse(time.RFC3339Nano, pointer.StartedAt)
	// 跨午夜采集可能漏掉期末才发生的流水；必须从账期结束后开始，结束时刻只用于展示采集新鲜度。
	// 旧指针缺开始时间或顺序异常时仍保留原证据，但明确要求重采，不能猜测为整期完成。
	if startErr != nil || started.IsZero() || started.After(collected) || (window.State == "closed" && started.Before(end)) {
		view.Reasons = append(view.Reasons, "period_not_finalized")
		return view, nil
	}
	view.Run, view.Coverage = &run, "complete"
	if window.State == "open" {
		view.Coverage = "as_of"
	}
	return view, nil
}
