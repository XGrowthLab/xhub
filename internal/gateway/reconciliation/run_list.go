package reconciliation

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"time"

	"github.com/sunqirui1987/xhub/internal/store"
)

// RunPage 保留原 data 摘要结构；NextCursor 非空时明确仍有历史页，不把第一页冒充完整列表。
type RunPage struct {
	Data       []Run  `json:"data"`
	NextCursor string `json:"next_cursor,omitempty"`
}

// runCursor 绑定来源过滤条件和最后一个排序位置；只用于管理员列表分页，不授予任何权限。
type runCursor struct {
	Version   int    `json:"version"`
	Source    string `json:"source"`
	CreatedAt string `json:"created_at"`
	ID        string `json:"id"`
}

// runSummaryReader 限定列表使用数据库摘要查询；缺少此能力时失败，禁止退回全证据 ListKV。
type runSummaryReader interface {
	ReadRunSummaries(context.Context, store.RunSummaryQuery) ([]map[string]any, error)
}

// runOrderKey 将 RFC3339 时间转为 UTC 固定九位小数，与持久索引一致；非法或缺失时间不可补零。
func runOrderKey(value string) (string, error) {
	t, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return "", failure("storage", 500)
	}
	return t.UTC().Format("2006-01-02T15:04:05.000000000Z"), nil
}

// parseRunCursor 校验游标大小、版本、来源和时间；请求范围改变后必须从第一页开始，异常返回稳定400。
func parseRunCursor(source, value string) (runCursor, error) {
	var cursor runCursor
	if value == "" {
		return cursor, nil
	}
	if len(value) > 2048 {
		return cursor, failure("invalid", 400)
	}
	raw, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil {
		return cursor, failure("invalid", 400)
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&cursor) != nil || decoder.Decode(new(any)) != io.EOF || cursor.Version != 1 || cursor.Source != source || cursor.ID == "" || len(cursor.ID) > 512 {
		return cursor, failure("invalid", 400)
	}
	if _, err = runOrderKey(cursor.CreatedAt); err != nil {
		return cursor, failure("invalid", 400)
	}
	return cursor, nil
}

// RunsPage 返回默认50、最多100条公开摘要，按真实时间及ID降序；查询保持请求取消和来源范围。
// 数据库只传摘要，详情和导出仍通过 GetRun；游标不包含金额、凭据或 findings。
func (s *Service) RunsPage(ctx context.Context, source, cursorText string, limit int) (RunPage, error) {
	page := RunPage{Data: []Run{}}
	if limit == 0 {
		limit = 50
	}
	if limit < 1 || limit > 100 || len(source) > 512 {
		return page, failure("invalid", 400)
	}
	cursor, err := parseRunCursor(source, cursorText)
	if err != nil {
		return page, err
	}
	reader, ok := s.Store.(runSummaryReader)
	if !ok {
		return page, failure("storage", 500)
	}
	query := store.RunSummaryQuery{Source: source, Limit: limit + 1}
	if cursorText != "" {
		query.BeforeTime, _ = runOrderKey(cursor.CreatedAt)
		query.BeforeID = cursor.ID
	}
	rows, err := reader.ReadRunSummaries(ctx, query)
	if err != nil {
		return page, failure("storage", 500)
	}
	for i, row := range rows {
		if i == limit {
			last := page.Data[len(page.Data)-1]
			raw, _ := json.Marshal(runCursor{Version: 1, Source: source, CreatedAt: last.CreatedAt, ID: last.ID})
			page.NextCursor = base64.RawURLEncoding.EncodeToString(raw)
			break
		}
		var run Run
		if err = decode(row, &run); err != nil {
			return RunPage{}, err
		}
		if run.ID == "" || run.SourceID == "" || (source != "" && run.SourceID != source) {
			return RunPage{}, failure("storage", 500)
		}
		if _, err = runOrderKey(run.CreatedAt); err != nil {
			return RunPage{}, err
		}
		if _, exists := row["findings"]; exists {
			return RunPage{}, failure("storage", 500)
		}
		page.Data = append(page.Data, run)
	}
	return page, nil
}
