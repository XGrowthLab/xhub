package gateway

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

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
