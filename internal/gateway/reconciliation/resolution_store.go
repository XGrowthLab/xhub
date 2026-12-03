package reconciliation

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strconv"
	"time"
)

const resolutionLatestKind = "reconciliation_resolution_latest"
const resolutionEventKind = "reconciliation_resolution_event"

// ResolutionPage 返回单条差异的倒序有界历史和独立最新状态；游标为下一页不包含的版本号，零表示结束。
type ResolutionPage struct {
	Latest             *ResolutionEvent  `json:"latest"`
	Data               []ResolutionEvent `json:"data"`
	NextBeforeRevision int               `json:"next_before_revision"`
}

// resolutionKey 用结构化身份生成固定锁/索引键，避免用户标识拼接碰撞和无限长锁名。
func resolutionKey(run, finding string) string {
	body, _ := json.Marshal([]string{run, finding})
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

// latestResolution 从专属键读取最新事件快照；不存在表示未人工处理，存储异常必须失败关闭。
func (s *Service) latestResolution(key string) (*ResolutionEvent, error) {
	row, err := s.Store.GetKV(resolutionLatestKind, key)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, failure("storage", 500)
	}
	var event ResolutionEvent
	if err = decode(row, &event); err != nil {
		return nil, err
	}
	if event.ID == "" || event.Revision <= 0 {
		return nil, failure("storage", 500)
	}
	return &event, nil
}

// AddResolution 在单 finding 锁中校验乐观版本，原子追加不可变事件、最新指针和审计；失败全部回滚。
// runID 必须属于已有批次，Actor 由 HTTP 鉴权注入；不更新 Run、原始 Finding 或任何计费与资金表。
func (s *Service) AddResolution(ctx context.Context, runID string, input ResolutionInput) (ResolutionEvent, error) {
	var result ResolutionEvent
	key := resolutionKey(runID, input.FindingID)
	err := s.Store.WithKVLock(ctx, "reconciliation-resolution:"+key, func(tx Store) error {
		bound := *s
		bound.Store = tx
		run, err := bound.GetRun(runID)
		if err != nil {
			return err
		}
		previous, err := bound.latestResolution(key)
		if err != nil {
			return err
		}
		result, err = prepareResolution(run, previous, input, s.Actor, time.Now())
		if err != nil {
			return err
		}
		body, err := encode(result)
		if err != nil {
			return err
		}
		created, err := tx.CreateKVIfAbsent(ctx, resolutionEventKind, key+":"+strconv.Itoa(result.Revision), body)
		if err != nil || !created {
			return failure("storage", 500)
		}
		if tx.PutKV(resolutionLatestKind, key, body) != nil {
			return failure("storage", 500)
		}
		return bound.audit(ctx, "resolution."+result.Action, "reconciliation_finding", input.FindingID, map[string]any{"run_id": runID, "source_id": run.SourceID, "event_id": result.ID, "revision": result.Revision, "previous_state": result.PreviousState, "state": result.State, "category": result.Category, "cause": result.Cause})
	})
	if err != nil {
		if _, ok := err.(*Error); !ok {
			err = failure("storage", 500)
		}
		return ResolutionEvent{}, err
	}
	return result, nil
}

// Resolutions 读取单个批次差异的有界倒序历史；与写入共用短锁，最新版本和分页不能来自不同瞬间。
// before 为排除上界（零从最新开始），limit 默认50且最大100；缺失历史不补造，任何异常返回存储错误。
func (s *Service) Resolutions(ctx context.Context, runID, findingID string, before, limit int) (ResolutionPage, error) {
	if findingID == "" || before < 0 || limit < 0 || limit > 100 {
		return ResolutionPage{}, failure("invalid", 400)
	}
	if limit == 0 {
		limit = 50
	}
	page := ResolutionPage{Data: []ResolutionEvent{}}
	key := resolutionKey(runID, findingID)
	err := s.Store.WithKVLock(ctx, "reconciliation-resolution:"+key, func(tx Store) error {
		bound := *s
		bound.Store = tx
		run, err := bound.GetRun(runID)
		if err != nil {
			return err
		}
		found := false
		for _, finding := range run.Findings {
			if finding.ID == findingID {
				found = true
				break
			}
		}
		if !found {
			return failure("not_found", 404)
		}
		page.Latest, err = bound.latestResolution(key)
		if err != nil || page.Latest == nil {
			return err
		}
		if page.Latest.RunID != runID || page.Latest.FindingID != findingID {
			return failure("storage", 500)
		}
		start := page.Latest.Revision
		if before > 0 {
			start = min(start, before-1)
		}
		for version := start; version > 0 && len(page.Data) < limit; version-- {
			row, err := tx.GetKV(resolutionEventKind, key+":"+strconv.Itoa(version))
			if err != nil {
				return failure("storage", 500)
			}
			var event ResolutionEvent
			if decode(row, &event) != nil || event.Revision != version || event.RunID != runID || event.FindingID != findingID {
				return failure("storage", 500)
			}
			page.Data = append(page.Data, event)
			if version > 1 {
				page.NextBeforeRevision = version
			} else {
				page.NextBeforeRevision = 0
			}
		}
		return nil
	})
	if err != nil {
		if _, ok := err.(*Error); !ok {
			err = failure("storage", 500)
		}
		return ResolutionPage{}, err
	}
	return page, nil
}
