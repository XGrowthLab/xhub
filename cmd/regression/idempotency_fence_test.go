package regression

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/gateway"
)

// TestIdempotencyFenceAcrossInstances 在不接入 Redis 时验证跨实例重试也受数据库保护。
// 参数 t 为测试上下文；用独立 PostgreSQL、两个 HTTP 网关和本机上游验证只扣一次，夹具自动回收资源。
func TestIdempotencyFenceAcrossInstances(t *testing.T) {
	testIdempotencyFenceAcrossInstances(t, false)
}

// testIdempotencyFenceAcrossInstances 供 PostgreSQL 单库和 Redis 联用两条回归复用。
// 参数 t 注册资源清理，withRedis 决定是否启动专用 Redis；无返回值。两台网关只共享存储，不共享响应缓存。
// 通过真实 HTTP 验证首次计费、同键重放与冲突均不二次调用、不同键可重新计费；失败终止本例。
func testIdempotencyFenceAcrossInstances(t *testing.T, withRedis bool) {
	t.Helper()
	t.Setenv("XHUB_USAGE_SPOOL_DIR", "")
	if withRedis {
		isolatedSpendRedis(t)
	} else {
		t.Setenv("XHUB_REGRESSION_REDIS_URL", "")
	}
	const model = "restart-idempotent"
	h := newHarness(t, chatDeployment(model))
	admin := h.adminSession()
	scope := h.openScope(t, admin, model)
	initial := h.moneyOf(t, scope)
	body := chatRequest(model, "Test idempotent retry.")
	body["stream"] = false
	headers := map[string]string{"Idempotency-Key": "restart-fixture"}
	first := h.doHeaders(http.MethodPost, "/chat/completions", scope.key, body, headers)
	if first.status != http.StatusOK || len(h.upstreamCalls()) != 1 {
		t.Fatalf("第一次请求未完成: status=%d calls=%d", first.status, len(h.upstreamCalls()))
	}
	h.flushSpend()
	before := h.moneyOf(t, scope)
	cost := expectedCost()
	if cost <= 0 || !before.grewBy(initial, cost) || !nearlyEqual(parseFloatOrZero(first.header("x-litellm-response-cost")), cost) {
		t.Fatalf("首次费用头或五层结算错误: 初始=%+v 当前=%+v 预期=%v 费用头=%q", initial, before, cost, first.header("x-litellm-response-cost"))
	}
	fresh := gateway.New(h.gw.Cfg, h.store, h.db)
	t.Cleanup(func() {
		_ = fresh.CloseUsageSpool()
		if fresh.Live != nil {
			_ = fresh.Live.Close()
		}
	})
	if withRedis && (h.gw.Live == nil || fresh.Live == nil) {
		t.Fatal("两台网关都必须连接专用 Redis，不能静默回退单库路径")
	}
	peer := &harness{t: t, server: httptest.NewServer(fresh.Handler())}
	t.Cleanup(peer.server.Close)
	replay := peer.doHeaders(http.MethodPost, "/chat/completions", scope.key, body, headers)
	fresh.FlushSpend()
	after := h.moneyOf(t, scope)
	if replay.status != http.StatusConflict || !strings.Contains(replay.text(), "idempotency_result_unavailable") || strings.Contains(replay.text(), "regression-ok") || len(h.upstreamCalls()) != 1 || !after.same(before) {
		t.Fatalf("新实例同一幂等键重放结果错误: status=%d calls=%d before=%+v after=%+v", replay.status, len(h.upstreamCalls()), before, after)
	}
	// 幂等拒绝也必须产生本次独立的零费用失败日志，不能只检查余额未变化。
	id := replay.header("x-litellm-call-id")
	if id == "" || id == first.header("x-litellm-call-id") {
		t.Fatal("跨实例拒绝缺少独立调用 ID")
	}
	entry := logDetail(t, h, admin, id)
	metadata, _ := entry["metadata"].(map[string]any)
	spend, ok := entry["spend"].(float64)
	if entry["status"] != "error" || !ok || spend != 0 || fmt.Sprint(metadata["http_status"]) != "409" {
		t.Fatalf("跨实例拒绝日志或费用错误: %v", entry)
	}
	// 既覆盖空正文边界，也要验证合法的新提示词不会被误认成原请求或绕开持久化保护。
	for _, changed := range []any{nil, chatRequest(model, "A different prompt.")} {
		conflict := peer.doHeaders(http.MethodPost, "/chat/completions", scope.key, changed, headers)
		fresh.FlushSpend()
		if conflict.status != http.StatusConflict || !strings.Contains(conflict.text(), "idempotency_conflict") || len(h.upstreamCalls()) != 1 || !h.moneyOf(t, scope).same(before) {
			t.Fatalf("同键不同正文未零费用拒绝: status=%d body=%s calls=%d", conflict.status, conflict.text(), len(h.upstreamCalls()))
		}
	}
	headers["Idempotency-Key"] = "another-fixture"
	newResult := peer.doHeaders(http.MethodPost, "/chat/completions", scope.key, body, headers)
	fresh.FlushSpend()
	if newResult.status != http.StatusOK || len(h.upstreamCalls()) != 2 || !h.moneyOf(t, scope).grewBy(before, cost) || len(h.successRows(t, admin, model)) != 2 {
		t.Fatalf("新幂等键未独立结算一次: status=%d calls=%d", newResult.status, len(h.upstreamCalls()))
	}
}

// TestIdempotencyStorageFailureUsesAnthropicEnvelope 验证幂等存储故障遵循 Messages 协议的错误格式。
// 使用隔离 PostgreSQL 和真实网关，注入数据库约束并核对失败响应、零上游调用；清理由隔离 schema 完成。
func TestIdempotencyStorageFailureUsesAnthropicEnvelope(t *testing.T) {
	t.Setenv("XHUB_USAGE_SPOOL_DIR", "")
	t.Setenv("XHUB_REGRESSION_REDIS_URL", "")
	h := newHarness(t, chatDeployment("fence-anthropic"))
	scope := h.openScope(t, h.adminSession(), "fence-anthropic")
	if _, err := h.db.Engine.Exec(`ALTER TABLE inference_idempotency_fences ADD CONSTRAINT reject_anthropic_fence CHECK (false)`); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("POST", "/v1/messages", strings.NewReader(`{"model":"fence-anthropic","messages":[{"role":"user","content":"Hello"}],"max_tokens":16}`))
	r.Header.Set("Authorization", "Bearer "+scope.key)
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Idempotency-Key", "anthropic-fault")
	w := httptest.NewRecorder()
	h.gw.Handler().ServeHTTP(w, r)
	var body map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
		t.Fatalf("错误响应不是 JSON: %v", err)
	}
	errorBody, _ := body["error"].(map[string]any)
	if w.Code != 503 || body["type"] != "error" || errorBody["type"] != "idempotency_unavailable" || len(h.upstreamCalls()) != 0 {
		t.Fatalf("存储失败未按 Messages 协议返回或调用了上游: status=%d body=%v calls=%d", w.Code, body, len(h.upstreamCalls()))
	}
}

// TestIdempotencySlowStorageFailsClosed 验证幂等持久化卡顿时及时拒绝，不能调用上游。
// 使用隔离 PostgreSQL 的触发器模拟慢写，验证真实 HTTP 状态、时延和调用次数；schema 自动清理。
func TestIdempotencySlowStorageFailsClosed(t *testing.T) {
	t.Setenv("XHUB_USAGE_SPOOL_DIR", "")
	t.Setenv("XHUB_REGRESSION_REDIS_URL", "")
	h := newHarness(t, chatDeployment("fence-slow"))
	scope := h.openScope(t, h.adminSession(), "fence-slow")
	_, err := h.db.Engine.Exec(`CREATE FUNCTION test_slow_fence() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(5); RETURN NEW; END $$`)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.db.Engine.Exec(`CREATE TRIGGER slow_fence BEFORE INSERT ON inference_idempotency_fences FOR EACH ROW EXECUTE FUNCTION test_slow_fence()`); err != nil {
		t.Fatal(err)
	}
	r := httptest.NewRequest("POST", "/chat/completions", strings.NewReader(`{"model":"fence-slow","messages":[{"role":"user","content":"Hello"}]}`))
	r.Header.Set("Authorization", "Bearer "+scope.key)
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Idempotency-Key", "slow-storage")
	w := httptest.NewRecorder()
	start := time.Now()
	h.gw.Handler().ServeHTTP(w, r)
	if elapsed := time.Since(start); w.Code != 503 || elapsed > 4*time.Second || len(h.upstreamCalls()) != 0 {
		t.Fatalf("慢存储应及时拒绝且不能调用上游: status=%d elapsed=%s calls=%d", w.Code, elapsed, len(h.upstreamCalls()))
	}
}

// TestIdempotencyFenceStorageFailure 验证幂等标识无法登记时拒绝请求，不能调用上游或产生费用。
// 前置私有 PostgreSQL、本机假上游及一次真实网关处理；约束和隔离 schema 由清理函数删除。
func TestIdempotencyFenceStorageFailure(t *testing.T) {
	t.Setenv("XHUB_USAGE_SPOOL_DIR", "")
	h := newHarness(t, chatDeployment("fence-storage-failure"))
	admin := h.adminSession()
	scope := h.openScope(t, admin, "fence-storage-failure")
	if _, err := h.db.Engine.Exec(`ALTER TABLE inference_idempotency_fences ADD CONSTRAINT test_reject_fence CHECK (false)`); err != nil {
		t.Fatalf("注入存储失败: %v", err)
	}
	t.Cleanup(func() {
		if _, err := h.db.Engine.Exec(`ALTER TABLE inference_idempotency_fences DROP CONSTRAINT test_reject_fence`); err != nil {
			t.Errorf("清理测试约束: %v", err)
		}
	})
	before := h.moneyOf(t, scope)
	r := httptest.NewRequest("POST", "/chat/completions", strings.NewReader(`{"model":"fence-storage-failure","messages":[{"role":"user","content":"Test storage failure."}]}`))
	r.Header.Set("Authorization", "Bearer "+scope.key)
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("Idempotency-Key", "unavailable-fixture")
	result := httptest.NewRecorder()
	h.gw.Handler().ServeHTTP(result, r)
	h.flushSpend()
	after := h.moneyOf(t, scope)
	if result.Code != 503 || !strings.Contains(result.Body.String(), "idempotency_unavailable") || len(h.upstreamCalls()) != 0 || before.key != after.key {
		t.Fatalf("存储失败未安全拒绝: status=%d calls=%d key_before=%v key_after=%v", result.Code, len(h.upstreamCalls()), before.key, after.key)
	}
	if id := result.Header().Get("x-litellm-call-id"); id == "" {
		t.Fatal("存储故障拒绝缺少调用 ID")
	} else {
		entry := logDetail(t, h, admin, id)
		if entry["status"] != "error" || parseFloatOrZero(fmt.Sprint(entry["spend"])) != 0 || fmt.Sprint(entry["metadata"].(map[string]any)["http_status"]) != "503" {
			t.Fatalf("存储故障拒绝日志或费用错误: %v", entry)
		}
	}
}
