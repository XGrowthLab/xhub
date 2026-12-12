package storageaudit

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

// RetentionGroup 按采集来源统计现有正文。到期、已存超 30 天、原期限超 30 天三个条件会重叠。
// 字节沿用写入时的 size_bytes（计入正文限额的逻辑字节），不估算可回收的磁盘空间。
type RetentionGroup struct {
	Records          int64 `json:"records"`
	Bytes            int64 `json:"logical_bytes"`
	Expired          int64 `json:"expired"`
	ExpiredBytes     int64 `json:"expired_logical_bytes"`
	StoredOver30Days int64 `json:"stored_over_30_days"`
	TermOver30Days   int64 `json:"term_over_30_days"`
	InvalidTimes     int64 `json:"invalid_times"`
}

// RetentionReport 只含独立正文表的全库聚合和全局逻辑用量计数，供运维核对采集期限与清理积压。
// 未创建全局计数时返回 null，不能将缺失误报为已清零。Global 只代表管理员强制采集的行。
type RetentionReport struct {
	At                time.Time      `json:"observed_at"`
	Personal          RetentionGroup `json:"personal"`
	Global            RetentionGroup `json:"global"`
	AllSourcesCounter *int64         `json:"all_sources_counter_bytes"`
}

// CaptureRetention 在 db 当前 schema 的只读一致快照中核对正文来源、真实期限与占用。
// 用于 storage-report retention，ctx 取消、超时或计数查询失败均返回错误并丢弃整份结果。
// 不读取正文、身份或请求标识，也不触发清理、建表或计数修复。
func CaptureRetention(ctx context.Context, db *sql.DB) (*RetentionReport, error) {
	tx, err := beginRead(ctx, db)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	var report RetentionReport
	if err = tx.QueryRowContext(ctx, `SELECT transaction_timestamp(),
	    (SELECT size_bytes FROM request_log_capture_quotas WHERE scope='global')`).Scan(&report.At, &report.AllSourcesCounter); err != nil {
		return nil, err
	}
	report.At = report.At.UTC()
	if err = readRetention(ctx, tx, &report); err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	return &report, nil
}

// readRetention 使用 tx 和 report.At 作为同一观察边界，把固定两组计数写入 report。
// 由 CaptureRetention 调用。只接受表约束中的来源，查询失败或出现未知来源时返回错误，调用方丢弃结果。
func readRetention(ctx context.Context, tx *sql.Tx, report *RetentionReport) error {
	// 与后台回收相同，到期瞬间即可计入积压。30 天以 720 小时计算，避免夏令时改变期限。
	rows, err := tx.QueryContext(ctx, `SELECT source, count(*), sum(size_bytes),
		count(*) FILTER (WHERE expires_at <= $1),
		coalesce(sum(size_bytes) FILTER (WHERE expires_at <= $1),0),
		count(*) FILTER (WHERE created_at < $1::timestamptz - interval '720 hours'),
		count(*) FILTER (WHERE expires_at > created_at + interval '720 hours'),
		count(*) FILTER (WHERE created_at > $1 OR expires_at <= created_at)
		FROM request_log_captures GROUP BY source`, report.At)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var source string
		var g RetentionGroup
		if err := rows.Scan(&source, &g.Records, &g.Bytes, &g.Expired, &g.ExpiredBytes, &g.StoredOver30Days, &g.TermOver30Days, &g.InvalidTimes); err != nil {
			return err
		}
		switch source {
		case "personal":
			report.Personal = g
		case "global":
			report.Global = g
		default:
			return errors.New("unknown capture source")
		}
	}
	return rows.Err()
}
