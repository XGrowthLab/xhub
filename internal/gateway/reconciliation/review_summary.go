package reconciliation

import (
	"context"
	"strings"
	"time"

	"github.com/sunqirui1987/xhub/internal/store"
)

// ReviewSummary 提供不可变批次之外的最新人工处理和冻结范围解释；不修改 Run 或其证据导出。
// 映射只包含当前批次真实存在的 finding；未人工处理的记录不占 resolutions 的键。
type ReviewSummary struct {
	RunID        string                     `json:"run_id"`
	Resolutions  map[string]ResolutionEvent `json:"resolutions"`
	ScopeReasons map[string][]string        `json:"scope_reasons"`
}

// ReviewSummary 为管理员读取一个批次的处理状态和范围原因；数据库按该批次键集合一次查询。
// 缺少批量读取能力、损坏事件或查询失败返回错误，不能用空成功让已确认记录重新误报警。
func (s *Service) ReviewSummary(ctx context.Context, runID string) (ReviewSummary, error) {
	run, err := s.GetRun(runID)
	if err != nil {
		return ReviewSummary{}, err
	}
	if run.ID == "" || run.ID != runID {
		return ReviewSummary{}, failure("storage", 500)
	}
	result := ReviewSummary{RunID: run.ID, Resolutions: map[string]ResolutionEvent{}, ScopeReasons: map[string][]string{}}
	keys := make([]string, 0, len(run.Findings))
	seen := map[string]bool{}
	for _, finding := range run.Findings {
		if finding.ID == "" || seen[finding.ID] {
			return ReviewSummary{}, failure("storage", 500)
		}
		seen[finding.ID] = true
		keys = append(keys, resolutionKey(run.ID, finding.ID))
		if contains(finding.Reasons, "out_of_scope") {
			result.ScopeReasons[finding.ID] = frozenScopeReasons(run, finding.SupplierRecord)
		}
	}
	reader, ok := s.Store.(store.KVBatchReader)
	if !ok {
		return ReviewSummary{}, failure("storage", 500)
	}
	rows, err := reader.GetKVs(ctx, resolutionLatestKind, keys)
	if err != nil {
		return ReviewSummary{}, failure("storage", 500)
	}
	for _, finding := range run.Findings {
		row, exists := rows[resolutionKey(run.ID, finding.ID)]
		if !exists {
			continue
		}
		var event ResolutionEvent
		if decode(row, &event) != nil || event.ID == "" || event.RunID != run.ID || event.FindingID != finding.ID || event.Revision <= 0 || (event.State != "open" && event.State != "accepted" && event.State != "waiting_supplier") {
			return ReviewSummary{}, failure("storage", 500)
		}
		result.Resolutions[finding.ID] = event
	}
	return result, nil
}

// frozenScopeReasons 根据生成批次时的来源、半开账期和原始供应商记录解释排除原因。
// 仅供原 out_of_scope finding 调用；保留全部已知原因，缺失或非法证据不能冒充真实范围外。
func frozenScopeReasons(run Run, row map[string]any) []string {
	reasons := []string{}
	source := run.Source
	from, fromErr := time.Parse(time.RFC3339Nano, run.From)
	to, toErr := time.Parse(time.RFC3339Nano, run.To)
	validWindow := fromErr == nil && toErr == nil && from.Year() >= 1 && to.Year() >= 1 && from.Before(to)
	validSource := source.ID != "" && source.ID == run.SourceID && strings.TrimSpace(source.AccountID) != "" && (source.Platform == "newapi" || source.Platform == "sub2api")
	for _, key := range source.UpstreamKeyIDs {
		validSource = validSource && strings.TrimSpace(key) != ""
	}
	if !validWindow || !validSource {
		reasons = append(reasons, "invalid_scope")
	}
	stamp, err := recordTime(row["created_at"])
	if err != nil || stamp.Year() < 1 || stamp.Year() > 9999 {
		reasons = append(reasons, "invalid_time")
	} else if validWindow {
		if stamp.Before(from) {
			reasons = append(reasons, "before_period")
		}
		if !stamp.Before(to) {
			reasons = append(reasons, "after_period")
		}
	}
	account := textValue(row["user_id"])
	if strings.TrimSpace(account) == "" {
		reasons = append(reasons, "missing_account")
	} else if source.AccountID != "" && account != source.AccountID {
		reasons = append(reasons, "account_mismatch")
	}
	if len(source.UpstreamKeyIDs) > 0 {
		field := "token_id"
		if source.Platform == "sub2api" {
			field = "api_key_id"
		}
		key := textValue(row[field])
		if strings.TrimSpace(key) == "" {
			reasons = append(reasons, "missing_key")
		} else if !contains(source.UpstreamKeyIDs, key) {
			reasons = append(reasons, "key_mismatch")
		}
	}
	if source.Platform == "newapi" {
		eventType := textValue(row["type"])
		if strings.TrimSpace(eventType) == "" {
			reasons = append(reasons, "missing_event_type")
		} else if eventType != "2" {
			reasons = append(reasons, "non_consumption")
		}
	}
	// 原结论与冻结证据矛盾时保持待核查，不能为了填满范围外列表而猜一个排除原因。
	if len(reasons) == 0 {
		reasons = append(reasons, "invalid_scope")
	}
	return reasons
}
