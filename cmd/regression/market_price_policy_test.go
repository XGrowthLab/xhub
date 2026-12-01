package regression

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/catalog"
)

// TestModelContractMarketPricePolicy 验证真实网关和 PostgreSQL 上按部署授权、同供应商隔离及实际分档账单。
// 本地来源切换价格/缺项/下架，覆盖权限、旧版本、官方冲突、人工撤销、审计失败回滚；harness 清理 schema/服务。
func TestModelContractMarketPricePolicy(t *testing.T) {
	before := catalog.PriceDocument{Version: 1, Models: catalog.CostMap(), Providers: catalog.Providers(), Source: catalog.PriceSource(), GeneratedAt: catalog.PriceGeneratedAt()}
	t.Cleanup(func() { _, _ = catalog.ApplyDocument(before) })
	h := newHarness(t)
	admin := h.adminSession()
	tenant := h.provision(t, admin, "price-policy")
	var factor, state atomic.Int64
	factor.Store(1)
	// 本地来源按原价因子生成两档完整费率；状态用于确定性模拟下架、缺项和网络失败，不访问公网。
	feed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if state.Load() == 3 {
			http.Error(w, "fixture unavailable", 503)
			return
		}
		f := float64(factor.Load())
		unit := func(v float64) map[string]any {
			return map[string]any{"unit_name": "token", "unit_size": 1000000, "unit_price_usd": v}
		}
		details := map[string]any{"ncache": unit(f), "output": unit(5 * f), "cache": unit(.1 * f)}
		if state.Load() == 2 {
			delete(details, "output")
		}
		row := map[string]any{"id": "policy-base", "issuer": map[string]any{"name": "OpenAI"}, "model_constraints": map[string]any{"context_length": 100, "max_completion_tokens": 20}, "pricing_rules_v2": []any{
			map[string]any{"input_range": []int{0, 11}, "output_range": []int{0, -1}, "details_v2": details},
			map[string]any{"input_range": []int{11, -1}, "output_range": []int{0, -1}, "details_v2": map[string]any{"ncache": unit(2 * f), "output": unit(7.5 * f), "cache": unit(.2 * f)}},
		}}
		rows := []any{row}
		if state.Load() == 1 {
			rows = []any{map[string]any{"id": "other-base", "pricing_rules_v2": row["pricing_rules_v2"], "model_constraints": row["model_constraints"]}}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"status": true, "data": rows})
	}))
	defer feed.Close()
	t.Setenv("XHUB_PRICE_FEED_URL", feed.URL)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	ids := map[string]string{}
	for _, name := range []string{"policy-auto", "policy-manual"} {
		row := h.ok("POST", "/model/new", admin, map[string]any{"model_name": name, "litellm_params": map[string]any{"model": name, "api_base": h.credentialAPIBase(), "api_key": "sk-policy-secret", "custom_llm_provider": "openai"}, "model_info": map[string]any{"base_model": "policy-base", "transport": "bypass_openai_chat", "endpoint_types": []string{"chat"}}}).json()
		ids[name] = row["model_info"].(map[string]any)["id"].(string)
	}
	t.Cleanup(func() {
		for _, id := range ids {
			h.do("POST", "/model/delete", admin, map[string]any{"id": id})
		}
	})
	// 返回真实管理比较，找不到部署即失败；仅使用本测试 ID，避免依赖现存模型。
	preview := func(name string) map[string]any {
		t.Helper()
		for _, row := range listField(h.ok("GET", "/price/deployments", admin, nil).json(), "deployments") {
			if row["id"] == ids[name] {
				return row
			}
		}
		t.Fatalf("部署 %s 未出现在比较中", name)
		return nil
	}
	// 通过真实策略端点保存当前版本；不直接操作策略数据库。
	policy := func(mode string) {
		t.Helper()
		p := preview("policy-auto")
		h.ok("POST", "/price/deployments/policy", admin, map[string]any{"id": p["id"], "version": p["version"], "mode": mode})
	}
	// 使用固定 token 用量检查实时模型表和持久化价格生效；不同请求避免缓存干扰。
	sequence := 0
	upstreamModels := map[string]string{"policy-auto": "policy-auto", "policy-manual": "policy-manual"}
	cost := func(name string, wantFactor float64) {
		t.Helper()
		sequence++
		h.usageOverride(upstreamModels[name], map[string]any{"prompt_tokens": 12, "completion_tokens": 5})
		reply := h.ok("POST", "/v1/chat/completions", tenant.key, chatRequest(name, fmt.Sprintf("Verify automatic prices %d.", sequence)))
		got := parseFloatOrZero(reply.header("x-litellm-response-cost"))
		if math.Abs(got-.0000615*wantFactor) > 1e-10 {
			t.Fatalf("%s 实际费用 %g，应为 %g", name, got, .0000615*wantFactor)
		}
	}
	p := preview("policy-auto")
	if p["policy"].(map[string]any)["mode"] != "manual" || p["official_reference"].(map[string]any)["status"] != "unverified" {
		t.Fatalf("默认策略/官方核验被擅自启用: %v", p)
	}
	for _, path := range []string{"/price/deployments/policy", "/price/deployments/reference"} {
		if r := h.do("POST", path, tenant.session, map[string]any{}); r.status != 403 {
			t.Fatalf("普通用户可变更 %s: %s", path, r.describe())
		}
	}
	if r := h.do("GET", "/price/deployments/history?deployment_id="+ids["policy-auto"], tenant.session, nil); r.status != 403 {
		t.Fatal(r.describe())
	}
	if r := h.do("POST", "/price/deployments/policy", admin, map[string]any{"id": p["id"], "version": p["version"], "mode": "official"}); r.status != 400 {
		t.Fatal(r.describe())
	}
	if r := h.do("POST", "/price/deployments/policy", admin, map[string]any{"id": p["id"], "version": "stale", "mode": "auto_modelink"}); r.status != 409 {
		t.Fatal(r.describe())
	}
	policy("auto_modelink")
	factor.Store(2)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	cost("policy-auto", 2)
	cost("policy-manual", 1)
	// 历史只能追加，重复同步不会制造重复调价事件；每个事件保留新旧完整费率且不含凭据。
	history := func() []map[string]any {
		t.Helper()
		response := h.ok("GET", "/price/deployments/history?deployment_id="+ids["policy-auto"], admin, nil)
		if strings.Contains(string(mustJSON(response.json())), "sk-policy-secret") {
			t.Fatal("调价历史泄漏凭据")
		}
		return listField(response.json(), "items")
	}
	events := history()
	if len(events) != 2 || events[0]["action"] != "price_auto_applied" {
		t.Fatalf("缺少授权与自动调价历史: %v", events)
	}
	detail := events[0]["detail"].(map[string]any)
	if len(detail["before"].(map[string]any)["tiers"].([]any)) != 2 || len(detail["after"].(map[string]any)["tiers"].([]any)) != 2 {
		t.Fatal("审计没有完整前后两档快照")
	}
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	if len(history()) != 2 {
		t.Fatal("重复同步产生重复价格审计")
	}
	// 本地官方差异阻断跨越后续来源更新；解除只是未核验，不赋予官方认证。
	reference := func(status string) {
		t.Helper()
		p := preview("policy-auto")
		h.ok("POST", "/price/deployments/reference", admin, map[string]any{"id": p["id"], "version": p["version"], "reference_version": p["official_reference"].(map[string]any)["revision"], "status": status, "source_url": "https://provider.example/pricing", "note": "Fixture reference review"})
	}
	reference("conflict")
	factor.Store(3)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	cost("policy-auto", 2)
	if preview("policy-auto")["policy"].(map[string]any)["state"] != "official_conflict" {
		t.Fatal("新来源清除了本地官方冲突")
	}
	reference("cleared")
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	cost("policy-auto", 3)
	if preview("policy-auto")["official_reference"].(map[string]any)["status"] != "unverified" {
		t.Fatal("人工解除被误标官方核验通过")
	}
	for _, value := range []int64{1, 2, 3} {
		state.Store(value)
		response := h.do("POST", "/reload/model_cost_map", admin, nil)
		if value == 3 && response.status < 400 {
			t.Fatal("来源失败被标成功")
		}
		if value != 3 && response.status != 200 {
			t.Fatal(response.describe())
		}
		cost("policy-auto", 3)
	}
	state.Store(0)
	factor.Store(4)
	// 人工编辑路由之后，旧授权必须失效，即使模型基准及价格未变。
	h.ok("POST", "/model/update", admin, map[string]any{"model_info": map[string]any{"id": ids["policy-auto"]}, "litellm_params": map[string]any{"model": "policy-other-upstream"}})
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	if preview("policy-auto")["policy"].(map[string]any)["state"] != "deployment_changed" {
		t.Fatal("编辑路由后仍沿用旧自动授权")
	}
	policy("auto_modelink")
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	upstreamModels["policy-auto"] = "policy-other-upstream"
	cost("policy-auto", 4)
	// 审计写入失败必须回滚新价格及策略 Guard，后续正常重试才可提交。
	if _, err := h.store.DB.Exec(`ALTER TABLE proxy_config ADD CONSTRAINT reject_auto_price_history CHECK (namespace <> 'deployment_price_history' OR value_json::jsonb->>'action' <> 'price_auto_applied') NOT VALID`); err != nil {
		t.Fatal(err)
	}
	factor.Store(5)
	if response := h.do("POST", "/reload/model_cost_map", admin, nil); response.status < 400 {
		t.Fatal("审计失败仍报告成功")
	}
	cost("policy-auto", 4)
	if status := h.ok("GET", "/schedule/model_cost_map_reload/status", admin, nil).json(); status["last_error"] != "market_auto_update_failed" {
		t.Fatalf("缺少自动调价事务失败原因: %v", status)
	}
	if _, err := h.store.DB.Exec(`ALTER TABLE proxy_config DROP CONSTRAINT reject_auto_price_history`); err != nil {
		t.Fatal(err)
	}
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	cost("policy-auto", 5)
	policy("manual")
	factor.Store(6)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	if preview("policy-auto")["policy"].(map[string]any)["mode"] != "manual" {
		t.Fatal("撤销自动策略未生效")
	}
	cost("policy-manual", 1)
	cost("policy-auto", 5)
}

// TestModelContractMarketPricePolicyCancelInFlight 验证市场抓取等待期间撤销策略，旧请求返回后不能再调价。
// 使用本地阻塞来源与真实 HTTP/PG；所有路径释放等待通道，harness 清理数据库与监听服务。
func TestModelContractMarketPricePolicyCancelInFlight(t *testing.T) {
	h := newHarness(t)
	admin := h.adminSession()
	var blocked atomic.Bool
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	defer once.Do(func() { close(release) })
	feed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		factor := 1
		if blocked.Load() {
			close(entered)
			<-release
			factor = 2
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"status": true, "data": []any{map[string]any{"id": "cancel-base", "model_constraints": map[string]any{"context_length": 100}, "pricing_rules_v2": []any{map[string]any{"input_range": []int{0, -1}, "output_range": []int{0, -1}, "details_v2": map[string]any{
			"ncache": map[string]any{"unit_name": "token", "unit_size": 1000000, "unit_price_usd": factor}, "output": map[string]any{"unit_name": "token", "unit_size": 1000000, "unit_price_usd": factor * 3},
		}}}}}})
	}))
	defer func() { once.Do(func() { close(release) }); feed.Close() }()
	t.Setenv("XHUB_PRICE_FEED_URL", feed.URL)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	created := h.ok("POST", "/model/new", admin, map[string]any{"model_name": "cancel-policy", "litellm_params": map[string]any{"model": "cancel-policy", "api_base": h.credentialAPIBase(), "api_key": "sk-test", "custom_llm_provider": "openai"}, "model_info": map[string]any{"base_model": "cancel-base", "transport": "bypass_openai_chat", "endpoint_types": []string{"chat"}}}).json()
	id := created["model_info"].(map[string]any)["id"].(string)
	t.Cleanup(func() { h.do("POST", "/model/delete", admin, map[string]any{"id": id}) })
	// 当前部署只有一条，始终通过管理比较取得版本，不绕过接口更新策略。
	preview := func() map[string]any {
		t.Helper()
		for _, row := range listField(h.ok("GET", "/price/deployments", admin, nil).json(), "deployments") {
			if row["id"] == id {
				return row
			}
		}
		t.Fatal("缺少撤销策略部署")
		return nil
	}
	p := preview()
	h.ok("POST", "/price/deployments/policy", admin, map[string]any{"id": id, "version": p["version"], "mode": "auto_modelink"})
	blocked.Store(true)
	done := make(chan int, 1)
	go func() { done <- h.do("POST", "/reload/model_cost_map", admin, nil).status }()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("来源抓取未进入等待")
	}
	p = preview()
	h.ok("POST", "/price/deployments/policy", admin, map[string]any{"id": id, "version": p["version"], "mode": "manual"})
	once.Do(func() { close(release) })
	select {
	case status := <-done:
		if status != 200 {
			t.Fatalf("同步响应=%d", status)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("撤销后同步未完成")
	}
	p = preview()
	if p["changed"] != true || p["policy"].(map[string]any)["mode"] != "manual" {
		t.Fatalf("旧在途请求重启自动策略或改价: %v", p)
	}
	events := listField(h.ok("GET", "/price/deployments/history?deployment_id="+id, admin, nil).json(), "items")
	for _, event := range events {
		if event["action"] == "price_auto_applied" {
			t.Fatal("撤销后仍产生自动调价记录")
		}
	}
}
