package gateway

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/sunqirui1987/xhub/internal/auth"
	"github.com/sunqirui1987/xhub/internal/authz"
	"github.com/sunqirui1987/xhub/internal/iam"
)

// TestSessionStorageReadFailure 用 t 创建隔离数据库和真实个人密钥、会话与 JWT。
// 临时隐藏会话表，确认密钥路径不读取会话，签名和原始会话不能凭缓存放行，也不应被报成失效。
// 恢复表后同一凭据可继续使用，停用、撤销仍然生效。测试夹具删除私有 schema 和全部主体。
func TestSessionStorageReadFailure(t *testing.T) {
	cfg, st, db := testGatewayStores(t)
	s := New(cfg, st, db)
	ctx := t.Context()
	actor := iam.Actor{Kind: "system"}
	u, err := db.CreateUser(ctx, actor, iam.UserInput{Email: "transient@example.test", Password: "local-password"})
	if err != nil {
		t.Fatal(err)
	}
	k, plain, err := db.CreateKey(ctx, actor, iam.KeyInput{OwnerType: iam.OwnerPersonal, UserID: u.ID})
	if err != nil {
		t.Fatal(err)
	}
	const id = "sess-read-failure"
	if !s.rememberSession(id, u.ID, u.SessionVersion) {
		t.Fatal("未写入测试会话")
	}
	jwt := signSessionJWT(id, u.ID, u.SessionVersion, u.Role, u.Email, cfg.GeneralSettings.MasterKey)
	for _, tok := range []string{id, jwt} {
		if rec, ok, err := s.lookupSession(tok); err != nil || !ok || rec.UserID != u.ID {
			t.Fatalf("正常会话未命中: %v", err)
		}
	}
	if _, err := st.Engine.Exec(`ALTER TABLE kv RENAME TO unavailable_kv`); err != nil {
		t.Fatal(err)
	}
	for _, tok := range []string{id, jwt} {
		r := httptest.NewRequest(http.MethodGet, "/auth/me", nil)
		r.Header.Set("Authorization", "Bearer "+tok)
		w := httptest.NewRecorder()
		if p := s.requireUser(w, r); p != nil || w.Code != 503 || !strings.Contains(w.Body.String(), "authz_unavailable") || strings.Contains(w.Body.String(), "kv") {
			t.Fatalf("会话读失败应脱敏拒绝且不得用内存放行: %d %s", w.Code, w.Body.String())
		}
	}
	if _, ok := s.memorySession(id); !ok {
		t.Fatal("数据库暂时不可用不应删除会话")
	}
	r := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	r.Header.Set("Authorization", "Bearer "+plain)
	if p, err := s.resolve(r); err != nil || p == nil || p.Kind != authz.KindKey || p.KeyID != k.ID {
		t.Fatalf("虚拟密钥误查会话表: %v", err)
	}
	r.Header.Set("Authorization", "Bearer sk-invalid")
	w := httptest.NewRecorder()
	if s.requireUser(w, r) != nil || w.Code != 401 {
		t.Fatalf("无效密钥不能因跳过会话查询被放行: %d", w.Code)
	}
	if _, err := st.Engine.Exec(`ALTER TABLE unavailable_kv RENAME TO kv`); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := s.lookupSession(jwt); err != nil || !ok {
		t.Fatalf("原签名会话未恢复: %v", err)
	}
	s.dropSession(id)
	if _, ok, err := s.lookupSession(jwt); err != nil || ok {
		t.Fatalf("已撤销 JWT 不得继续可用: %v", err)
	}
}

// TestIdentitySessionOwnerRecovery 在 t 的临时数据库保留真实会话，分别模拟用户消失和用户表短暂不可读。
// 管理入口和出站前复核必须区分 401 与 503，不能泄露表名或删除仍有效的会话；恢复后复用同一令牌。
// 不向上游发请求，测试结束由夹具销毁独立 schema 和会话。
func TestIdentitySessionOwnerRecovery(t *testing.T) {
	cfg, st, db := testGatewayStores(t)
	s := New(cfg, st, db)
	u, err := db.CreateUser(t.Context(), iam.Actor{Kind: "system"}, iam.UserInput{Email: "recover@example.test", Password: "local-password"})
	if err != nil {
		t.Fatal(err)
	}
	const id = "sess-owner-recovery"
	if !s.rememberSession(id, u.ID, u.SessionVersion) {
		t.Fatal("无法建立测试会话")
	}
	const path = "/v1/chat/completions"
	w := httptest.NewRecorder()
	missing := &auth.Principal{Kind: authz.KindSession, UserID: "absent-user"}
	if s.checkIdentityLimits(w, path, missing, "", 1, false) || w.Code != http.StatusUnauthorized {
		t.Fatalf("主体已删除的会话应被拒绝并提示重新登录，得到 %d", w.Code)
	}
	if _, err := db.Engine.Exec("ALTER TABLE users RENAME TO offline_users"); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest(http.MethodGet, "/auth/me", nil)
	r.Header.Set("Authorization", "Bearer "+id)
	w = httptest.NewRecorder()
	if s.requireUser(w, r) != nil || w.Code != 503 || !strings.Contains(w.Body.String(), "authz_unavailable") || strings.Contains(w.Body.String(), "users") {
		t.Fatalf("登录主体读取中断应返回脱敏的暂不可用，得到 %d %s", w.Code, w.Body.String())
	}
	w = httptest.NewRecorder()
	session := &auth.Principal{Kind: authz.KindSession, UserID: u.ID}
	if s.checkIdentityLimits(w, path, session, "", 1, false) || w.Code != 503 || !strings.Contains(w.Body.String(), "authz_unavailable") || strings.Contains(w.Body.String(), "users") {
		t.Fatalf("会话额度复核中断不应放行或泄露错误，得到 %d %s", w.Code, w.Body.String())
	}
	if _, err := db.Engine.Exec("ALTER TABLE offline_users RENAME TO users"); err != nil {
		t.Fatal(err)
	}
	w = httptest.NewRecorder()
	if p := s.requireUser(w, r); p == nil || p.UserID != u.ID {
		t.Fatalf("用户恢复后原会话应自动恢复，得到 %d %s", w.Code, w.Body.String())
	}
}

// TestIdentityKeyDependencyRecovery 用 t 的私有库建立经过项目、团队和组织的密钥。
// 逐层模拟额度复核失败，任何一层都不得降级为跳过校验或永久注销；恢复后同一主体应可继续访问。
// 每轮立即恢复表名，夹具清理所有测试主体、临时库及服务。
func TestIdentityKeyDependencyRecovery(t *testing.T) {
	f := newPermFixture(t)
	ctx := t.Context()
	actor := iam.Actor{Kind: "system"}
	project, err := f.db.CreateProject(ctx, actor, iam.ProjectInput{TeamID: f.teamA.ID, Name: "recover-identity"})
	if err != nil {
		t.Fatal(err)
	}
	k, _, err := f.db.CreateKey(ctx, actor, iam.KeyInput{OwnerType: iam.OwnerPersonal, UserID: f.teamMember.user.ID, TeamID: f.teamA.ID, ProjectID: project.ID})
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{IAM: f.db}
	p := &auth.Principal{Kind: authz.KindKey, KeyID: k.ID, Key: k, UserID: f.teamMember.user.ID, Hash: k.TokenHash}
	if err := s.keyBudgetOK(ctx, p); err != nil || p.OrgID != f.orgA.ID {
		t.Fatalf("正常密钥应完整解析至组织，得到 %q 和 %v", p.OrgID, err)
	}
	// 表名仅取自固定清单。改名只影响该用例的临时 schema，不修改测试主体或消费。
	for _, table := range []string{"api_keys", "users", "projects", "teams", "organizations"} {
		if _, err := f.db.Engine.Exec("ALTER TABLE " + table + " RENAME TO offline_dependency"); err != nil {
			t.Fatal(err)
		}
		w := httptest.NewRecorder()
		allowed := s.checkIdentityLimits(w, "/v1/chat/completions", p, "", 1, false)
		if _, err := f.db.Engine.Exec("ALTER TABLE offline_dependency RENAME TO " + table); err != nil {
			t.Fatal(err)
		}
		if allowed || w.Code != 503 || !strings.Contains(w.Body.String(), "authz_unavailable") || strings.Contains(w.Body.String(), table) {
			t.Fatalf("%s 中断时未安全拒绝，得到 %d %s", table, w.Code, w.Body.String())
		}
		p.OrgID = ""
		if err := s.keyBudgetOK(ctx, p); err != nil || p.OrgID != f.orgA.ID {
			t.Fatalf("%s 恢复后原密钥不能恢复完整归属，得到 %q 和 %v", table, p.OrgID, err)
		}
	}
}
