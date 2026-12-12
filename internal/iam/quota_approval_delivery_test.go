package iam

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"testing"
	"time"
)

// quotaDeliveryFixture 将合成安全通知写入隔离 outbox，供投递边界测试，不调用审批或外部通知服务。
// f 的 PostgreSQL schema 在测试结束清理；id 决定事件唯一键，payload 可用于注入损坏事实。
func quotaDeliveryFixture(t *testing.T, f *monthlyFixture, id, user, payload string) {
	t.Helper()
	if payload == "" {
		data, _ := json.Marshal(quotaApprovalDeliveryData{OrganizationID: f.org.ID, RequestID: "test-request", Event: "pending", Status: "pending"})
		payload = string(data)
	}
	_, err := f.db.Engine.Exec(`INSERT INTO quota_approval_outbox(id,organization_id,request_id,recipient_id,event_key,data,created_at,retry_at) VALUES(?,?,?,?,?,?::jsonb,?,?)`, id, f.org.ID, "test-request", user, id, payload, time.Now().UTC(), time.Now().UTC().Add(-time.Minute))
	if err != nil {
		t.Fatal("通知夹具写入失败", err)
	}
}

// TestQuotaApprovalNotificationData 验证消息只含安全定位信息、事件和状态，拒绝额外正文及错误资源；纯函数无需清理。
func TestQuotaApprovalNotificationData(t *testing.T) {
	row := quotaApprovalDelivery{OrganizationID: "org", RequestID: "req", DataRaw: `{"organization_id":"org","request_id":"req","event":"pending","status":"pending"}`}
	if _, err := quotaApprovalNotificationData(row); err != nil {
		t.Fatal("安全消息被拒绝", err)
	}
	for _, body := range []string{`{}`, `null`, `{"organization_id":"other","request_id":"req","event":"pending","status":"pending"}`, `{"organization_id":"org","request_id":"req","event":"other","status":"pending"}`, `{"organization_id":"org","request_id":"req","event":"pending","status":"unknown"}`, `{"organization_id":"org","request_id":"req","event":"pending","status":"pending","reason":"private"}`} {
		copy := row
		copy.DataRaw = body
		if _, err := quotaApprovalNotificationData(copy); err == nil {
			t.Fatal("不安全消息未拒绝", body)
		}
	}
}

// TestQuotaApprovalNotificationDelivery 验证单连接池、多实例并发、重启重放幂等和跨用户隔离；隔离schema自动清理。
func TestQuotaApprovalNotificationDelivery(t *testing.T) {
	f := newMonthlyFixture(t)
	f.db.Engine.DB().DB.SetMaxOpenConns(1)
	quotaDeliveryFixture(t, f, "concurrent", f.alice.ID, "")
	var wg sync.WaitGroup
	errs := make(chan error, 3)
	for range 3 {
		wg.Add(1)
		go func() { defer wg.Done(); errs <- f.db.ScanQuotaApprovalNotifications(t.Context()) }()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal("并发通知失败", err)
		}
	}
	quotaDeliveryFixture(t, f, "concurrent", f.alice.ID, "")
	if err := f.db.DispatchQuotaApprovalNotifications(t.Context(), f.org.ID, "test-request"); err != nil {
		t.Fatal("重放失败", err)
	}
	rows, n, err := f.db.ListNotifications(t.Context(), f.alice.ID, 100, 0)
	if err != nil || n != 1 || len(rows) != 1 || rows[0].Type != "quota_approval" {
		t.Fatalf("重复发信或通知遗漏: %d %+v %v", n, rows, err)
	}
	if _, n, err := f.db.ListNotifications(t.Context(), f.bob.ID, 100, 0); err != nil || n != 0 {
		t.Fatal("其他用户收到申请提醒", n, err)
	}
	if strings.Contains(string(rows[0].Data), "reason") || strings.Contains(string(rows[0].Data), "target_budget") {
		t.Fatal("通知泄露敏感申请详情")
	}
	var remaining int64
	_, err = f.db.Engine.SQL(`SELECT count(*) FROM quota_approval_outbox`).Get(&remaining)
	if err != nil || remaining != 0 {
		t.Fatal("已投递事实未回收", remaining, err)
	}
	if err := f.db.DispatchQuotaApprovalNotifications(t.Context(), "", "req"); err != ErrInvalid {
		t.Fatal("空组织触发全局扫描")
	}
}

// TestQuotaApprovalNotificationFailureRecovery 验证消息表临时失败保留outbox，事务回滚无半条消息，恢复后只发一次。
// 故障只作用于测试schema内的触发器；隔离schema清理触发器、用户、消息与待投递记录。
func TestQuotaApprovalNotificationFailureRecovery(t *testing.T) {
	f := newMonthlyFixture(t)
	quotaDeliveryFixture(t, f, "recover", f.alice.ID, "")
	for _, sql := range []string{
		`CREATE FUNCTION reject_quota_notification() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic notification failure'; END $$`,
		`CREATE TRIGGER reject_quota_notification BEFORE INSERT ON user_notifications FOR EACH ROW EXECUTE FUNCTION reject_quota_notification()`,
	} {
		if _, err := f.db.Engine.Exec(sql); err != nil {
			t.Fatal(err)
		}
	}
	if err := f.db.ScanQuotaApprovalNotifications(t.Context()); err == nil {
		t.Fatal("通知失败被吞掉")
	}
	var attempts int
	if _, err := f.db.Engine.SQL(`SELECT attempts FROM quota_approval_outbox WHERE id='recover'`).Get(&attempts); err != nil || attempts != 1 {
		t.Fatal("失败未保留重试事实", attempts, err)
	}
	if _, n, err := f.db.ListNotifications(t.Context(), f.alice.ID, 100, 0); err != nil || n != 0 {
		t.Fatal("失败产生半条消息", n, err)
	}
	if _, err := f.db.Engine.Exec(`DROP TRIGGER reject_quota_notification ON user_notifications`); err != nil {
		t.Fatal(err)
	}
	if err := f.db.ScanQuotaApprovalNotifications(t.Context()); err != nil {
		t.Fatal(err)
	}
	if _, n, _ := f.db.ListNotifications(t.Context(), f.alice.ID, 100, 0); n != 0 {
		t.Fatal("退避期内重复投递")
	}
	if _, err := f.db.Engine.Exec(`UPDATE quota_approval_outbox SET retry_at=?`, time.Now().Add(-time.Minute)); err != nil {
		t.Fatal(err)
	}
	if err := f.db.ScanQuotaApprovalNotifications(t.Context()); err != nil {
		t.Fatal("恢复后未补发", err)
	}
	if _, n, err := f.db.ListNotifications(t.Context(), f.alice.ID, 100, 0); err != nil || n != 1 {
		t.Fatal("恢复后消息数量错误", n, err)
	}
}

// TestQuotaApprovalNotificationBadHeadAndInactive 验证坏数据退避不阻塞有效通知，已离开组织或停用的收件人不再收信。
// 所有数据为隔离夹具；取消上下文返回真实错误，未清除未投递证据。
func TestQuotaApprovalNotificationBadHeadAndInactive(t *testing.T) {
	f := newMonthlyFixture(t)
	quotaDeliveryFixture(t, f, "bad", f.alice.ID, `{"reason":"private"}`)
	quotaDeliveryFixture(t, f, "good", f.alice.ID, "")
	quotaDeliveryFixture(t, f, "foreign", f.outsider.ID, "")
	quotaDeliveryFixture(t, f, "inactive", f.bob.ID, "")
	if _, err := f.db.Engine.Exec(`UPDATE users SET status='disabled' WHERE id=?`, f.bob.ID); err != nil {
		t.Fatal(err)
	}
	if err := f.db.ScanQuotaApprovalNotifications(t.Context()); err == nil {
		t.Fatal("坏事实未报告")
	}
	if _, n, err := f.db.ListNotifications(t.Context(), f.alice.ID, 100, 0); err != nil || n != 1 {
		t.Fatal("坏队头阻塞有效提醒", n, err)
	}
	for _, id := range []string{f.outsider.ID, f.bob.ID} {
		if _, n, err := f.db.ListNotifications(t.Context(), id, 100, 0); err != nil || n != 0 {
			t.Fatal("失效收件人仍收到提醒", n, err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := f.db.ScanQuotaApprovalNotifications(ctx); err == nil {
		t.Fatal("取消上下文未返回失败")
	}
}

// TestQuotaApprovalNotificationRetryFairness 验证100条持续失败旧事件不能饿死下一批健康通知。
// 前置隔离PostgreSQL及可控时钟，按后台60秒节奏模拟两轮；保留坏事件且正常消息送达，schema自动清理。
func TestQuotaApprovalNotificationRetryFairness(t *testing.T) {
	f := newMonthlyFixture(t)
	now := time.Now().UTC()
	f.db.SetBudgetCycleClock(func() time.Time { return now })
	if _, err := f.db.Engine.Exec(`INSERT INTO quota_approval_outbox(id,organization_id,request_id,recipient_id,event_key,data,created_at,retry_at)
		SELECT 'bad-'||n,?,'test-request',?,'bad-'||n,'{}'::jsonb,?,? FROM generate_series(1,100) n`, f.org.ID, f.alice.ID, now.Add(-time.Hour), now.Add(-time.Hour)); err != nil {
		t.Fatal("失败批次夹具写入失败", err)
	}
	quotaDeliveryFixture(t, f, "healthy-next-batch", f.alice.ID, "")
	if err := f.db.ScanQuotaApprovalNotifications(t.Context()); err == nil {
		t.Fatal("损坏旧批次没有报告失败")
	}
	if _, n, err := f.db.ListNotifications(t.Context(), f.alice.ID, 100, 0); err != nil || n != 0 {
		t.Fatal("首轮批次边界不符合预期", n, err)
	}
	now = now.Add(time.Minute)
	if err := f.db.ScanQuotaApprovalNotifications(t.Context()); err == nil {
		t.Fatal("尚未恢复的旧事件不应被当作已修复")
	}
	if _, n, err := f.db.ListNotifications(t.Context(), f.alice.ID, 100, 0); err != nil || n != 1 {
		t.Fatal("持续失败的旧批次饿死了健康通知", n, err)
	}
	var retained int64
	if _, err := f.db.Engine.SQL(`SELECT count(*) FROM quota_approval_outbox`).Get(&retained); err != nil || retained != 100 {
		t.Fatal("未解决的失败证据被误删", retained, err)
	}
}

// TestQuotaApprovalNotificationRevocation 在隔离库投递真实消息，核对退出团队、跨组织、团队或组织停用及授权恢复。
// 参数 t 提供夹具与清理。撤权期间列表、总数和未读数须同步隐藏，旧 ID 不能标记已读；恢复后仍是同一条未读记录。
func TestQuotaApprovalNotificationRevocation(t *testing.T) {
	f := newMonthlyFixture(t)
	db, ctx := f.db, t.Context()
	quotaDeliveryFixture(t, f, "notify-member", f.alice.ID, "")
	quotaDeliveryFixture(t, f, "notify-admin", f.admin.ID, "")
	if err := db.ScanQuotaApprovalNotifications(ctx); err != nil {
		t.Fatal(err)
	}
	// notice 只读取本次隔离的合法收件人消息，返回 ID 供后续越权更新检查，其他资源由夹具清理。
	notice := func(user string) string {
		t.Helper()
		rows, total, err := db.ListNotificationsByType(ctx, user, "quota_approval", 5, 0)
		if err != nil || total != 1 || len(rows) != 1 || rows[0].Read {
			t.Fatalf("合法收件人的原始未读消息不可见：%d，%v，%v", total, rows, err)
		}
		return rows[0].ID
	}
	aliceID, adminID := notice(f.alice.ID), notice(f.admin.ID)
	// hidden 验证指定账号对失效消息不再有读写能力。参数为收件人和已知 ID，不删除消息。
	hidden := func(user, id string) {
		t.Helper()
		for _, kind := range []string{"", "quota_approval"} {
			if rows, n, err := db.ListNotificationsByType(ctx, user, kind, 10, 0); err != nil || len(rows) != 0 || n != 0 {
				t.Fatalf("已失效审批消息仍可见，类型 %q，数量 %d，错误 %v", kind, n, err)
			}
		}
		if n, err := db.UnreadNotifications(ctx, user); err != nil || n != 0 {
			t.Fatalf("撤权后仍有未读数 %d，错误 %v", n, err)
		}
		if err := db.ReadNotification(ctx, user, id); err != ErrNotFound {
			t.Fatalf("撤权后凭旧 ID 仍能修改已读状态，返回 %v", err)
		}
	}
	if err := db.RemoveMember(ctx, f.admin, f.team.ID, f.alice.ID); err != nil {
		t.Fatal(err)
	}
	hidden(f.alice.ID, aliceID)
	if _, err := db.AddMember(ctx, f.admin, f.foreign.ID, f.alice.Email, TeamMember); err != nil {
		t.Fatal(err)
	}
	hidden(f.alice.ID, aliceID)
	if err := db.RemoveMember(ctx, f.admin, f.foreign.ID, f.alice.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := db.AddMember(ctx, f.admin, f.team.ID, f.alice.Email, TeamMember); err != nil {
		t.Fatal(err)
	}
	if got := notice(f.alice.ID); got != aliceID {
		t.Fatal("重新加入后旧消息被复制或替代")
	}
	if _, err := db.Engine.Exec("UPDATE teams SET status='blocked' WHERE id=?", f.team.ID); err != nil {
		t.Fatal(err)
	}
	hidden(f.alice.ID, aliceID)
	if got := notice(f.admin.ID); got != adminID {
		t.Fatal("停用团队不应隐藏组织中平台管理员自己的消息")
	}
	if _, err := db.Engine.Exec("UPDATE teams SET status='active' WHERE id=?", f.team.ID); err != nil {
		t.Fatal(err)
	}
	status := StatusBlocked
	if _, err := db.UpdateOrg(ctx, f.admin, f.org.ID, OrgUpdate{Status: &status}); err != nil {
		t.Fatal(err)
	}
	hidden(f.alice.ID, aliceID)
	hidden(f.admin.ID, adminID)
	status = StatusActive
	if _, err := db.UpdateOrg(ctx, f.admin, f.org.ID, OrgUpdate{Status: &status}); err != nil {
		t.Fatal(err)
	}
	if notice(f.alice.ID) != aliceID || notice(f.admin.ID) != adminID {
		t.Fatal("组织恢复后未保留原消息")
	}
	for range 2 {
		if err := db.ReadNotification(ctx, f.alice.ID, aliceID); err != nil {
			t.Fatal(err)
		}
	}
	if n, err := db.UnreadNotifications(ctx, f.alice.ID); err != nil || n != 0 {
		t.Fatalf("授权恢复后标记已读结果异常 %d %v", n, err)
	}
	if n, err := db.UnreadNotifications(ctx, f.admin.ID); err != nil || n != 1 {
		t.Fatalf("其他合法收件人状态被改变 %d %v", n, err)
	}
}
