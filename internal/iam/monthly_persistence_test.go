package iam

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"sync"
	"testing"
	"time"
)

// monthlyFixture 为真实 PostgreSQL 测试保存两个组织、三个团队和最小用户集合；testDB 自动清理隔离 schema。
type monthlyFixture struct {
	db                            *DB
	admin                         Actor
	org, otherOrg                 *Organization
	team, second, foreign         *Team
	alice, bob, finance, outsider *User
}

// newMonthlyFixture 创建真实身份和部门边界；返回独立夹具，任何创建错误立即失败，不触碰已有数据。
func newMonthlyFixture(t *testing.T) *monthlyFixture {
	t.Helper()
	f := &monthlyFixture{db: testDB(t)}
	ctx := context.Background()
	by := Actor{}
	var err error
	f.org, err = f.db.CreateOrg(ctx, by, "Monthly company", nil)
	if err != nil {
		t.Fatal(err)
	}
	f.otherOrg, err = f.db.CreateOrg(ctx, by, "Other company", nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range []struct {
		target    **Team
		org, name string
	}{{&f.team, f.org.ID, "Research"}, {&f.second, f.org.ID, "Sales"}, {&f.foreign, f.otherOrg.ID, "Foreign"}} {
		*item.target, err = f.db.CreateTeam(ctx, by, TeamInput{OrganizationID: item.org, Name: item.name})
		if err != nil {
			t.Fatal(err)
		}
	}
	admin, err := f.db.CreateUser(ctx, by, UserInput{Email: "monthly-admin@example.com", Name: "Administrator", Password: "Monthly-test-123!", Role: RoleAdmin})
	if err != nil {
		t.Fatal(err)
	}
	f.admin = Actor{ID: admin.ID, Kind: "session"}
	for _, item := range []struct {
		target     **User
		name, team string
	}{{&f.alice, "Alice", f.team.ID}, {&f.bob, "Bob", f.second.ID}, {&f.finance, "Finance", f.team.ID}, {&f.outsider, "Outside", f.foreign.ID}} {
		*item.target, err = f.db.CreateUser(ctx, by, UserInput{Email: fmt.Sprintf("monthly-%s@example.com", item.name), Name: item.name, Password: "Monthly-test-123!", TeamID: item.team, MaxBudget: quotaLimit(1000)})
		if err != nil {
			t.Fatal(err)
		}
	}
	return f
}

// monthlyPublishFixture 通过正式领域方法新建并发布合成表单，返回冻结快照；夹具 schema 负责自动清理。
func monthlyPublishFixture(t *testing.T, f *monthlyFixture) *MonthlyForm {
	t.Helper()
	form, err := f.db.CreateMonthlyForm(t.Context(), f.admin, f.org.ID, monthlyTestInput(time.Now()))
	if err != nil {
		t.Fatal(err)
	}
	form, err = f.db.PublishMonthlyForm(t.Context(), f.admin, form.ID, form.Revision)
	if err != nil {
		t.Fatal(err)
	}
	return form
}

// monthlyGrantFixture 为财务测试用户分配明确动作与团队，使用正式角色保存和绑定方法；隔离 schema 自动清理。
func monthlyGrantFixture(t *testing.T, f *monthlyFixture, grants []MonthlyGrant) *MonthlyRole {
	t.Helper()
	role, err := f.db.SaveMonthlyRole(t.Context(), f.admin, f.org.ID, "", MonthlyRoleInput{Name: "Finance custom", Grants: grants})
	if err != nil {
		t.Fatal(err)
	}
	role, err = f.db.AssignMonthlyRole(t.Context(), f.admin, f.org.ID, role.ID, []string{f.finance.ID}, role.Revision)
	if err != nil {
		t.Fatal(err)
	}
	return role
}

// TestMonthlyLifecycle 验证真实数据库的新建、版本编辑、发布快照、本人改选、截止补录及消费不变；testDB 清理全部测试记录。
func TestMonthlyLifecycle(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	in := monthlyTestInput(time.Now())
	form, err := f.db.CreateMonthlyForm(ctx, f.admin, f.org.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	in.Revision = form.Revision
	in.Title = "Updated choice"
	form, err = f.db.UpdateDraftMonthlyForm(ctx, f.admin, form.ID, in)
	if err != nil || form.Revision != 2 {
		t.Fatalf("草稿更新失败: %+v %v", form, err)
	}
	_, err = f.db.UpdateDraftMonthlyForm(ctx, f.admin, form.ID, in)
	monthlyAssertError(t, err, "monthly_conflict", "revision")
	form, err = f.db.PublishMonthlyForm(ctx, f.admin, form.ID, form.Revision)
	if err != nil || form.ParticipantCount != 3 {
		t.Fatalf("参与者快照错误: %+v %v", form, err)
	}
	in.Revision = form.Revision
	_, err = f.db.UpdateDraftMonthlyForm(ctx, f.admin, form.ID, in)
	monthlyAssertError(t, err, "monthly_conflict", "revision")
	alice := Actor{ID: f.alice.ID, Kind: "session"}
	own, err := f.db.GetMonthlyForm(ctx, alice, form.ID)
	if err != nil || own.MyEntry == nil || !own.MyEntry.CanSubmit {
		t.Fatalf("本人表单不可填写: %+v %v", own, err)
	}
	rows, err := f.db.ListMonthlyEntries(ctx, alice, form.ID)
	if err != nil || len(rows) != 1 || rows[0].UserID != f.alice.ID {
		t.Fatalf("员工越权查看: %+v %v", rows, err)
	}
	entry, err := f.db.SubmitMonthlyEntry(ctx, alice, form.ID, "reimburse", 0)
	if err != nil || entry.Revision != 1 || entry.Source != "self" {
		t.Fatalf("提交失败: %+v %v", entry, err)
	}
	_, err = f.db.SubmitMonthlyEntry(ctx, alice, form.ID, "gateway", 0)
	monthlyAssertError(t, err, "monthly_conflict", "revision")
	name := "Changed after publication"
	if _, err = f.db.AdminUpdateUser(ctx, f.admin, f.alice.ID, UserUpdate{Name: &name}); err != nil {
		t.Fatal(err)
	}
	rows, err = f.db.ListMonthlyEntries(ctx, f.admin, form.ID)
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range rows {
		if row.UserID == f.alice.ID && row.Name != "Alice" {
			t.Fatal("历史身份快照被当前名称覆盖")
		}
	}
	if _, err = f.db.Engine.Exec("UPDATE monthly_forms SET closes_at=? WHERE id=?", time.Now().Add(-time.Minute), form.ID); err != nil {
		t.Fatal(err)
	}
	_, err = f.db.SubmitMonthlyEntry(ctx, alice, form.ID, "gateway", 1)
	monthlyAssertError(t, err, "monthly_closed", "closes_at")
	_, err = f.db.SupplementMonthlyEntry(ctx, f.admin, form.ID, f.alice.ID, "gateway", "", 1)
	monthlyAssertError(t, err, "monthly_invalid", "reason")
	entry, err = f.db.SupplementMonthlyEntry(ctx, f.admin, form.ID, f.alice.ID, "gateway", "Approved correction", 1)
	if err != nil || entry.Revision != 2 || entry.Source != "supplement" || entry.CanSubmit {
		t.Fatalf("截止补录失败: %+v %v", entry, err)
	}
	u, err := f.db.GetUser(ctx, f.alice.ID)
	if err != nil || u.Spend != 0 || u.MaxBudget == nil || *u.MaxBudget != 1000 {
		t.Fatalf("填报修改预算或消费: %+v %v", u, err)
	}
	var audits int64
	_, err = f.db.Engine.SQL("SELECT count(*) FROM audit_logs WHERE action IN ('monthly.entry.self','monthly.entry.supplement')").Get(&audits)
	if err != nil || audits != 2 {
		t.Fatalf("填报审计数量错误: %d %v", audits, err)
	}
}

// TestMonthlyScopeAndExports 验证动作与范围不能交叉提权、零用量导出、跨组织拒绝及撤销后旧快照不可下载；testDB 清理全部数据。
func TestMonthlyScopeAndExports(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	form := monthlyPublishFixture(t, f)
	role := monthlyGrantFixture(t, f, []MonthlyGrant{{Action: "entry.read", TeamIDs: []string{f.team.ID}}, {Action: "entry.export", TeamIDs: []string{f.second.ID}}})
	actor := Actor{ID: f.finance.ID, Kind: "session"}
	rows, err := f.db.ListMonthlyEntries(ctx, actor, form.ID)
	if err != nil || len(rows) != 2 {
		t.Fatalf("查看范围错误: %+v %v", rows, err)
	}
	for _, r := range rows {
		if r.TeamID != f.team.ID {
			t.Fatal("读取了未授权团队")
		}
	}
	report, err := f.db.CreateMonthlyExport(ctx, actor, form.ID, "choices")
	if err != nil || len(report.Rows) != 1 || report.Rows[0].UserID != f.bob.ID || report.Rows[0].Source != "unfilled" || report.Rows[0].EffectiveOptionID != "gateway" {
		t.Fatalf("独立导出权限/默认行错误: %+v %v", report, err)
	}
	_, err = f.db.CreateMonthlyExport(ctx, actor, form.ID, "usage")
	monthlyAssertError(t, err, "monthly_forbidden", "usage.export")
	_, err = f.db.SupplementMonthlyEntry(ctx, actor, form.ID, f.alice.ID, "reimburse", "No permission", 0)
	monthlyAssertError(t, err, "monthly_forbidden", "entry.supplement")
	_, err = f.db.GetMonthlyForm(ctx, Actor{ID: f.outsider.ID, Kind: "session"}, form.ID)
	monthlyAssertError(t, err, "monthly_forbidden", "organization_id")
	_, err = f.db.SaveMonthlyRole(ctx, actor, f.org.ID, "", MonthlyRoleInput{Name: "Escalation", Grants: []MonthlyGrant{{Action: "entry.export"}}})
	monthlyAssertError(t, err, "monthly_forbidden", "roles")
	got, err := f.db.GetMonthlyExport(ctx, actor, report.ID)
	if err != nil || got.Version != 1 || got.Rows[0].CanSubmit || got.Rows[0].CanSupplement {
		t.Fatalf("下载快照错误: %+v %v", got, err)
	}
	role, err = f.db.SaveMonthlyRole(ctx, f.admin, f.org.ID, role.ID, MonthlyRoleInput{Name: role.Name, Revision: role.Revision, Grants: []MonthlyGrant{{Action: "entry.read", TeamIDs: []string{f.team.ID}}, {Action: "entry.export", TeamIDs: []string{f.team.ID}}}})
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.db.GetMonthlyExport(ctx, actor, report.ID)
	monthlyAssertError(t, err, "monthly_forbidden", "entry.export")
	if err = f.db.DeleteMonthlyRole(ctx, f.admin, f.org.ID, role.ID, role.Revision); err != nil {
		t.Fatal(err)
	}
	roles, err := f.db.ListMonthlyRoles(ctx, f.admin, f.org.ID)
	if err != nil || len(roles) != 0 {
		t.Fatal("删除角色后仍有记录")
	}
	if err = f.db.MonthlyPermission(ctx, actor, f.org.ID, "entry.read", f.team.ID); err == nil {
		t.Fatal("删除角色后授权未失效")
	}
}

// TestMonthlyConcurrentSubmission 验证两个实例相同版本并发改选只成功一次，其他请求收到冲突；独立 schema 自动回收。
func TestMonthlyConcurrentSubmission(t *testing.T) {
	f := newMonthlyFixture(t)
	form := monthlyPublishFixture(t, f)
	actor := Actor{ID: f.alice.ID, Kind: "session"}
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	for _, option := range []string{"gateway", "reimburse"} {
		wg.Add(1)
		go func(id string) {
			defer wg.Done()
			_, err := f.db.SubmitMonthlyEntry(context.Background(), actor, form.ID, id, 0)
			errs <- err
		}(option)
	}
	wg.Wait()
	close(errs)
	passed, conflicted := 0, 0
	for err := range errs {
		if err == nil {
			passed++
		} else {
			monthlyAssertError(t, err, "monthly_conflict", "revision")
			conflicted++
		}
	}
	if passed != 1 || conflicted != 1 {
		t.Fatalf("并发修改丢失保护失效: success=%d conflict=%d", passed, conflicted)
	}
}

// TestMonthlyUsageSnapshot 验证真实账单时间半开区间、调用时组织/部门归属、零用量与不可变版本；隔离schema自动清理。
func TestMonthlyUsageSnapshot(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	form := monthlyPublishFixture(t, f)
	for i, r := range []struct {
		user, team, org string
		at              time.Time
		cost            float64
	}{{f.alice.ID, f.team.ID, f.org.ID, form.PeriodStart, 1.25}, {f.alice.ID, f.second.ID, f.org.ID, form.PeriodStart.Add(time.Minute), 2.5}, {f.bob.ID, f.second.ID, f.org.ID, form.PeriodEnd, 9}, {f.alice.ID, f.foreign.ID, f.otherOrg.ID, form.PeriodStart, 17}} {
		if _, err := f.db.Engine.Exec("INSERT INTO usage_events(request_id,owner_type,user_id,team_id,organization_id,ts,prompt_tokens,completion_tokens,cost,team_alias) VALUES(?,'personal',?,?,?,?,10,20,?,?)", fmt.Sprintf("monthly-usage-%d", i), r.user, r.team, r.org, r.at, r.cost, "Historical "+r.team); err != nil {
			t.Fatal(err)
		}
	}
	report, err := f.db.CreateMonthlyExport(ctx, f.admin, form.ID, "usage")
	if err != nil {
		t.Fatal(err)
	}
	cost := 0.0
	requests := int64(0)
	zero := 0
	for _, r := range report.Rows {
		cost += r.CostUSD
		requests += r.Requests
		if r.Requests == 0 {
			zero++
		}
		if r.UserID == f.alice.ID && r.TeamID != f.team.ID {
			t.Fatal("答卷部门被调用部门覆盖")
		}
	}
	if len(report.Rows) != 4 || cost != 3.75 || requests != 2 || zero != 2 {
		t.Fatalf("账单范围/零行错误: %+v", report.Rows)
	}
	// 后到的合法账单只影响新版本，旧下载保持原值。
	if _, err = f.db.Engine.Exec("INSERT INTO usage_events(request_id,owner_type,user_id,team_id,organization_id,ts,cost) VALUES('monthly-late','personal',?,?,?,?,4)", f.bob.ID, f.second.ID, f.org.ID, form.PeriodStart.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	next, err := f.db.CreateMonthlyExport(ctx, f.admin, form.ID, "usage")
	if err != nil || next.Version != 2 {
		t.Fatalf("新版导出失败: %+v %v", next, err)
	}
	old, err := f.db.GetMonthlyExport(ctx, f.admin, report.ID)
	if err != nil {
		t.Fatal(err)
	}
	sum := 0.0
	for _, r := range old.Rows {
		sum += r.CostUSD
	}
	if sum != 3.75 {
		t.Fatal("旧版导出被迟到账单覆盖")
	}
	monthlyGrantFixture(t, f, []MonthlyGrant{{Action: "usage.export", TeamIDs: []string{f.team.ID}}})
	restricted, err := f.db.CreateMonthlyExport(ctx, Actor{ID: f.finance.ID, Kind: "session"}, form.ID, "usage")
	if err != nil {
		t.Fatal(err)
	}
	sum = 0
	for _, r := range restricted.Rows {
		sum += r.CostUSD
		if r.UsageTeamID != f.team.ID || r.TeamID != f.team.ID {
			t.Fatal("导出跨了授权团队")
		}
	}
	if sum != 1.25 {
		t.Fatalf("用量使用了当前团队重归属: %v", sum)
	}
}

// TestMonthlyPublishOverlapAndHistory 验证同成员重叠周期不能重复发布，历史截止期仍可补录且迁移不丢快照；隔离schema自动清理。
func TestMonthlyPublishOverlapAndHistory(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	first := monthlyPublishFixture(t, f)
	duplicate, err := f.db.CreateMonthlyForm(ctx, f.admin, f.org.ID, monthlyTestInput(time.Now()))
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.db.PublishMonthlyForm(ctx, f.admin, duplicate.ID, duplicate.Revision)
	monthlyAssertError(t, err, "monthly_conflict", "participants")
	var entries int64
	entries, err = f.db.Engine.Table(new(MonthlyEntry)).Where("form_id=?", duplicate.ID).Count()
	if err != nil || entries != 0 {
		t.Fatal("失败发布残留部分名单")
	}
	past := monthlyTestInput(time.Now().Add(-90 * 24 * time.Hour))
	past.TeamIDs = []string{f.team.ID}
	historical, err := f.db.CreateMonthlyForm(ctx, f.admin, f.org.ID, past)
	if err != nil {
		t.Fatal(err)
	}
	historical, err = f.db.PublishMonthlyForm(ctx, f.admin, historical.ID, historical.Revision)
	if err != nil || historical.State != "closed" {
		t.Fatalf("历史表单不能发布: %+v %v", historical, err)
	}
	if _, err = f.db.SupplementMonthlyEntry(ctx, f.admin, historical.ID, f.alice.ID, "reimburse", "Historical correction", 0); err != nil {
		t.Fatal(err)
	}
	if err = f.db.Migrate(ctx); err != nil {
		t.Fatal(err)
	}
	got, err := f.db.GetMonthlyForm(ctx, f.admin, first.ID)
	if err != nil || got.ParticipantCount != 3 {
		t.Fatalf("幂等迁移改变数据: %+v %v", got, err)
	}
}

// TestMonthlyAuditRollbackAndLimit 验证审计失败回滚答案、超一万人明确拒绝发布以及非法跨组织配置；schema清理所有合成成员。
func TestMonthlyAuditRollbackAndLimit(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	form := monthlyPublishFixture(t, f)
	if _, err := f.db.Engine.Exec("ALTER TABLE audit_logs ADD CONSTRAINT monthly_test_audit_fail CHECK(action <> 'monthly.entry.self')"); err != nil {
		t.Fatal(err)
	}
	_, err := f.db.SubmitMonthlyEntry(ctx, Actor{ID: f.alice.ID, Kind: "session"}, form.ID, "gateway", 0)
	if err == nil {
		t.Fatal("审计失败仍写入答卷")
	}
	var row MonthlyEntry
	ok, err := f.db.Engine.Where("form_id=? AND user_id=?", form.ID, f.alice.ID).Get(&row)
	if err != nil || !ok || row.Revision != 0 || row.OptionID != "" {
		t.Fatal("审计失败未回滚答案")
	}
	in := monthlyTestInput(time.Now())
	in.TeamIDs = []string{f.foreign.ID}
	_, err = f.db.CreateMonthlyForm(ctx, f.admin, f.org.ID, in)
	monthlyAssertError(t, err, "monthly_invalid", "team_ids")
	if _, err = f.db.Engine.Exec("INSERT INTO users(id,email) SELECT 'monthly-limit-'||n, 'monthly-limit-'||n||'@example.com' FROM generate_series(1,10001) n"); err != nil {
		t.Fatal(err)
	}
	if _, err = f.db.Engine.Exec("INSERT INTO team_members(team_id,user_id) SELECT ?,id FROM users WHERE id LIKE 'monthly-limit-%'", f.team.ID); err != nil {
		t.Fatal(err)
	}
	in = monthlyTestInput(time.Now().Add(90 * 24 * time.Hour))
	large, err := f.db.CreateMonthlyForm(ctx, f.admin, f.org.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	_, err = f.db.PublishMonthlyForm(ctx, f.admin, large.ID, large.Revision)
	monthlyAssertError(t, err, "monthly_participant_limit", "members")
}

// TestMonthlyContextAndRoleBoundaries 验证组织入口、候选成员限制、角色版本、跨组织绑定及停用即时失效；私有schema自动回收。
func TestMonthlyContextAndRoleBoundaries(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	adminContext, err := f.db.MonthlyContext(ctx, f.admin)
	if err != nil || len(adminContext.Organizations) != 2 {
		t.Fatalf("管理员组织入口错误: %+v %v", adminContext, err)
	}
	actor := Actor{ID: f.finance.ID, Kind: "session"}
	c, err := f.db.MonthlyContext(ctx, actor)
	if err != nil || len(c.Organizations) != 1 || len(c.Organizations[0].Members) != 0 || c.Organizations[0].CanManageRoles {
		t.Fatalf("普通成员获得成员管理范围: %+v %v", c, err)
	}
	if _, err = f.db.MonthlyContext(ctx, Actor{ID: f.finance.ID, Kind: "master"}); err == nil {
		t.Fatal("非会话凭据获取管理权限")
	}
	role := monthlyGrantFixture(t, f, []MonthlyGrant{{Action: "form.write", TeamIDs: []string{f.team.ID}}, {Action: "form.publish", TeamIDs: []string{f.team.ID}}})
	in := monthlyTestInput(time.Now())
	_, err = f.db.CreateMonthlyForm(ctx, actor, f.org.ID, in)
	monthlyAssertError(t, err, "monthly_forbidden", "form.write")
	in.TeamIDs = []string{f.team.ID}
	form, err := f.db.CreateMonthlyForm(ctx, actor, f.org.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.db.PublishMonthlyForm(ctx, actor, form.ID, form.Revision); err != nil {
		t.Fatal(err)
	}
	_, err = f.db.AssignMonthlyRole(ctx, f.admin, f.org.ID, role.ID, []string{f.outsider.ID}, role.Revision)
	monthlyAssertError(t, err, "monthly_invalid", "user_ids")
	_, err = f.db.AssignMonthlyRole(ctx, f.admin, f.org.ID, role.ID, nil, role.Revision-1)
	monthlyAssertError(t, err, "monthly_conflict", "revision")
	status := StatusDisabled
	if _, err = f.db.AdminUpdateUser(ctx, f.admin, f.finance.ID, UserUpdate{Status: &status}); err != nil {
		t.Fatal(err)
	}
	_, err = f.db.ListMonthlyForms(ctx, actor, f.org.ID, false)
	monthlyAssertError(t, err, "monthly_forbidden", "actor")
}

// TestMonthlyConcurrentExports 验证独立报表事务并发分配版本，不触发到期个人预算重置；私有schema自动清理。
func TestMonthlyConcurrentExports(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	form := monthlyPublishFixture(t, f)
	due := time.Now().Add(-48 * time.Hour)
	if _, err := f.db.Engine.Exec("UPDATE users SET spend=12,budget_reset_day=1,budget_reset_at=? WHERE id=?", due, f.alice.ID); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	reports := make(chan *MonthlyExport, 2)
	errs := make(chan error, 2)
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			r, err := f.db.CreateMonthlyExport(ctx, f.admin, form.ID, "choices")
			reports <- r
			errs <- err
		}()
	}
	wg.Wait()
	close(reports)
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("并发导出失败: %v", err)
		}
	}
	versions := map[int64]bool{}
	for r := range reports {
		versions[r.Version] = true
	}
	if len(versions) != 2 || !versions[1] || !versions[2] {
		t.Fatalf("导出版本重复: %v", versions)
	}
	var user User
	if _, err := f.db.Engine.ID(f.alice.ID).Get(&user); err != nil || user.Spend != 12 {
		t.Fatalf("导出意外触发预算重置: %+v %v", user, err)
	}
}

// TestMonthlyExportMetadataScope 验证局部导出和旧快照下载均不泄露其他部门名单，原始配置与审计版本保持独立；隔离 schema 自动清理。
func TestMonthlyExportMetadataScope(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	in := monthlyTestInput(time.Now())
	in.TeamIDs = []string{f.team.ID, f.second.ID}
	in.UserIDs = []string{f.alice.ID, f.bob.ID}
	form, err := f.db.CreateMonthlyForm(ctx, f.admin, f.org.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.db.PublishMonthlyForm(ctx, f.admin, form.ID, form.Revision); err != nil {
		t.Fatal(err)
	}
	monthlyGrantFixture(t, f, []MonthlyGrant{{Action: "entry.export", TeamIDs: []string{f.team.ID}}})
	actor := Actor{ID: f.finance.ID, Kind: "session"}
	report, err := f.db.CreateMonthlyExport(ctx, actor, form.ID, "choices")
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(report.Form.TeamIDs, []string{f.team.ID}) || !slices.Equal(report.Form.UserIDs, []string{f.alice.ID}) || report.Form.ParticipantCount != 1 || !report.Form.AudienceLimited {
		t.Fatalf("局部导出泄露原表单名单或人数: %+v", report.Form)
	}
	var stored monthlyExportRecord
	if _, err = f.db.Engine.ID(report.ID).Get(&stored); err != nil {
		t.Fatal(err)
	}
	var snapshot MonthlyExport
	if err = json.Unmarshal([]byte(stored.Snapshot), &snapshot); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(snapshot.Form.UserIDs, []string{f.alice.ID}) {
		t.Fatal("数据库快照仍保存导出者不可见名单")
	}
	// 模拟旧版本曾写入完整配置；下载必须裁剪元数据，同时不新增导出记录或改写旧快照。
	snapshot.Form.TeamIDs, snapshot.Form.UserIDs = in.TeamIDs, in.UserIDs
	snapshot.Form.ParticipantCount = 2
	legacy, err := json.Marshal(snapshot)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.db.Engine.Exec("UPDATE monthly_exports SET snapshot=? WHERE id=?", string(legacy), report.ID); err != nil {
		t.Fatal(err)
	}
	download, err := f.db.GetMonthlyExport(ctx, actor, report.ID)
	if err != nil || !slices.Equal(download.Form.TeamIDs, []string{f.team.ID}) || !slices.Equal(download.Form.UserIDs, []string{f.alice.ID}) || download.Form.ParticipantCount != 1 {
		t.Fatalf("旧快照下载泄露名单: %+v %v", download, err)
	}
	count, err := f.db.Engine.Table(new(monthlyExportRecord)).Count()
	if err != nil || count != 1 {
		t.Fatalf("读取现有快照产生新版本: %d %v", count, err)
	}
	original, err := f.db.GetMonthlyForm(ctx, f.admin, form.ID)
	if err != nil || !slices.Equal(original.UserIDs, in.UserIDs) || original.ParticipantCount != 2 {
		t.Fatalf("导出裁剪影响原始配置: %+v %v", original, err)
	}
}

// TestMonthlyFormListVisibility 验证本人列表只显示参与的已发布表单、局部管理可见范围及组织管理员全量草稿；所有数据随测试 schema 清理。
func TestMonthlyFormListVisibility(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	in := monthlyTestInput(time.Now())
	in.TeamIDs, in.UserIDs = []string{f.team.ID}, []string{f.alice.ID}
	form, err := f.db.CreateMonthlyForm(ctx, f.admin, f.org.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = f.db.PublishMonthlyForm(ctx, f.admin, form.ID, form.Revision); err != nil {
		t.Fatal(err)
	}
	if _, err = f.db.CreateMonthlyForm(ctx, f.admin, f.org.ID, in); err != nil {
		t.Fatal(err)
	}
	in.TeamIDs, in.UserIDs = []string{f.second.ID}, []string{f.bob.ID}
	if _, err = f.db.CreateMonthlyForm(ctx, f.admin, f.org.ID, in); err != nil {
		t.Fatal(err)
	}
	alice := Actor{ID: f.alice.ID, Kind: "session"}
	for _, mine := range []bool{false, true} {
		forms, err := f.db.ListMonthlyForms(ctx, alice, f.org.ID, mine)
		if err != nil || len(forms) != 1 || forms[0].ID != form.ID || forms[0].MyEntry == nil || !forms[0].AudienceLimited || !slices.Equal(forms[0].UserIDs, []string{f.alice.ID}) {
			t.Fatalf("普通员工列表泄露草稿或遗漏本人: mine=%v forms=%+v err=%v", mine, forms, err)
		}
	}
	monthlyGrantFixture(t, f, []MonthlyGrant{{Action: "form.write", TeamIDs: []string{f.team.ID}}})
	finance := Actor{ID: f.finance.ID, Kind: "session"}
	forms, err := f.db.ListMonthlyForms(ctx, finance, f.org.ID, false)
	if err != nil || len(forms) != 2 {
		t.Fatalf("局部管理列表范围错误: %+v %v", forms, err)
	}
	for _, visible := range forms {
		if visible.AudienceLimited || !slices.Equal(visible.UserIDs, []string{f.alice.ID}) {
			t.Fatalf("完整表单写权限丢失编辑名单: %+v", visible)
		}
	}
	forms, err = f.db.ListMonthlyForms(ctx, finance, f.org.ID, true)
	if err != nil || len(forms) != 0 {
		t.Fatalf("管理权限被当作本人参与: %+v %v", forms, err)
	}
	if _, err = f.db.AddOrgAdmin(ctx, f.admin, f.org.ID, f.finance.Email); err != nil {
		t.Fatal(err)
	}
	forms, err = f.db.ListMonthlyForms(ctx, finance, f.org.ID, false)
	if err != nil || len(forms) != 3 {
		t.Fatalf("组织管理员无法管理完整组织表单: %+v %v", forms, err)
	}
	_, err = f.db.ListMonthlyForms(ctx, finance, f.otherOrg.ID, false)
	monthlyAssertError(t, err, "monthly_forbidden", "organization_id")
}

// TestMonthlySpecifiedAudience 验证指定成员必须活跃且属于所选组织部门，发布重检防止草稿过期，失败不产生半份名单；schema 自动清理。
func TestMonthlySpecifiedAudience(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	in := monthlyTestInput(time.Now())
	in.TeamIDs = []string{f.team.ID}
	for _, id := range []string{f.bob.ID, f.outsider.ID, "missing-user"} {
		in.UserIDs = []string{id}
		_, err := f.db.CreateMonthlyForm(ctx, f.admin, f.org.ID, in)
		monthlyAssertError(t, err, "monthly_invalid", "user_ids")
	}
	in.UserIDs = []string{f.alice.ID, f.finance.ID}
	form, err := f.db.CreateMonthlyForm(ctx, f.admin, f.org.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	status := StatusDisabled
	if _, err = f.db.AdminUpdateUser(ctx, f.admin, f.finance.ID, UserUpdate{Status: &status}); err != nil {
		t.Fatal(err)
	}
	_, err = f.db.PublishMonthlyForm(ctx, f.admin, form.ID, form.Revision)
	monthlyAssertError(t, err, "monthly_invalid", "user_ids")
	unchanged, err := f.db.GetMonthlyForm(ctx, f.admin, form.ID)
	if err != nil || unchanged.Status != "draft" || unchanged.ParticipantCount != 0 {
		t.Fatalf("失效名单发布产生部分状态: %+v %v", unchanged, err)
	}
	in.UserIDs, in.Revision = []string{f.alice.ID}, form.Revision
	form, err = f.db.UpdateDraftMonthlyForm(ctx, f.admin, form.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	form, err = f.db.PublishMonthlyForm(ctx, f.admin, form.ID, form.Revision)
	if err != nil || form.ParticipantCount != 1 {
		t.Fatalf("有效指定成员发布失败: %+v %v", form, err)
	}
}

// TestMonthlyVisibleFormMetadata 验证局部读者与普通参与者只看到授权名单，同时内部完整范围仍阻止局部写权限覆盖全组织；schema 自动清理。
func TestMonthlyVisibleFormMetadata(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	in := monthlyTestInput(time.Now())
	in.TeamIDs, in.UserIDs = []string{f.team.ID, f.second.ID}, []string{f.alice.ID, f.bob.ID}
	form, err := f.db.CreateMonthlyForm(ctx, f.admin, f.org.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	monthlyGrantFixture(t, f, []MonthlyGrant{{Action: "form.read", TeamIDs: []string{f.team.ID}}, {Action: "form.write", TeamIDs: []string{f.team.ID}}})
	finance := Actor{ID: f.finance.ID, Kind: "session"}
	for _, publish := range []bool{false, true} {
		if publish {
			form, err = f.db.PublishMonthlyForm(ctx, f.admin, form.ID, form.Revision)
			if err != nil {
				t.Fatal(err)
			}
		}
		visible, err := f.db.GetMonthlyForm(ctx, finance, form.ID)
		if err != nil || !visible.AudienceLimited || !slices.Equal(visible.UserIDs, []string{f.alice.ID}) || !slices.Equal(visible.TeamIDs, []string{f.team.ID}) || (publish && visible.ParticipantCount != 1) {
			t.Fatalf("局部读取泄露其他部门名单: published=%v form=%+v err=%v", publish, visible, err)
		}
		in.Revision = form.Revision
		_, err = f.db.UpdateDraftMonthlyForm(ctx, finance, form.ID, in)
		monthlyAssertError(t, err, "monthly_forbidden", "form.write")
	}
	alice, err := f.db.GetMonthlyForm(ctx, Actor{ID: f.alice.ID, Kind: "session"}, form.ID)
	if err != nil || alice.ParticipantCount != 1 || !slices.Equal(alice.UserIDs, []string{f.alice.ID}) || alice.MyEntry == nil || !alice.MyEntry.CanSubmit {
		t.Fatalf("普通成员可见名单或本人操作错误: %+v %v", alice, err)
	}
}

// TestMonthlyNavigation 授予财务单团队建表权后比较完整上下文及侧栏范围，覆盖管理员、无效凭据与停用身份。
// 前置两个隔离组织。侧栏不得加载候选成员或团队，完整上下文仍可选人。全部数据随测试 schema 回收。
func TestMonthlyNavigation(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	monthlyGrantFixture(t, f, []MonthlyGrant{{Action: "form.write", TeamIDs: []string{f.team.ID}}})
	person := Actor{ID: f.finance.ID, Kind: "session"}
	for _, actor := range []Actor{f.admin, person} {
		full, err := f.db.MonthlyContext(ctx, actor)
		if err != nil || len(full.Organizations) == 0 {
			t.Fatalf("未能读取组织授权和候选名单: %v", err)
		}
		light, err := f.db.MonthlyNavigation(ctx, actor)
		if err != nil || len(light.Organizations) != len(full.Organizations) {
			t.Fatalf("侧栏丢失了有权访问的组织: %v", err)
		}
		for i, org := range light.Organizations {
			want := full.Organizations[i]
			if len(org.Teams) != 0 || len(org.Members) != 0 || org.ID != want.ID || org.CanManageRoles != want.CanManageRoles || !reflect.DeepEqual(org.Permissions, want.Permissions) {
				t.Fatalf("导航越界返回名单或改变动作范围: %s", org.ID)
			}
		}
	}
	for _, actor := range []Actor{{ID: f.finance.ID, Kind: "key"}, {Kind: "session"}} {
		_, err := f.db.MonthlyNavigation(ctx, actor)
		monthlyAssertError(t, err, "monthly_forbidden", "actor")
	}
	status := StatusDisabled
	if _, err := f.db.AdminUpdateUser(ctx, f.admin, f.finance.ID, UserUpdate{Status: &status}); err != nil {
		t.Fatal(err)
	}
	_, err := f.db.MonthlyNavigation(ctx, person)
	monthlyAssertError(t, err, "monthly_forbidden", "actor")
}

// TestDirectWindow 验证手填日期必须与有效选项一同保存，团队经办人不能借用表单权限修改组织调度。
// 在隔离库内修改到期时间，核对不自动发布、不产生日期模板，旧版只有显式选择的可用模板才能关联。夹具负责销毁数据。
func TestDirectWindow(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	in := monthlyTestInput(time.Now().UTC().Truncate(time.Second))
	in.Studio = true
	in.DirectWindow = true
	in.Timezone = "Asia/Shanghai"
	in.TeamIDs = []string{f.team.ID}
	in.Options[1].AmountUSD = quotaLimit(0)
	_, err := f.db.CreateMonthlyForm(ctx, f.admin, f.org.ID, in)
	monthlyAssertError(t, err, "monthly_invalid", "period_start")
	plan, err := f.db.ChangeCycleStudio(ctx, f.admin, StudioCommand{Action: "template", Org: f.org.ID, Receipt: "test-direct-plan", Name: "Allowance", Kind: "plan", Spec: TemplateSpec{Options: in.Options, Default: "gateway"}})
	if err != nil {
		t.Fatal(err)
	}
	in.PlanID = plan.ID
	monthlyGrantFixture(t, f, []MonthlyGrant{{Action: "form.write", TeamIDs: in.TeamIDs}, {Action: "cycle.confirm", TeamIDs: in.TeamIDs}})
	_, err = f.db.CreateMonthlyForm(ctx, Actor{ID: f.finance.ID, Kind: "session"}, f.org.ID, in)
	monthlyAssertError(t, err, "monthly_forbidden", "budget_cycle")
	form, err := f.db.CreateMonthlyForm(ctx, f.admin, f.org.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	end := in.PeriodEnd.Add(-time.Hour)
	cmd := StudioCommand{Action: "bind", Org: f.org.ID, Receipt: "test-direct-rebind", Form: form.ID, Template: plan.ID, Version: form.Revision, Start: &in.PeriodStart, End: &end, DirectWindow: true}
	// 缺失结束时间和超出 62 天均不能抢占当前草稿的版本。
	bad := cmd
	bad.End = nil
	_, err = f.db.ChangeCycleStudio(ctx, f.admin, bad)
	monthlyAssertError(t, err, "monthly_invalid", "schedule")
	tooLate := in.PeriodStart.Add(63 * 24 * time.Hour)
	bad.End = &tooLate
	_, err = f.db.ChangeCycleStudio(ctx, f.admin, bad)
	monthlyAssertError(t, err, "monthly_invalid", "period_end")
	if _, err = f.db.ChangeCycleStudio(ctx, f.admin, cmd); err != nil {
		t.Fatal(err)
	}
	var got MonthlyForm
	if ok, err := f.db.Engine.ID(form.ID).Get(&got); err != nil || !ok || got.Status != "draft" || !got.PeriodEnd.Equal(end) || got.Revision != form.Revision+1 {
		t.Fatalf("调整后草稿不符，状态 %s，到期 %s，版本 %d，错误 %v", got.Status, got.PeriodEnd, got.Revision, err)
	}
	if count, err := f.db.Engine.Where("organization_id=? AND is_preset", f.org.ID).Count(new(CycleWindow)); err != nil || count != 0 {
		t.Fatalf("不应写入日期模板，数量 %d，错误 %v", count, err)
	}
	// 模拟旧客户端仍在使用日期模板，不能把新接口私有的执行时间当成可选模板。
	legacy := cmd
	legacy.DirectWindow = false
	legacy.Version = got.Revision
	legacy.Receipt = "legacy-window"
	legacy.Start = nil
	legacy.End = nil
	_, err = f.db.ChangeCycleStudio(ctx, f.admin, legacy)
	monthlyAssertError(t, err, "monthly_cycle_mismatch", "period_start")
	if r, err := f.db.Engine.Exec("UPDATE budget_cycle_windows SET is_preset=true WHERE organization_id=? AND end_at=?", f.org.ID, end); err != nil {
		t.Fatal(err)
	} else if n, _ := r.RowsAffected(); n != 1 {
		t.Fatalf("旧模板夹具应只命中一次，实际 %d", n)
	}
	legacy.Start = &in.PeriodStart
	legacy.End = &end
	if _, err = f.db.ChangeCycleStudio(ctx, f.admin, legacy); err != nil {
		t.Fatalf("旧客户端显式选择相同时间的模板失败 %v", err)
	}
	in.DirectWindow = false
	in.PeriodEnd = end
	if _, err = f.db.CreateMonthlyForm(ctx, f.admin, f.org.ID, in); err != nil {
		t.Fatalf("旧版按现有模板新建草稿失败 %v", err)
	}

}

// TestDeleteMonthlyDraft 同时建立两份共用发放时间的草稿，验证普通编辑者不可删除、拒绝陈旧版本、
// 删除后只清理独占时间和审批关联，保留可复用选项。隔离 schema 随例清理。
func TestDeleteMonthlyDraft(t *testing.T) {
	f := newMonthlyFixture(t)
	ctx := t.Context()
	in := monthlyTestInput(time.Now().UTC().Truncate(time.Second))
	in.Studio = true
	in.Timezone = "Asia/Shanghai"
	in.TeamIDs = []string{f.team.ID}
	in.Options[1].AmountUSD = quotaLimit(0)
	monthlyGrantFixture(t, f, []MonthlyGrant{{Action: "form.write", TeamIDs: in.TeamIDs}})
	plan, err := f.db.ChangeCycleStudio(ctx, f.admin, StudioCommand{Action: "template", Org: f.org.ID, Receipt: "test-delete-plan", Name: "Allowance", Kind: "plan", Spec: TemplateSpec{Options: in.Options, Default: "gateway"}})
	if err != nil {
		t.Fatal(err)
	}
	flow, err := f.db.ChangeCycleStudio(ctx, f.admin, StudioCommand{Action: "template", Org: f.org.ID, Receipt: "test-delete-flow", Name: "Review", Kind: "flow", Spec: TemplateSpec{Steps: []StudioStep{{Name: "Review", Mode: "single", Lead: true}}}})
	if err != nil {
		t.Fatal(err)
	}
	in.Approvals = map[string]DraftApproval{"increase": {Template: flow.ID}}
	in.DirectWindow = true
	in.PlanID = plan.ID
	one, err := f.db.CreateMonthlyForm(ctx, f.admin, f.org.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	two, err := f.db.CreateMonthlyForm(ctx, f.admin, f.org.ID, in)
	if err != nil {
		t.Fatal(err)
	}
	monthlyAssertError(t, f.db.DeleteMonthlyDraft(ctx, Actor{ID: f.finance.ID, Kind: "session"}, one.ID, one.Revision), "monthly_forbidden", "")
	monthlyAssertError(t, f.db.DeleteMonthlyDraft(ctx, f.admin, one.ID, one.Revision-1), "monthly_conflict", "status")
	for i, form := range []*MonthlyForm{one, two} {
		if err = f.db.DeleteMonthlyDraft(ctx, f.admin, form.ID, form.Revision); err != nil {
			t.Fatal(err)
		}
		n, err := f.db.Engine.Where("organization_id=?", f.org.ID).Count(new(CycleWindow))
		if err != nil || n != int64(1-i) {
			t.Fatalf("删除第 %d 份后剩余执行区间 %d %v", i+1, n, err)
		}
		links, err := f.db.Engine.Where("org=? AND template_id=?", f.org.ID, flow.ID).Count(new(CycleLink))
		if err != nil || links != int64(1-i) {
			t.Fatalf("删除第 %d 份后剩余审批关联 %d %v", i+1, links, err)
		}
		var policy BudgetCyclePolicy
		if ok, err := f.db.Engine.ID(f.org.ID).Get(&policy); err != nil || !ok || policy.Enabled != (i == 0) {
			t.Fatalf("调度状态异常 %t %v", policy.Enabled, err)
		}
	}
	if ok, err := f.db.Engine.ID(plan.ID).Exist(new(CycleTemplate)); err != nil || !ok {
		t.Fatalf("删除草稿误删模板 %v", err)
	}
}
