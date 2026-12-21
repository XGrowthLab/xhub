package regression

import (
	"reflect"
	"strings"
	"testing"
)

// TestMonthlyReviewPathExpiry 从真实路由发布三级流程，在二级授权过期前后分别预览和提交，
// 验证首尾同人不合并、失败不占用余额、不写回执、续期后每级都实际审批并仅发一次。全部数据由独立 schema 回收。
func TestMonthlyReviewPathExpiry(t *testing.T) {
	c := newCreditFixture(t)
	c.grant(c.team, "", 100)
	approvalGrant(t, c.cycleFixture, "申请人", []string{c.worker.id}, []string{c.team}, []string{"quota.request"})
	approvalGrant(t, c.cycleFixture, "首尾审批", []string{c.finance.id}, []string{c.team}, []string{"quota.review"})
	reviewer := approvalGrant(t, c.cycleFixture, "中间复核", []string{c.peer.id}, []string{c.team}, []string{"quota.review"})
	c.flow("increase", map[string]any{"name": "初审", "mode": "single", "reviewers": []string{c.finance.id}},
		map[string]any{"name": "财务复核", "mode": "single", "reviewers": []string{c.peer.id}},
		map[string]any{"name": "终审", "mode": "single", "reviewers": []string{c.finance.id}})
	preview := c.body("preview", map[string]any{"kind": "increase", "amount": 10})
	first := c.h.ok("POST", "/cycle-studio", c.worker.session, preview).json()
	path := listField(first, "path")
	if len(path) != 3 || !reflect.DeepEqual(path[0]["approver_names"], path[2]["approver_names"]) || path[1]["name"] != "财务复核" {
		t.Fatalf("正常路径应保留首尾同人和独立复核，实际 %v", path)
	}
	// changeExpiry 用与管理员相同的成员接口调整本例授权期限，返回新版本以便恢复；数据随夹具销毁。
	changeExpiry := func(expiry map[string]any) {
		t.Helper()
		reviewer = c.h.ok("PUT", "/monthly-roles/"+strField(reviewer, "id")+"/members", c.admin, map[string]any{
			"organization_id": c.org, "revision": reviewer["revision"], "user_ids": []string{c.peer.id}, "member_expiry": expiry,
		}).json()["role"].(map[string]any)
	}
	changeExpiry(map[string]any{c.peer.id: "2020-01-01T00:00:00Z"})
	submit := c.body("submit", map[string]any{"kind": "increase", "template": first["id"], "amount": 10})
	for _, op := range []map[string]any{preview, submit} {
		r := c.h.do("POST", "/cycle-studio", c.worker.session, op)
		monthlyAssertError(t, r, 409, "quota_approval_no_approver")
		body := r.json()["error"].(map[string]any)
		issues, _ := body["review_path"].(map[string]any)
		steps := listField(issues, "steps")
		if body["param"] != "reviewers" || issues["flow_name"] != "Flow increase" || len(steps) != 1 || steps[0]["step"] != float64(2) || steps[0]["name"] != "财务复核" || steps[0]["source"] != "named" {
			t.Fatalf("%v 应准确定位第二级，实际 %s", op["action"], r.describe())
		}
		invalid := listField(steps[0], "invalid")
		if len(invalid) != 1 || invalid[0]["position"] != float64(1) || invalid[0]["reason"] != "expired" || invalid[0]["name"] != "Original 用户 peer" || strings.Contains(string(r.body), c.peer.id) || strings.Contains(string(r.body), c.peer.email) {
			t.Fatalf("过期审批人应仅按授权显示姓名、位置和原因，实际 %s", r.describe())
		}
	}
	c.checkPool(c.team, 100, 0, 0)
	if len(listField(c.get(c.worker.session), "tickets")) != 0 {
		t.Fatal("失效的预览或提交不应创建单据")
	}
	// 省略该成员只会保留旧期限，明确传空值才撤销过期限制。
	changeExpiry(map[string]any{c.peer.id: nil})
	id := strField(c.h.ok("POST", "/cycle-studio", c.worker.session, submit).json(), "id")
	for i, session := range []string{c.finance.session, c.peer.session, c.finance.session} {
		c.checkPool(c.team, 90, 0, 0)
		if r := c.ticket(session, id); r["can_vote"] != true || r["state"] != "pending" {
			t.Fatalf("第 %d 步的指定审批人未获得单独表决机会 %v", i+1, r)
		}
		c.run(session, "approve", map[string]any{"id": id, "version": i + 1})
	}
	c.checkPool(c.team, 90, 10, 0)
	if c.wallet(c.worker.session)["available"] != float64(10) || c.ticket(c.worker.session, id)["state"] != "applied" {
		t.Fatal("三次批准后个人应只到账一次")
	}
}

// TestMonthlyReviewPathIsolation 经真实 HTTP 校验多节点、多席位失效、团队范围、非本组织身份和自审边界。
// 无申请权限的用户不能探测其他组织的名册。仅写入专属临时库，框架统一清理。
func TestMonthlyReviewPathIsolation(t *testing.T) {
	c := newCreditFixture(t)
	c.grant(c.team, "", 50)
	approvalGrant(t, c.cycleFixture, "申请人", []string{c.worker.id}, []string{c.team}, []string{"quota.request"})
	approvalGrant(t, c.cycleFixture, "其他团队复核", []string{c.peer.id}, []string{c.peerTeam}, []string{"quota.review"})
	c.flow("increase", map[string]any{"name": "自审", "mode": "single", "reviewers": []string{c.worker.id}},
		map[string]any{"name": "合议", "mode": "all", "reviewers": []string{c.peer.id, c.finance.id, c.outsider.id}},
		map[string]any{"name": "负责人会签", "mode": "all", "lead": true})
	body := c.body("preview", map[string]any{"kind": "increase", "amount": 10})
	r := c.h.do("POST", "/cycle-studio", c.worker.session, body)
	monthlyAssertError(t, r, 403, "quota_approval_self_review")
	path, _ := r.json()["error"].(map[string]any)["review_path"].(map[string]any)
	steps := listField(path, "steps")
	if len(steps) != 3 || steps[2]["step"] != float64(3) || steps[2]["source"] != "lead" || steps[2]["matched"] != float64(1) || steps[2]["mode"] != "all" {
		t.Fatalf("多级审批问题或负责人实际人数缺失 %s", r.describe())
	}
	first, all := listField(steps[0], "invalid"), listField(steps[1], "invalid")
	if len(first) != 1 || first[0]["reason"] != "self" || len(all) != 3 || all[0]["reason"] != "outside_scope" || all[1]["reason"] != "missing_permission" || all[2]["reason"] != "not_member" || all[2]["position"] != float64(3) || all[2]["name"] != nil {
		t.Fatalf("未区分自审、团队范围、无权限、外部席位 %s", r.describe())
	}
	for _, secret := range []string{c.outsider.id, c.outsider.email, "Original 用户 outsider", c.peer.id, c.finance.email, c.peerTeam} {
		if strings.Contains(string(r.body), secret) {
			t.Fatal("诊断泄露账号、联系方式、跨组织姓名或授权团队编号")
		}
	}
	for _, session := range []string{c.silent.session, c.outsider.session} {
		denied := c.h.do("POST", "/cycle-studio", session, body)
		if denied.status != 403 || strings.Contains(string(denied.body), "review_path") || strings.Contains(string(denied.body), "合议") {
			t.Fatalf("无申请权限的用户不得获知节点，实际 %s", denied.describe())
		}
	}
	c.checkPool(c.team, 50, 0, 0)
}
