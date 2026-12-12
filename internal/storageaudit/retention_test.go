package storageaudit

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"
)

// TestRetentionBoundaries 在 t 管理的私有 PostgreSQL 中固定跨夏令时观察点，核对到期等号、
// 720 小时边界、未知计数、异常时间与两种来源；只读查询不得泄露原始信息，测试自动删库。
func TestRetentionBoundaries(t *testing.T) {
	db := fixture(t)
	ctx := t.Context()
	empty, err := CaptureRetention(ctx, db)
	if err != nil || empty.Personal != (RetentionGroup{}) || empty.Global != (RetentionGroup{}) || empty.AllSourcesCounter != nil || empty.At.IsZero() {
		t.Fatalf("空库不应出现采集或虚构计数：%+v，错误 %v", empty, err)
	}
	at := time.Date(2026, 3, 15, 12, 0, 0, 0, time.UTC)
	_, err = db.ExecContext(ctx, `INSERT INTO request_log_captures
		(request_id, user_id, source, request_document, created_at, expires_at, size_bytes)
		VALUES ('private-id','private-user','personal','private-body',$1::timestamptz-interval '720 hours',$1,12),
		('private-stale','','personal','private-body',$1::timestamptz-interval '721 hours',$1::timestamptz-interval '1 hour',12),
		('private-long','','global','private-body',$1::timestamptz-interval '800 hours',$1::timestamptz+interval '1 hour',12),
		('private-future','','global','private-body',$1::timestamptz+interval '1 hour',$1::timestamptz+interval '3 hours',12),
		('private-invalid','','global','private-body',$1,$1,12)`, at)
	if err != nil {
		t.Fatal(err)
	}
	tx, err := beginRead(ctx, db)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, "SET LOCAL TIME ZONE 'America/New_York'"); err != nil {
		t.Fatal(err)
	}
	report := RetentionReport{At: at}
	if err = readRetention(ctx, tx, &report); err != nil {
		t.Fatal(err)
	}
	wantPersonal := RetentionGroup{Records: 2, Bytes: 24, Expired: 2, ExpiredBytes: 24, StoredOver30Days: 1}
	wantGlobal := RetentionGroup{Records: 3, Bytes: 36, Expired: 1, ExpiredBytes: 12, StoredOver30Days: 1, TermOver30Days: 1, InvalidTimes: 2}
	if report.Personal != wantPersonal || report.Global != wantGlobal {
		t.Fatalf("观察边界或来源归属错误：%+v", report)
	}
	data, err := json.Marshal(report)
	if err != nil || strings.Contains(string(data), "private-") {
		t.Fatalf("只读报告不应携带标识与正文，编码错误 %v", err)
	}
}

// TestRetentionIncomplete 在 t 的独立 schema 依次注入取消、缺表和非法来源，验证运维命令不会输出半份报告。
// 使用真实表与独立连接，结束后自动删除整个 schema，不改变共享实例表结构。
func TestRetentionIncomplete(t *testing.T) {
	db := fixture(t)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if r, err := CaptureRetention(ctx, db); err == nil || r != nil {
		t.Fatalf("取消后仍返回报告：%+v，错误 %v", r, err)
	}
	for _, stmt := range []string{
		`ALTER TABLE request_log_captures DROP CONSTRAINT request_log_captures_source_check;
		 INSERT INTO request_log_captures(request_id,source,created_at,expires_at,size_bytes) VALUES ('invalid','private-unexpected',now(),now(),1)`,
		`DROP TABLE request_log_captures`,
		`DROP TABLE request_log_capture_quotas`,
	} {
		if _, err := db.ExecContext(t.Context(), stmt); err != nil {
			t.Fatal(err)
		}
		if r, err := CaptureRetention(t.Context(), db); err == nil || r != nil || strings.Contains(err.Error(), "private-unexpected") {
			t.Fatalf("异常来源或缺表时不应返回报告或泄露原值：%+v，错误 %v", r, err)
		}
	}
}
