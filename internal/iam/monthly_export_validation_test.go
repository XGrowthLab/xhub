package iam

import (
	"math"
	"strings"
	"testing"
	"time"
)

// TestMonthlyExportValidation 验证正常报表、Excel 最大文本边界及每种非法字段都返回稳定定位信息；纯内存无需清理。
func TestMonthlyExportValidation(t *testing.T) {
	for _, tc := range []struct {
		name, field string
		change      func(*MonthlyExport)
	}{
		{"metadata", "form.title", func(r *MonthlyExport) { r.Form.Title = strings.Repeat("x", 32768) }},
		{"name", "members.employee.name", func(r *MonthlyExport) { r.Rows[0].Name = strings.Repeat("x", 32768) }},
		{"email", "members.employee.email", func(r *MonthlyExport) { r.Rows[0].Email = strings.Repeat("x", 32768) }},
		{"team", "members.employee.team_name", func(r *MonthlyExport) { r.Rows[0].TeamName = strings.Repeat("x", 32768) }},
		{"choice", "members.employee.option_label", func(r *MonthlyExport) { r.Rows[0].OptionLabel = strings.Repeat("x", 32768) }},
		{"reason", "members.employee.reason", func(r *MonthlyExport) { r.Rows[0].Reason = strings.Repeat("x", 32768) }},
		{"usage-team", "members.employee.usage_teams.team.team_name", func(r *MonthlyExport) { r.Rows[0].UsageTeamName = strings.Repeat("x", 32768) }},
		{"amount", "members.employee.amount_usd", func(r *MonthlyExport) { r.Rows[0].AmountUSD = quotaLimit(math.NaN()) }},
		{"cost", "members.employee.usage_teams.team.cost_usd", func(r *MonthlyExport) { r.Rows[0].CostUSD = math.Inf(1) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			report := MonthlyExport{Kind: "usage", Rows: []MonthlyExportRow{{MonthlyEntry: MonthlyEntry{UserID: "employee", Name: strings.Repeat("x", 32767), AmountUSD: quotaLimit(1000)}, UsageTeamID: "team", CostUSD: 1.5}}}
			if err := validateMonthlyExport(&report); err != nil {
				t.Fatalf("正常或文本边界值被拒绝: %v", err)
			}
			tc.change(&report)
			monthlyAssertError(t, validateMonthlyExport(&report), "monthly_invalid", tc.field)
		})
	}
}

// monthlyAssertExportCount 同时核对成功快照与成功审计数量，供失败事务测试验证没有残留记录；只读且由夹具清理数据。
func monthlyAssertExportCount(t *testing.T, db *DB, want int64) {
	t.Helper()
	count, err := db.Engine.Table(new(monthlyExportRecord)).Count()
	if err != nil || count != want {
		t.Fatalf("失败导出留下快照: count=%d want=%d err=%v", count, want, err)
	}
	count, err = db.Engine.Table("audit_logs").Where("action=?", "monthly.export.create").Count()
	if err != nil || count != want {
		t.Fatalf("失败导出留下成功审计: count=%d want=%d err=%v", count, want, err)
	}
}

// TestMonthlyExportRejectsInvalidRowsAtomically 验证旧身份、历史部门别名和非有限账单费用在快照写入前被拒绝，重复失败不增长版本；隔离 schema 自动清理。
func TestMonthlyExportRejectsInvalidRowsAtomically(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	form := monthlyPublishFixture(t, f)
	first, err := f.db.CreateMonthlyExport(ctx, f.admin, form.ID, "choices")
	if err != nil || first.Version != 1 {
		t.Fatalf("基线导出失败: %+v %v", first, err)
	}
	long := strings.Repeat("x", 32768)
	if _, err = f.db.Engine.Exec("UPDATE monthly_entries SET name=? WHERE form_id=? AND user_id=?", long, form.ID, f.alice.ID); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		_, err = f.db.CreateMonthlyExport(ctx, f.admin, form.ID, "choices")
		monthlyAssertError(t, err, "monthly_invalid", "members."+f.alice.ID+".name")
		monthlyAssertExportCount(t, f.db, 1)
	}
	// 历史旧快照保持可下载；坏数据不会覆盖已生成的正确版本。
	if _, err = f.db.GetMonthlyExport(ctx, f.admin, first.ID); err != nil {
		t.Fatal(err)
	}
	if _, err = f.db.Engine.Exec("UPDATE monthly_entries SET name=? WHERE form_id=? AND user_id=?", "Alice", form.ID, f.alice.ID); err != nil {
		t.Fatal(err)
	}
	if _, err = f.db.Engine.Exec("INSERT INTO usage_events(request_id,owner_type,user_id,team_id,organization_id,ts,cost,team_alias) VALUES('monthly-invalid-export','personal',?,?,?,?,1,?)", f.alice.ID, f.team.ID, f.org.ID, form.PeriodStart, long); err != nil {
		t.Fatal(err)
	}
	_, err = f.db.CreateMonthlyExport(ctx, f.admin, form.ID, "usage")
	monthlyAssertError(t, err, "monthly_invalid", "members."+f.alice.ID+".usage_teams."+f.team.ID+".team_name")
	monthlyAssertExportCount(t, f.db, 1)
	if _, err = f.db.Engine.Exec("UPDATE usage_events SET team_alias=?,cost='Infinity'::double precision WHERE request_id='monthly-invalid-export'", "Research"); err != nil {
		t.Fatal(err)
	}
	_, err = f.db.CreateMonthlyExport(ctx, f.admin, form.ID, "usage")
	monthlyAssertError(t, err, "monthly_invalid", "members."+f.alice.ID+".usage_teams."+f.team.ID+".cost_usd")
	monthlyAssertExportCount(t, f.db, 1)
	if _, err = f.db.Engine.Exec("UPDATE usage_events SET cost=1 WHERE request_id='monthly-invalid-export'"); err != nil {
		t.Fatal(err)
	}
	next, err := f.db.CreateMonthlyExport(ctx, f.admin, form.ID, "usage")
	if err != nil || next.Version != 2 {
		t.Fatalf("失败重试消耗版本或阻止修复后导出: %+v %v", next, err)
	}
	monthlyAssertExportCount(t, f.db, 2)
	// 兼容升级前已经存在的坏快照：只读下载也返回定位信息，不再写新快照或成功审计。
	if _, err = f.db.Engine.Exec("UPDATE monthly_exports SET snapshot=jsonb_set(snapshot,'{rows,0,name}',to_jsonb(?::text)) WHERE id=?", long, first.ID); err != nil {
		t.Fatal(err)
	}
	_, err = f.db.GetMonthlyExport(ctx, f.admin, first.ID)
	monthlyAssertError(t, err, "monthly_invalid", "members."+first.Rows[0].UserID+".name")
	monthlyAssertExportCount(t, f.db, 2)
}

// TestMonthlyPublishRejectsUnexportableIdentity 验证超长身份资料发布前就明确拒绝并回滚名单，修正当前资料后原草稿可重试；不改个人资料规则，schema 自动清理。
func TestMonthlyPublishRejectsUnexportableIdentity(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	if _, err := f.db.UpdateProfile(ctx, Actor{ID: f.alice.ID, Kind: "session"}, f.alice.ID, strings.Repeat("x", 32768)); err != nil {
		t.Fatal(err)
	}
	form, err := f.db.CreateMonthlyForm(ctx, f.admin, f.org.ID, monthlyTestInput(time.Now()))
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.db.PublishMonthlyForm(ctx, f.admin, form.ID, form.Revision)
	monthlyAssertError(t, err, "monthly_invalid", "members."+f.alice.ID+".name")
	draft, err := f.db.GetMonthlyForm(ctx, f.admin, form.ID)
	if err != nil || draft.Status != "draft" || draft.ParticipantCount != 0 || draft.Revision != form.Revision {
		t.Fatalf("非法身份发布留下部分名单: %+v %v", draft, err)
	}
	count, err := f.db.Engine.Table("audit_logs").Where("action=?", "monthly.form.publish").Count()
	if err != nil || count != 0 {
		t.Fatalf("失败发布留下成功审计: %d %v", count, err)
	}
	if _, err = f.db.UpdateProfile(ctx, f.admin, f.alice.ID, "Alice corrected"); err != nil {
		t.Fatal(err)
	}
	published, err := f.db.PublishMonthlyForm(ctx, f.admin, form.ID, form.Revision)
	if err != nil || published.Status != "published" || published.ParticipantCount != 3 {
		t.Fatalf("修正资料后无法发布原草稿: %+v %v", published, err)
	}
	if _, err = f.db.CreateMonthlyExport(ctx, f.admin, form.ID, "choices"); err != nil {
		t.Fatalf("已验证身份仍无法导出: %v", err)
	}
}
