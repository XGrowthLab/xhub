package iam

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"xorm.io/xorm"
)

// LogCapture 是一条独立的正文快照。请求文档包含方法、脱敏头和唯一的一份请求正文；响应文档单独保存。
// 调用方负责在写入前鉴权、脱敏并计算保留期限；此结构不用于计费或续聊。
type LogCapture struct {
	RequestID string    `xorm:"'request_id'"`
	UserID    string    `xorm:"'user_id'"`
	Source    string    `xorm:"'source'"`
	CreatedAt time.Time `xorm:"'created_at'"`
	ExpiresAt time.Time `xorm:"'expires_at'"`
	Request   string    `xorm:"'request_document'"`
	Response  string    `xorm:"'response_document'"`
}

// CaptureLimits 使用未压缩字节数控制单条、个人与全局上限；保守计量避免依赖正文压缩率。
type CaptureLimits struct{ PerRequest, PerUser, Global int64 }

// requestMessages 从唯一的请求文档恢复旧接口的 messages 视图；无 messages 时保留整个 body。
// 参数 document 是已保存的 JSON，返回 JSON 字符串；解析失败或缺少 body 返回空，不改变数据库。
func requestMessages(document string) string {
	var proxy map[string]json.RawMessage
	if json.Unmarshal([]byte(document), &proxy) != nil {
		return ""
	}
	body := proxy["body"]
	if len(body) == 0 || string(body) == "null" {
		return ""
	}
	var object map[string]json.RawMessage
	if json.Unmarshal(body, &object) == nil {
		if messages, ok := object["messages"]; ok {
			return string(messages)
		}
	}
	return string(body)
}

// PersonalLogCaptureEnabled 查询用户个人记录选择；userID 必须是已经鉴权的用户。
// 未设置返回关闭；数据库错误原样返回，调用方不得把未知状态当成开启。只读，无副作用。
func (db *DB) PersonalLogCaptureEnabled(ctx context.Context, userID string) (bool, error) {
	if strings.TrimSpace(userID) == "" {
		return false, ErrInvalid
	}
	var row struct{ Enabled bool }
	ok, err := db.Engine.Context(ctx).Table("personal_log_preferences").Where("user_id = ?", userID).Get(&row)
	if err != nil {
		return false, mapErr(err)
	}
	return ok && row.Enabled, nil
}

// SetPersonalLogCapture 保存已鉴权用户的个人记录选择；userID 不得来自待信任的请求正文。
// 返回数据库错误；不改变管理员全局设置、既有记录、权限或预算。
func (db *DB) SetPersonalLogCapture(ctx context.Context, userID string, enabled bool) error {
	if strings.TrimSpace(userID) == "" {
		return ErrInvalid
	}
	_, err := db.Engine.Context(ctx).Exec(`INSERT INTO personal_log_preferences (user_id, enabled) VALUES (?, ?)
		ON CONFLICT (user_id) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()`, userID, enabled)
	return mapErr(err)
}

// PersonalLogCaptureBytes 返回该用户当前已占用的正文逻辑字节数；userID 由鉴权上下文提供。
// 统计包含等待后台清理的到期数据，直至清理成功；数据库错误不能显示为零。
func (db *DB) PersonalLogCaptureBytes(ctx context.Context, userID string) (int64, error) {
	if strings.TrimSpace(userID) == "" {
		return 0, ErrInvalid
	}
	var row struct {
		SizeBytes int64 `xorm:"'size_bytes'"`
	}
	_, err := db.Engine.Context(ctx).SQL(`SELECT size_bytes FROM request_log_capture_quotas WHERE scope = ?`, "user:"+userID).Get(&row)
	return row.SizeBytes, mapErr(err)
}

// captureTransaction 在独立事务内串行化正文容量增减，避免并发写入超额。
// ctx 控制数据库操作；fn 在持锁事务内调用，出错回滚。正文事务不调用预算维护，不能改变计费规则。
func (db *DB) captureTransaction(ctx context.Context, fn func(*xorm.Session) error) error {
	s := db.Engine.NewSession()
	defer s.Close()
	s.Context(ctx)
	if err := s.Begin(); err != nil {
		return err
	}
	defer s.Rollback()
	if _, err := s.Exec(`INSERT INTO request_log_capture_quotas(scope, size_bytes) VALUES ('global', 0) ON CONFLICT DO NOTHING`); err != nil {
		return err
	}
	// 独立计数行锁同时约束总容量和单用户容量；所有清理路径也按同一顺序获取锁。
	var lock struct {
		SizeBytes int64 `xorm:"'size_bytes'"`
	}
	if _, err := s.SQL(`SELECT size_bytes FROM request_log_capture_quotas WHERE scope = 'global' FOR UPDATE`).Get(&lock); err != nil {
		return err
	}
	if err := fn(s); err != nil {
		return err
	}
	return s.Commit()
}

// MaxCaptureBatch 限制一次持有全局计数锁的正文数量，避免延迟到期清理和其他实例。
const MaxCaptureBatch = 16

// CaptureResult 对应输入中同位置的正文。Err 非空时该记录不能标记为已保存。
type CaptureResult struct {
	State string
	Err   error
}

// SaveLogCapture 为独立调用者按 limits 和 now 原子判重、核额并保存已脱敏的 c。
// ctx 控制事务，返回该条的准确状态及错误，不改变账单或延长保留期限。
func (db *DB) SaveLogCapture(ctx context.Context, c LogCapture, limits CaptureLimits, now time.Time) (string, error) {
	r := db.SaveLogCaptures(ctx, []LogCapture{c}, limits, now)[0]
	return r.State, r.Err
}

// SaveLogCaptures 供网关将积压的 rows 在同一事务内按顺序保存。limits 决定容量，now 用于判定到期，
// ctx 限制整个写入。返回与输入等长同序的独立结果。事务内后续记录可见前序新增的计数，不重复占额。
func (db *DB) SaveLogCaptures(ctx context.Context, rows []LogCapture, limits CaptureLimits, now time.Time) []CaptureResult {
	result := make([]CaptureResult, len(rows))
	if len(rows) == 0 {
		return result
	}
	err := ctx.Err()
	if len(rows) > MaxCaptureBatch {
		err = ErrInvalid
	}
	if err != nil {
		for i := range result {
			result[i].Err = err
		}
		return result
	}
	pending := make([]int, 0, len(rows))
	for i, c := range rows {
		result[i].State, result[i].Err = validateCapture(c, limits, now)
		if result[i].State == "" && result[i].Err == nil {
			pending = append(pending, i)
		}
	}
	if len(pending) == 0 {
		return result
	}
	failedRow := false
	err = db.captureTransaction(ctx, func(s *xorm.Session) error {
		for _, i := range pending {
			state, e := saveCaptureRow(s, rows[i], limits)
			if e != nil {
				failedRow = true
				return e
			}
			result[i].State = state
		}
		return nil
	})
	if err == nil {
		return result
	}
	// 仅语句失败且整批已退出事务时隔离坏记录。提交结果不明或超时从不重试，也不重放上游请求。
	if failedRow && len(pending) > 1 && ctx.Err() == nil {
		for _, i := range pending {
			result[i].State, result[i].Err = db.SaveLogCapture(ctx, rows[i], limits, now)
		}
		return result
	}
	// 后续记录的判重与配额取决于同一事务的前序写入。提交失败后这些判断也不再可信。
	for _, i := range pending {
		result[i] = CaptureResult{Err: mapErr(err)}
	}
	return result
}

// validateCapture 在借连接前按 limits 和 now 筛出无效、过期及过大的 c。供单条及批量共用，
// 返回非空状态或错误时无需落库；两者均为空才交给持锁事务。
func validateCapture(c LogCapture, limits CaptureLimits, now time.Time) (string, error) {
	if c.RequestID == "" || (c.Source != "personal" && c.Source != "global") || (c.Source == "personal" && c.UserID == "") || c.CreatedAt.IsZero() || c.ExpiresAt.IsZero() || limits.PerRequest <= 0 || limits.PerUser <= 0 || limits.Global <= 0 {
		return "", ErrInvalid
	}
	if !c.ExpiresAt.After(now) {
		return "expired", nil
	}
	size := int64(len(c.Request) + len(c.Response))
	if size > limits.PerRequest {
		return "too_large", nil
	}
	return "", nil
}

// saveCaptureRow 在已持有全局计数锁的会话 s 中写入已预检的 c。limits 指定容量，
// 返回保存、容量不足、重复状态或错误；调用方负责整批提交或回滚，失败时不留下半份计数。
func saveCaptureRow(s *xorm.Session, c LogCapture, limits CaptureLimits) (string, error) {
	size := int64(len(c.Request) + len(c.Response))
	// 必须在独立语句取得全局行锁之后再读快照。合并查重与两层配额查询，
	// 让先到的跨实例事务已经提交的增减可见；额度不足时不向数据库传输正文。
	var quota struct {
		Duplicate bool  `xorm:"'duplicate'"`
		Total     int64 `xorm:"'total'"`
		Personal  int64 `xorm:"'personal'"`
	}
	found, err := s.SQL(`SELECT
				EXISTS(SELECT 1 FROM request_log_captures WHERE request_id = ?) AS duplicate,
				g.size_bytes AS total, COALESCE(u.size_bytes, 0) AS personal
			FROM request_log_capture_quotas g
			LEFT JOIN request_log_capture_quotas u ON u.scope = ?
			WHERE g.scope = 'global'`, c.RequestID, "user:"+c.UserID).Get(&quota)
	if err != nil {
		return "", err
	}
	if !found {
		return "", fmt.Errorf("global log capture quota missing")
	}
	if quota.Duplicate {
		return "duplicate", nil
	}
	if size > limits.Global-quota.Total || (c.UserID != "" && size > limits.PerUser-quota.Personal) {
		return "capacity", nil
	}
	// 仅为实际写入的正文增加计数。无归属的全局记录只更新总量，任一层失败即回滚整个事务。
	result, err := s.Exec(`WITH saved AS (
			INSERT INTO request_log_captures
				(request_id, user_id, source, created_at, expires_at, request_document, response_document, size_bytes)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			RETURNING user_id, size_bytes
		)
		INSERT INTO request_log_capture_quotas(scope, size_bytes)
			SELECT 'global', size_bytes FROM saved
			UNION ALL
			SELECT 'user:' || user_id, size_bytes FROM saved WHERE user_id <> ''
		ON CONFLICT (scope) DO UPDATE SET size_bytes = request_log_capture_quotas.size_bytes + EXCLUDED.size_bytes`,
		c.RequestID, c.UserID, c.Source, c.CreatedAt, c.ExpiresAt, c.Request, c.Response, size)
	if err != nil {
		return "", err
	}
	changed, err := result.RowsAffected()
	if err != nil {
		return "", err
	}
	want := int64(1)
	if c.UserID != "" {
		want++
	}
	if changed != want {
		return "", fmt.Errorf("log capture quota update incomplete")
	}
	return "saved", nil
}

// GetLogCapture 只读取未到期正文；调用方必须先验证所属日志的访问权限。
// requestID 为日志标识，now 为读取时刻；缺失或到期返回 ErrNotFound，不延长保留期。
func (db *DB) GetLogCapture(ctx context.Context, requestID string, now time.Time) (*LogCapture, error) {
	var c LogCapture
	found, err := db.Engine.Context(ctx).Table("request_log_captures").Where("request_id = ? AND expires_at > ?", requestID, now).Get(&c)
	if err != nil {
		return nil, mapErr(err)
	}
	if !found {
		return nil, ErrNotFound
	}
	return &c, nil
}

// reconcileCaptureQuota 在已持有全局锁的事务内重算指定占用；scope 只能是 global 或内部 user: 前缀。
// 供异常计数修复使用，统计删除后的剩余正文并原子写回；查询或更新失败由调用方回滚整个清理批次。
func reconcileCaptureQuota(s *xorm.Session, scope string) error {
	var row struct {
		SizeBytes int64 `xorm:"'size_bytes'"`
	}
	query := `SELECT COALESCE(SUM(size_bytes), 0) AS size_bytes FROM request_log_captures`
	var err error
	if scope == "global" {
		_, err = s.SQL(query).Get(&row)
	} else if strings.HasPrefix(scope, "user:") {
		_, err = s.SQL(query+` WHERE user_id = ?`, strings.TrimPrefix(scope, "user:")).Get(&row)
	} else {
		return ErrInvalid
	}
	if err != nil {
		return err
	}
	_, err = s.Exec(`INSERT INTO request_log_capture_quotas(scope, size_bytes) VALUES (?, ?) ON CONFLICT (scope) DO UPDATE SET size_bytes = EXCLUDED.size_bytes`, scope, row.SizeBytes)
	return err
}

// PurgeExpiredLogCaptures 供网关定时任务在 ctx 有效期内清理截至 now 到期的正文，limit 限定本批条数。
// 返回实际提交的删除数和错误。只回收正文及其占用，修复失败或事务取消时整体回滚，保留账单、诊断摘要和续聊历史。
func (db *DB) PurgeExpiredLogCaptures(ctx context.Context, now time.Time, limit int) (int, error) {
	if limit < 1 || limit > 10000 {
		return 0, ErrInvalid
	}
	count := 0
	err := db.captureTransaction(ctx, func(s *xorm.Session) error {
		var rows []struct {
			Deleted int    `xorm:"'deleted'"`
			Repair  string `xorm:"'repair'"`
		}
		// 写入也需要全局容量锁。直接按实际删除的字节聚合并批量扣减，避免在锁内逐用户往返数据库。
		// 无归属的全局记录仅计入总量。左连接保证没有异常计数时仍返回一行（包括空批次）。
		if err := s.SQL(`WITH expired AS (
			SELECT request_id FROM request_log_captures
			WHERE expires_at <= ? ORDER BY expires_at, request_id LIMIT ?
		), removed AS (
			DELETE FROM request_log_captures WHERE request_id IN (SELECT request_id FROM expired)
			RETURNING user_id, size_bytes
		), deltas AS (
			SELECT 'global' AS scope, SUM(size_bytes)::bigint AS released FROM removed HAVING COUNT(*) > 0
			UNION ALL
			SELECT 'user:' || user_id, SUM(size_bytes)::bigint FROM removed WHERE user_id <> '' GROUP BY user_id
		), adjusted AS (
			UPDATE request_log_capture_quotas q SET size_bytes = q.size_bytes - d.released
			FROM deltas d WHERE q.scope = d.scope AND q.size_bytes >= d.released
			RETURNING q.scope
		)
		SELECT n.deleted, COALESCE(m.scope, '') AS repair
		FROM (SELECT COUNT(*) AS deleted FROM removed) n
		LEFT JOIN (SELECT scope FROM deltas EXCEPT SELECT scope FROM adjusted) m ON TRUE`, now, limit).Find(&rows); err != nil {
			return err
		}
		// 同一条 SQL 的其他子查询仍使用删除前的快照，必须在下一条语句中重算缺失或不足的计数。
		for _, row := range rows {
			count = row.Deleted
			if row.Repair != "" {
				if err := reconcileCaptureQuota(s, row.Repair); err != nil {
					return fmt.Errorf("reconcile capture quota %s: %w", row.Repair, err)
				}
			}
		}
		return nil
	})
	if err != nil {
		return 0, mapErr(err)
	}
	return count, nil
}
