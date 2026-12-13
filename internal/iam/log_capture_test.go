package iam

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"xorm.io/xorm"
)

// TestLogCapturePreferencesAndExpiry 在隔离 PostgreSQL 中验证默认关闭、个人开关及到期清理。
// 测试只使用合成正文，确认到期后正文不可读取且未到期记录保留；私有 schema 在测试结束后清理。
func TestLogCapturePreferencesAndExpiry(t *testing.T) {
	db := testDB(t)
	ctx := context.Background()
	u, err := db.CreateUser(ctx, Actor{Kind: "system"}, UserInput{Email: "capture@example.test", Password: "password123"})
	if err != nil {
		t.Fatal(err)
	}
	if enabled, err := db.PersonalLogCaptureEnabled(ctx, u.ID); err != nil || enabled {
		t.Fatalf("默认应关闭: enabled=%v err=%v", enabled, err)
	}
	if err := db.SetPersonalLogCapture(ctx, u.ID, true); err != nil {
		t.Fatal(err)
	}
	if enabled, err := db.PersonalLogCaptureEnabled(ctx, u.ID); err != nil || !enabled {
		t.Fatalf("个人开关未生效: enabled=%v err=%v", enabled, err)
	}
	now := time.Now().UTC().Truncate(time.Second)
	capture := LogCapture{RequestID: "old", UserID: u.ID, Source: "personal", CreatedAt: now.Add(-31 * 24 * time.Hour), ExpiresAt: now.Add(-24 * time.Hour), Request: `{"body":{"messages":[{"content":"synthetic"}]}}`, Response: `{"text":"synthetic answer"}`}
	state, err := db.SaveLogCapture(ctx, capture, CaptureLimits{PerRequest: 4096, PerUser: 8192, Global: 16384}, now.Add(-32*24*time.Hour))
	if err != nil || state != "saved" {
		t.Fatalf("保存失败: state=%s err=%v", state, err)
	}
	capture.RequestID, capture.ExpiresAt = "new", now.Add(time.Hour)
	state, err = db.SaveLogCapture(ctx, capture, CaptureLimits{PerRequest: 4096, PerUser: 8192, Global: 16384}, now)
	if err != nil || state != "saved" {
		t.Fatalf("保存新正文失败: state=%s err=%v", state, err)
	}
	if _, err := db.GetLogCapture(ctx, "old", now); err != ErrNotFound {
		t.Fatalf("到期正文仍可读取: %v", err)
	}
	deleted, err := db.PurgeExpiredLogCaptures(ctx, now, 100)
	if err != nil || deleted != 1 {
		t.Fatalf("到期清理错误: count=%d err=%v", deleted, err)
	}
	if got, err := db.GetLogCapture(ctx, "new", now); err != nil || !strings.Contains(got.Request, "synthetic") {
		t.Fatalf("未到期正文丢失: %+v err=%v", got, err)
	}
	if err := db.SetPersonalLogCapture(ctx, u.ID, false); err != nil {
		t.Fatal(err)
	}
	if enabled, err := db.PersonalLogCaptureEnabled(ctx, u.ID); err != nil || enabled {
		t.Fatalf("关闭未生效: enabled=%v err=%v", enabled, err)
	}
}

// TestLogCaptureLimitsAreAtomic 并发写入合成正文，验证单条、个人和全局容量均不能超出上限。
// 前置独立 PostgreSQL；只检查结果与计数，测试结束自动删除 schema。
func TestLogCaptureLimitsAreAtomic(t *testing.T) {
	db := testDB(t)
	ctx := context.Background()
	now := time.Now().UTC()
	limits := CaptureLimits{PerRequest: 6, PerUser: 10, Global: 10}
	var wg sync.WaitGroup
	results := make(chan string, 8)
	for i := range 8 {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			c := LogCapture{RequestID: string(rune('a' + i)), UserID: "owner", Source: "personal", CreatedAt: now, ExpiresAt: now.Add(time.Hour), Request: "12345"}
			state, err := db.SaveLogCapture(ctx, c, limits, now)
			if err != nil {
				t.Error(err)
				return
			}
			results <- state
		}(i)
	}
	wg.Wait()
	close(results)
	saved := 0
	for state := range results {
		if state == "saved" {
			saved++
		} else if state != "capacity" {
			t.Fatalf("意外状态: %s", state)
		}
	}
	if saved != 2 {
		t.Fatalf("并发容量限制未生效: saved=%d", saved)
	}
	state, err := db.SaveLogCapture(ctx, LogCapture{RequestID: "large", UserID: "other", Source: "personal", CreatedAt: now, ExpiresAt: now.Add(time.Hour), Request: "1234567"}, limits, now)
	if err != nil || state != "too_large" {
		t.Fatalf("单条上限未生效: %s %v", state, err)
	}
	deleted, err := db.PurgeExpiredLogCaptures(ctx, now.Add(2*time.Hour), 100)
	if err != nil || deleted != 2 {
		t.Fatalf("清理后未释放容量: %d %v", deleted, err)
	}
	state, err = db.SaveLogCapture(ctx, LogCapture{RequestID: "after", UserID: "owner", Source: "personal", CreatedAt: now, ExpiresAt: now.Add(3 * time.Hour), Request: "12345"}, limits, now.Add(2*time.Hour))
	if err != nil || state != "saved" {
		t.Fatalf("清理后不能重新写入: %s %v", state, err)
	}
}

// TestLogCapturePostgresCompression 在隔离 PostgreSQL 写入可压缩的合成正文，验证实际存储压缩和无损读取。
// 同时确认容量仍按原始字节计算，避免压缩率变化导致配额失效；测试结束自动删除私有 schema。
func TestLogCapturePostgresCompression(t *testing.T) {
	db := testDB(t)
	now := time.Now().UTC()
	capture := LogCapture{
		RequestID: "compressed-capture", UserID: "owner", Source: "personal", CreatedAt: now, ExpiresAt: now.Add(time.Hour),
		Request:  `{"body":{"messages":[{"role":"user","content":"` + strings.Repeat("Synthetic input 文本🙂 ", 1024) + `"}]}}`,
		Response: `{"role":"assistant","content":"` + strings.Repeat("Synthetic output 文本🙂 ", 1024) + `"}`,
	}
	limits := CaptureLimits{PerRequest: 1 << 20, PerUser: 2 << 20, Global: 4 << 20}
	if state, err := db.SaveLogCapture(t.Context(), capture, limits, now); err != nil || state != "saved" {
		t.Fatalf("保存合成正文失败: state=%s err=%v", state, err)
	}
	stored, err := db.GetLogCapture(t.Context(), capture.RequestID, now)
	if err != nil || stored.Request != capture.Request || stored.Response != capture.Response {
		t.Fatalf("压缩正文读取不完整: err=%v", err)
	}
	var sizes struct {
		RequestBytes  int64 `xorm:"'request_bytes'"`
		ResponseBytes int64 `xorm:"'response_bytes'"`
	}
	ok, err := db.Engine.SQL(`SELECT pg_column_size(request_document) AS request_bytes, pg_column_size(response_document) AS response_bytes FROM request_log_captures WHERE request_id = ?`, capture.RequestID).Get(&sizes)
	if err != nil || !ok {
		t.Fatalf("读取正文实际存储大小失败: found=%v err=%v", ok, err)
	}
	t.Logf("合成正文存储大小: request=%d/%d response=%d/%d bytes", sizes.RequestBytes, len(capture.Request), sizes.ResponseBytes, len(capture.Response))
	if sizes.RequestBytes >= int64(len(capture.Request)) || sizes.ResponseBytes >= int64(len(capture.Response)) {
		t.Fatalf("可压缩正文未压缩: request=%d/%d response=%d/%d", sizes.RequestBytes, len(capture.Request), sizes.ResponseBytes, len(capture.Response))
	}
	if used, err := db.PersonalLogCaptureBytes(t.Context(), capture.UserID); err != nil || used != int64(len(capture.Request)+len(capture.Response)) {
		t.Fatalf("配额未按原始字节计量: used=%d err=%v", used, err)
	}
}

// TestRequestMessagesRestoresStoredBody 用合成 JSON 验证无重复存储时的兼容重建及非法输入。
// 纯内存测试，不触及真实请求和外部资源。
func TestRequestMessagesRestoresStoredBody(t *testing.T) {
	for _, tc := range []struct{ doc, want string }{
		{`{"body":{"messages":[{"role":"user","content":"Hello"}],"model":"test"}}`, `[{"role":"user","content":"Hello"}]`},
		{`{"body":{"input":"Hello"}}`, `{"input":"Hello"}`}, {`{"body":null}`, ""}, {`invalid`, ""},
	} {
		if got := requestMessages(tc.doc); got != tc.want {
			t.Fatalf("重建消息错误: got=%s want=%s", got, tc.want)
		}
	}
}

// TestCaptureCleanupRepairsQuotaMismatch 在隔离数据库模拟占用计数损坏，验证过期清理和占用修复能继续。
// 测试只写入合成内容，核对未到期正文与个人/全局计数；私有 schema 自动清理。
func TestCaptureCleanupRepairsQuotaMismatch(t *testing.T) {
	db := testDB(t)
	now := time.Now().UTC()
	limits := CaptureLimits{PerRequest: 1024, PerUser: 2048, Global: 4096}
	for _, item := range []struct {
		id      string
		expires time.Time
	}{{"expired", now.Add(time.Hour)}, {"active", now.Add(3 * time.Hour)}} {
		state, err := db.SaveLogCapture(t.Context(), LogCapture{RequestID: item.id, UserID: "owner", Source: "personal", CreatedAt: now, ExpiresAt: item.expires, Request: "synthetic"}, limits, now)
		if err != nil || state != "saved" {
			t.Fatalf("前置正文写入失败: %s %v", state, err)
		}
	}
	if _, err := db.Engine.Exec(`UPDATE request_log_capture_quotas SET size_bytes = 0 WHERE scope IN ('global', 'user:owner')`); err != nil {
		t.Fatal(err)
	}
	if count, err := db.PurgeExpiredLogCaptures(t.Context(), now.Add(2*time.Hour), 100); err != nil || count != 1 {
		t.Fatalf("计数异常阻塞过期清理: count=%d err=%v", count, err)
	}
	if _, err := db.GetLogCapture(t.Context(), "expired", now); err != ErrNotFound {
		t.Fatalf("过期正文仍未删除: %v", err)
	}
	if got, err := db.GetLogCapture(t.Context(), "active", now); err != nil || got.Request != "synthetic" {
		t.Fatalf("未过期正文丢失: %+v %v", got, err)
	}
	for _, scope := range []string{"global", "user:owner"} {
		var row struct {
			SizeBytes int64 `xorm:"'size_bytes'"`
		}
		if ok, err := db.Engine.SQL(`SELECT size_bytes FROM request_log_capture_quotas WHERE scope = ?`, scope).Get(&row); err != nil || !ok || row.SizeBytes != int64(len("synthetic")) {
			t.Fatalf("占用计数未修复 scope=%s row=%+v err=%v", scope, row, err)
		}
	}
	session := db.Engine.NewSession()
	defer session.Close()
	if err := reconcileCaptureQuota(session, "unknown"); err != ErrInvalid {
		t.Fatalf("非法占用范围未拒绝: %v", err)
	}
}

// TestCaptureCleanupRollsBackWhenRepairFails 验证计数修复遇数据库错误时仍回滚正文删除。
// 在隔离库注入仅供测试的约束，确认未清理记录仍可读取；测试结束自动删除 schema。
func TestCaptureCleanupRollsBackWhenRepairFails(t *testing.T) {
	db := testDB(t)
	now := time.Now().UTC()
	limits := CaptureLimits{PerRequest: 1024, PerUser: 2048, Global: 4096}
	for _, item := range []struct {
		id      string
		expires time.Time
	}{{"expired", now.Add(time.Hour)}, {"active", now.Add(3 * time.Hour)}} {
		state, err := db.SaveLogCapture(t.Context(), LogCapture{RequestID: item.id, UserID: "owner", Source: "personal", CreatedAt: now, ExpiresAt: item.expires, Request: "synthetic"}, limits, now)
		if err != nil || state != "saved" {
			t.Fatalf("前置正文写入失败: %s %v", state, err)
		}
	}
	if _, err := db.Engine.Exec(`UPDATE request_log_capture_quotas SET size_bytes = 0 WHERE scope = 'user:owner'`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Engine.Exec(`ALTER TABLE request_log_capture_quotas ADD CONSTRAINT reject_quota_repair CHECK (scope <> 'user:owner' OR size_bytes = 0)`); err != nil {
		t.Fatal(err)
	}
	if count, err := db.PurgeExpiredLogCaptures(t.Context(), now.Add(2*time.Hour), 100); err == nil || count != 0 {
		t.Fatalf("修复失败被当成清理成功: count=%d err=%v", count, err)
	}
	if got, err := db.GetLogCapture(t.Context(), "expired", now); err != nil || got.Request != "synthetic" {
		t.Fatalf("修复失败未回滚正文删除: %+v %v", got, err)
	}
}

// TestCaptureCleanupBatchScopes 使用 t 的独立 PostgreSQL 验证同一批内的重复用户、匿名正文、缺失计数和分页边界。
// 检查释放字节、空批重试和非法上限，确保未到期正文仍占用容量。testDB 在退出时回收 schema。
func TestCaptureCleanupBatchScopes(t *testing.T) {
	db := testDB(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	limits := CaptureLimits{PerRequest: 64, PerUser: 128, Global: 256}
	for _, item := range []struct {
		id, owner, body string
		ttl             time.Duration
	}{
		{"a", "owner", "abc", time.Hour},
		{"b", "owner", "defgh", time.Hour},
		{"c", "", "abc", time.Hour},
		{"d", "other", "de", time.Hour},
		{"e", "owner", "f", time.Hour},
		{"f", "other", "active", 2 * time.Hour},
	} {
		state, err := db.SaveLogCapture(ctx, LogCapture{RequestID: item.id, UserID: item.owner, Source: "global", CreatedAt: now, ExpiresAt: now.Add(item.ttl), Request: item.body}, limits, now)
		if err != nil || state != "saved" {
			t.Fatalf("准备正文 %s 失败，状态 %s，错误 %v", item.id, state, err)
		}
	}
	if _, err := db.Engine.Exec("DELETE FROM request_log_capture_quotas WHERE scope = 'user:other'"); err != nil {
		t.Fatal(err)
	}
	for _, limit := range []int{0, 10001} {
		if n, err := db.PurgeExpiredLogCaptures(ctx, now.Add(time.Hour), limit); err != ErrInvalid || n != 0 {
			t.Fatalf("非法批次 %d 未被拒绝，已删 %d，错误 %v", limit, n, err)
		}
	}
	s := db.Engine.NewSession()
	defer s.Close()
	for _, step := range []struct {
		deleted   int
		remaining int64
	}{{4, 1}, {1, 0}, {0, 0}} {
		n, err := db.PurgeExpiredLogCaptures(ctx, now.Add(time.Hour), 4)
		if err != nil || n != step.deleted {
			t.Fatalf("批次预期删除 %d，实际 %d，错误 %v", step.deleted, n, err)
		}
		for scope, want := range map[string]int64{"global": 6 + step.remaining, "user:owner": step.remaining, "user:other": 6} {
			if got, err := captureQuota(s, scope); err != nil || got != want {
				t.Fatalf("批次删除 %d 后 %s 占用错误，预期 %d，实际 %d，错误 %v", n, scope, want, got, err)
			}
		}
	}
	if found, err := s.SQL("SELECT scope FROM request_log_capture_quotas WHERE scope = 'user:'").Exist(); err != nil || found {
		t.Fatalf("匿名正文不应生成个人计数，存在 %t，错误 %v", found, err)
	}
}

// TestCaptureCleanupConcurrentWriters 使用独立 PostgreSQL 同时发起两次清理和一次新写入。
// 参数 t 提供上下文及自动回收的 schema。总删除数须为一，新写入的个人及全局容量须与正文相符。
func TestCaptureCleanupConcurrentWriters(t *testing.T) {
	db := testDB(t)
	ctx := t.Context()
	now := time.Now().UTC().Truncate(time.Second)
	limits := CaptureLimits{PerRequest: 64, PerUser: 128, Global: 256}
	old := LogCapture{RequestID: "old", UserID: "owner", Source: "personal", CreatedAt: now, ExpiresAt: now.Add(time.Hour), Request: "old"}
	if state, err := db.SaveLogCapture(ctx, old, limits, now); err != nil || state != "saved" {
		t.Fatalf("前置正文写入失败 %s %v", state, err)
	}
	var wg sync.WaitGroup
	var counts [2]int
	for i := range counts {
		wg.Go(func() {
			n, err := db.PurgeExpiredLogCaptures(ctx, now.Add(time.Hour), 500)
			if err != nil {
				t.Errorf("并发清理失败 %v", err)
			}
			counts[i] = n
		})
	}
	fresh := old
	fresh.RequestID, fresh.ExpiresAt, fresh.Request = "new", now.Add(2*time.Hour), "current"
	state, err := db.SaveLogCapture(ctx, fresh, limits, now)
	wg.Wait()
	if state != "saved" || err != nil || counts[0]+counts[1] != 1 {
		t.Fatalf("并发新写入或清理失败 %s %v，清理数 %v", state, err, counts)
	}
	s := db.Engine.NewSession()
	defer s.Close()
	for _, scope := range []string{"global", "user:owner"} {
		if got, err := captureQuota(s, scope); err != nil || got != int64(len(fresh.Request)) {
			t.Fatalf("并发清理后 %s 占用错误 %d %v", scope, got, err)
		}
	}
}

// captureQuota 为保存和清理测试独立读取 scope 的实际字节数。s 属于测试调用方，缺少记录返回零，读取失败返回错误。
func captureQuota(s *xorm.Session, scope string) (int64, error) {
	var row struct {
		SizeBytes int64 `xorm:"'size_bytes'"`
	}
	_, err := s.SQL(`SELECT size_bytes FROM request_log_capture_quotas WHERE scope = ?`, scope).Get(&row)
	return row.SizeBytes, err
}

// TestCaptureQuotaWriteRollback 用 t 提供的独立 PostgreSQL 在写入计数时跳过个人行。
// 验证正文与计数一起回滚、重试仅占用一次、个人已满不影响匿名全局记录。夹具自动清理触发器及测试数据。
func TestCaptureQuotaWriteRollback(t *testing.T) {
	db := testDB(t)
	ctx := t.Context()
	now := time.Now().UTC()
	limits := CaptureLimits{PerRequest: 8, PerUser: 5, Global: 10}
	c := LogCapture{RequestID: "record-1", UserID: "owner", Source: "personal", CreatedAt: now, ExpiresAt: now.Add(time.Hour), Request: "hello"}
	for _, stmt := range []string{
		`CREATE FUNCTION omit_personal_counter() RETURNS trigger AS $$ BEGIN IF NEW.scope = 'user:owner' THEN RETURN NULL; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`,
		`CREATE TRIGGER omit_counter BEFORE INSERT ON request_log_capture_quotas FOR EACH ROW EXECUTE FUNCTION omit_personal_counter()`,
	} {
		if _, err := db.Engine.Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.SaveLogCapture(ctx, c, limits, now); err == nil {
		t.Fatal("个人计数未写入仍报告保存成功")
	}
	if _, err := db.GetLogCapture(ctx, c.RequestID, now); err != ErrNotFound {
		t.Fatalf("回滚遗留正文: %v", err)
	}
	s := db.Engine.NewSession()
	defer s.Close()
	if n, err := captureQuota(s, "global"); err != nil || n != 0 {
		t.Fatalf("计数未回滚: %d %v", n, err)
	}
	if _, err := db.Engine.Exec(`DROP TRIGGER omit_counter ON request_log_capture_quotas`); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ id, user, source, want string }{
		{"record-1", "owner", "personal", "saved"},
		{"record-1", "owner", "personal", "duplicate"},
		{"record-2", "owner", "global", "capacity"},
		{"record-3", "", "global", "saved"},
		{"record-4", "", "global", "capacity"},
	} {
		c.RequestID, c.UserID, c.Source = tc.id, tc.user, tc.source
		if state, err := db.SaveLogCapture(ctx, c, limits, now); state != tc.want || err != nil {
			t.Fatalf("%s 正文状态预期 %s，实际 %s，错误 %v", tc.id, tc.want, state, err)
		}
	}
	for scope, want := range map[string]int64{"global": 10, "user:owner": 5, "user:": 0} {
		if n, err := captureQuota(s, scope); err != nil || n != want {
			t.Fatalf("%s 占用预期 %d 实际 %d 错误 %v", scope, want, n, err)
		}
	}
}

// TestCaptureBatchResults 按 t 提供的私有数据库验证本批内重复、不同用户的配额、边界输入与过期。
// 预期每条状态均与输入位置对应，拒收不占容量，取消和过大批次不访问数据库。退出时清理 schema。
func TestCaptureBatchResults(t *testing.T) {
	db := testDB(t)
	ctx := t.Context()
	now := time.Now().UTC()
	limits := CaptureLimits{PerRequest: 5, PerUser: 5, Global: 10}
	a := LogCapture{RequestID: "batch-1", UserID: "alice", Source: "personal", Request: "hello", CreatedAt: now, ExpiresAt: now.Add(time.Hour)}
	big, expired, full, other, blocked := a, a, a, a, a
	big.RequestID, big.Request = "batch-big", "hello!"
	expired.RequestID, expired.ExpiresAt = "batch-old", now
	full.RequestID = "batch-full"
	other.RequestID, other.UserID = "batch-other", "bob"
	blocked.RequestID, blocked.UserID = "batch-global", "cathy"
	rows := []LogCapture{a, a, {}, expired, big, full, other, blocked}
	out := db.SaveLogCaptures(ctx, rows, limits, now)
	if len(out) != len(rows) {
		t.Fatalf("结果数量与输入不符 %d", len(out))
	}
	for i, want := range []string{"saved", "duplicate", "", "expired", "too_large", "capacity", "saved", "capacity"} {
		var wantErr error
		if i == 2 {
			wantErr = ErrInvalid
		}
		if out[i].State != want || out[i].Err != wantErr {
			t.Fatalf("第 %d 条预期 %s %v，实际 %+v", i, want, wantErr, out[i])
		}
	}
	for user, want := range map[string]int64{"alice": 5, "bob": 5, "cathy": 0} {
		if got, err := db.PersonalLogCaptureBytes(ctx, user); err != nil || got != want {
			t.Fatalf("%s 计数预期 %d 实际 %d，错误 %v", user, want, got, err)
		}
	}
	// 无连接池的空实例只允许触发本地校验，任何访问数据库的行为都会使测试失败。
	offline := &DB{}
	if len(offline.SaveLogCaptures(ctx, nil, limits, now)) != 0 {
		t.Fatal("空输入出现持久化结果")
	}
	if got := offline.SaveLogCaptures(ctx, make([]LogCapture, MaxCaptureBatch+1), limits, now); len(got) != MaxCaptureBatch+1 || got[0].Err != ErrInvalid {
		t.Fatalf("超长批次未被拒绝: %+v", got)
	}
	if state, err := offline.SaveLogCapture(ctx, expired, limits, now); state != "expired" || err != nil {
		t.Fatalf("已过期不应借连接: %s %v", state, err)
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	if got := offline.SaveLogCaptures(cancelled, rows, limits, now); len(got) != len(rows) || got[0].Err != context.Canceled {
		t.Fatalf("已取消的批次未拒绝: %+v", got)
	}
}

// TestCaptureBatchIsolatesFailedRow 在 t 提供的 PostgreSQL schema 注入单条写入异常。
// 失败行前后的合法请求应各保存一次，失败行无正文和占额。测试退出自动回收约束及数据。
func TestCaptureBatchIsolatesFailedRow(t *testing.T) {
	db := testDB(t)
	ctx := t.Context()
	now := time.Now().UTC()
	if _, err := db.Engine.Exec(`ALTER TABLE request_log_captures ADD CONSTRAINT one_bad_capture CHECK (request_id <> 'blocked')`); err != nil {
		t.Fatal(err)
	}
	var rows []LogCapture
	for _, id := range []string{"before", "blocked", "after"} {
		rows = append(rows, LogCapture{RequestID: id, UserID: "owner", Source: "personal", Request: "example", CreatedAt: now, ExpiresAt: now.Add(time.Hour)})
	}
	out := db.SaveLogCaptures(ctx, rows, CaptureLimits{PerRequest: 20, PerUser: 40, Global: 80}, now)
	if len(out) != 3 || out[0].State != "saved" || out[0].Err != nil || out[1].Err == nil || out[1].State != "" || out[2].State != "saved" || out[2].Err != nil {
		t.Fatalf("坏记录不应影响其他请求: %+v", out)
	}
	if _, err := db.GetLogCapture(ctx, "blocked", now); err != ErrNotFound {
		t.Fatalf("失败正文被保存: %v", err)
	}
	if n, err := db.PersonalLogCaptureBytes(ctx, "owner"); err != nil || n != 14 {
		t.Fatalf("回滚并隔离后应只计 14 字节: %d %v", n, err)
	}
}

// TestCaptureBatchCommitFailure 以 t 的隔离 PostgreSQL 延迟触发器在提交时拒绝正文。
// 会话内第二条曾命中重复，整批回滚后两条都必须返回错误且不能单条重试。夹具清理触发器、序列和数据。
func TestCaptureBatchCommitFailure(t *testing.T) {
	db := testDB(t)
	now := time.Now().UTC()
	for _, sql := range []string{
		`CREATE SEQUENCE capture_commit_attempt`,
		`CREATE FUNCTION reject_capture_commit() RETURNS trigger AS $$ BEGIN PERFORM nextval('capture_commit_attempt'); RAISE EXCEPTION 'synthetic commit failure'; END; $$ LANGUAGE plpgsql`,
		`CREATE CONSTRAINT TRIGGER reject_commit AFTER INSERT ON request_log_captures DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_capture_commit()`,
	} {
		if _, err := db.Engine.Exec(sql); err != nil {
			t.Fatal(err)
		}
	}
	c := LogCapture{RequestID: "failed-commit", UserID: "owner", Source: "personal", CreatedAt: now, ExpiresAt: now.Add(time.Hour), Request: "example"}
	expired := c
	expired.ExpiresAt = now
	out := db.SaveLogCaptures(t.Context(), []LogCapture{c, c, expired}, CaptureLimits{PerRequest: 20, PerUser: 40, Global: 80}, now)
	if len(out) != 3 || out[0].State != "" || out[1].State != "" || out[0].Err == nil || out[1].Err == nil || out[2].State != "expired" || out[2].Err != nil {
		t.Fatalf("提交失败时不能确认写入或同批判重，也不能覆盖本地过期判定: %+v", out)
	}
	var attempts int64
	if _, err := db.Engine.SQL(`SELECT last_value FROM capture_commit_attempt`).Get(&attempts); err != nil || attempts != 1 {
		t.Fatalf("提交失败不能逐条重试，实际尝试 %d 次，错误 %v", attempts, err)
	}
	if _, err := db.GetLogCapture(t.Context(), c.RequestID, now); err != ErrNotFound {
		t.Fatalf("提交失败遗留正文: %v", err)
	}
	if n, err := db.PersonalLogCaptureBytes(t.Context(), c.UserID); err != nil || n != 0 {
		t.Fatalf("提交失败遗留容量: %d %v", n, err)
	}
}
