package iam

import (
	"bytes"
	"context"
	"encoding/json"
	"net/url"
	"os"
	"os/exec"
	"testing"
	"time"
)

// quotaCrashInput 只向隔离测试子进程传递合成申请及命令；连接串单独放环境，不打印或落入仓库。
type quotaCrashInput struct {
	Actor          Actor
	OrganizationID string
	RequestID      string
	Now            time.Time
	Input          QuotaApprovalDecisionInput
}

// TestQuotaApprovalInterruptedProcess 在最终调额事务写审计时真实终止子进程，验证申请/额度/流水全部回滚。
// 前置为隔离PostgreSQL与仅本schema测试触发器；重启重放与再次重放只生效一次，退出清理进程/触发器/schema。
func TestQuotaApprovalInterruptedProcess(t *testing.T) {
	if os.Getenv("XHUB_APPROVAL_CRASH_CHILD") == "1" {
		var input quotaCrashInput
		if err := json.Unmarshal([]byte(os.Getenv("XHUB_APPROVAL_CRASH_INPUT")), &input); err != nil {
			t.Fatal("子进程参数无效")
		}
		db, err := Open(t.Context(), os.Getenv("XHUB_APPROVAL_CRASH_DSN"))
		if err != nil {
			t.Fatal("子进程隔离数据库打开失败")
		}
		defer db.Close()
		if _, err = db.DecideQuotaApprovalRequest(t.Context(), input.Actor, input.OrganizationID, input.RequestID, input.Input, input.Now); err != nil {
			t.Fatal("子进程审批失败", err)
		}
		return
	}
	f := newApprovalFixture(t)
	r := approvalSubmit(t, f, 150, "crash-submit")
	// 挂起点位于用户额度、周期、调整流水均已写入但事务尚未提交的位置，覆盖最易产生半完成事实的边界。
	if _, err := f.db.Engine.Exec(`CREATE FUNCTION quota_crash_pause() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='budget_cycle.adjust' THEN PERFORM pg_sleep(60); END IF; RETURN NEW; END $$; CREATE TRIGGER quota_crash_pause_trigger BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION quota_crash_pause()`); err != nil {
		t.Fatal("准备中断边界失败", err)
	}
	input := quotaCrashInput{Actor: f.reviewer, OrganizationID: f.org.ID, RequestID: r.ID, Now: f.now, Input: QuotaApprovalDecisionInput{Revision: r.Revision, Decision: "approve", IdempotencyKey: "crash-approve"}}
	raw, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	dsn, err := url.Parse(f.db.Engine.DataSourceName())
	if err != nil {
		t.Fatal("隔离连接串不可解析")
	}
	appName := "quota-crash-" + r.ID
	query := dsn.Query()
	query.Set("application_name", appName)
	dsn.RawQuery = query.Encode()
	executable, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	childCtx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
	defer cancel()
	child := exec.CommandContext(childCtx, executable, "-test.run=^TestQuotaApprovalInterruptedProcess$", "-test.count=1", "-test.timeout=18s")
	child.Env = append(os.Environ(), "XHUB_APPROVAL_CRASH_CHILD=1", "XHUB_APPROVAL_CRASH_DSN="+dsn.String(), "XHUB_APPROVAL_CRASH_INPUT="+string(raw))
	var output bytes.Buffer
	child.Stdout = &output
	child.Stderr = &output
	if err = child.Start(); err != nil {
		t.Fatal("启动真实审批进程失败", err)
	}
	waited := false
	defer func() {
		if !waited {
			_ = child.Process.Kill()
			_ = child.Wait()
		}
	}()
	paused := false
	deadline := time.Now().Add(12 * time.Second)
	for time.Now().Before(deadline) {
		var count int64
		_, err = f.db.Engine.SQL("SELECT count(*) FROM pg_stat_activity WHERE application_name=? AND wait_event='PgSleep'", appName).Get(&count)
		if err != nil {
			t.Fatal("无法确定事务挂起边界", err)
		}
		if count > 0 {
			paused = true
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !paused {
		t.Fatal("子进程未到达最终提交前边界")
	}
	if err = child.Process.Kill(); err != nil {
		t.Fatal("无法终止审批进程", err)
	}
	_ = child.Wait()
	waited = true
	if _, err = f.db.Engine.Exec(`DROP TRIGGER quota_crash_pause_trigger ON audit_logs; DROP FUNCTION quota_crash_pause()`); err != nil {
		t.Fatal("移除隔离测试挂起点失败", err)
	}
	got, err := f.db.GetQuotaApprovalRequest(t.Context(), f.employee, f.org.ID, r.ID, f.now)
	if err != nil || got.Status != "pending" || got.Revision != 1 || got.Steps[0].Status != "pending" {
		t.Fatal("中断后审批事实半提交", got, err)
	}
	user, err := f.db.GetUser(t.Context(), f.alice.ID)
	if err != nil || *user.MaxBudget != 100 {
		t.Fatal("中断后额度没有回滚", err)
	}
	var count int64
	_, err = f.db.Engine.SQL("SELECT count(*) FROM budget_cycle_adjustments WHERE period_id=?", f.period.ID).Get(&count)
	if err != nil || count != 0 {
		t.Fatal("中断留下财务流水", count, err)
	}
	reopened, err := Open(t.Context(), f.db.Engine.DataSourceName())
	if err != nil {
		t.Fatal("重启连接失败")
	}
	applied, err := reopened.DecideQuotaApprovalRequest(t.Context(), input.Actor, input.OrganizationID, input.RequestID, input.Input, input.Now)
	_ = reopened.Close()
	if err != nil || applied.Status != "applied" {
		t.Fatal("重启后同命令不能生效", applied, err)
	}
	reopened, err = Open(t.Context(), f.db.Engine.DataSourceName())
	if err != nil {
		t.Fatal("再次重开失败")
	}
	defer reopened.Close()
	applied, err = reopened.DecideQuotaApprovalRequest(t.Context(), input.Actor, input.OrganizationID, input.RequestID, input.Input, input.Now)
	if err != nil || applied.Status != "applied" {
		t.Fatal("成功后进程重开重放失败", applied, err)
	}
	_, err = f.db.Engine.SQL("SELECT count(*) FROM budget_cycle_adjustments WHERE period_id=?", f.period.ID).Get(&count)
	if err != nil || count != 1 {
		t.Fatal("重启重放重复调额", count, err)
	}
}
