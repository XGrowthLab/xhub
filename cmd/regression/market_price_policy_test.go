package regression

import (
	"encoding/json"
	"fmt"
	"github.com/sunqirui1987/xhub/internal/catalog"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

// policyOfficialFixture 生成与已核验 Haiku 4.5 快照相同的完整五维价；参数倍数仅用于本地冲突夹具，不请求外网。
func policyOfficialFixture(factor float64) map[string]any {
	details := map[string]any{}
	for key, value := range map[string]float64{"ncache": 1, "output": 5, "cache": .1, "c_cache": 1.25, "c_1h_cache": 2} {
		details[key] = map[string]any{"unit_name": "token", "unit_size": 1000000, "unit_price_usd": value * factor}
	}
	return map[string]any{"id": "policy-base", "issuer": map[string]any{"name": "Anthropic"}, "model_constraints": map[string]any{"context_length": 200000, "max_completion_tokens": 64000}, "pricing_rules_v2": []any{map[string]any{"input_range": []int{0, -1}, "output_range": []int{0, -1}, "details_v2": details}}}
}

// policyOfficialRates 返回适用于真实部署配置的已归一单价；生成失败即停止测试，没有共享状态。
func policyOfficialRates(t *testing.T, factor float64) []catalog.Rate {
	t.Helper()
	raw, _ := json.Marshal(policyOfficialFixture(factor))
	var row map[string]any
	_ = json.Unmarshal(raw, &row)
	rates, reason := catalog.MarketRates(row)
	if reason != "" {
		t.Fatal(reason)
	}
	return rates
}

// TestModelContractMarketPricePolicy 通过真实 HTTP、PG 和推理账单验证完整官网参考保护；时钟只在测试宿主注入。
// 覆盖自动匹配、错价阻断、显式重核、人工更新、未知/过期、越权/坏请求、事务回滚与撤销；harness 清理隔离 schema。
func TestModelContractMarketPricePolicy(t *testing.T) {
	before := catalog.PriceDocument{Version: 1, Models: catalog.CostMap(), Providers: catalog.Providers(), Source: catalog.PriceSource(), GeneratedAt: catalog.PriceGeneratedAt()}
	t.Cleanup(func() { _, _ = catalog.ApplyDocument(before) })
	h := newHarness(t)
	var clock atomic.Int64
	clock.Store(time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC).Unix())
	h.gw.OfficialPriceClock = func() time.Time { return time.Unix(clock.Load(), 0) }
	admin := h.adminSession()
	tenant := h.provision(t, admin, "price-policy")
	var factor, state atomic.Int64
	factor.Store(1)
	// 来源状态在本地可控，失败不得改变部署价；完整价卡保留所有缓存 TTL。
	feed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if state.Load() == 3 {
			http.Error(w, "fixture unavailable", 503)
			return
		}
		row := policyOfficialFixture(float64(factor.Load()))
		if state.Load() == 2 {
			delete(row["pricing_rules_v2"].([]any)[0].(map[string]any)["details_v2"].(map[string]any), "output")
		}
		if state.Load() == 1 {
			row["id"] = "other-base"
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"status": true, "data": []any{row}})
	}))
	defer feed.Close()
	t.Setenv("XHUB_PRICE_FEED_URL", feed.URL)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	ids := map[string]string{}
	for _, name := range []string{"policy-auto", "policy-manual"} {
		row := h.ok("POST", "/model/new", admin, map[string]any{"model_name": name, "litellm_params": map[string]any{"model": "claude-haiku-4-5-20251001", "api_base": h.credentialAPIBase(), "api_key": "sk-policy-secret", "custom_llm_provider": "openai", "rates": policyOfficialRates(t, 2)}, "model_info": map[string]any{"base_model": "policy-base", "pricing_source": "manual", "transport": "bypass_openai_chat", "endpoint_types": []string{"chat"}}}).json()
		ids[name] = row["model_info"].(map[string]any)["id"].(string)
	}
	t.Cleanup(func() {
		for _, id := range ids {
			h.do("POST", "/model/delete", admin, map[string]any{"id": id})
		}
	})
	// 管理快照始终来自实际路由，找不到专属部署立即失败。
	preview := func(name string) map[string]any {
		t.Helper()
		for _, row := range listField(h.ok("GET", "/price/deployments", admin, nil).json(), "deployments") {
			if row["id"] == ids[name] {
				return row
			}
		}
		t.Fatalf("未找到 %s", name)
		return nil
	}
	// 策略和重核都通过冻结版本提交，不能以数据库直写替代管理员动作。
	policy := func(mode string) {
		t.Helper()
		p := preview("policy-auto")
		h.ok("POST", "/price/deployments/policy", admin, map[string]any{"id": p["id"], "version": p["version"], "mode": mode})
	}
	check := func() map[string]any {
		t.Helper()
		p := preview("policy-auto")
		return h.ok("POST", "/price/deployments/reference/check", admin, map[string]any{"id": p["id"], "version": p["version"], "reference_version": p["official_reference"].(map[string]any)["revision"]}).json()
	}
	reference := func(status string) {
		t.Helper()
		p := preview("policy-auto")
		h.ok("POST", "/price/deployments/reference", admin, map[string]any{"id": p["id"], "version": p["version"], "reference_version": p["official_reference"].(map[string]any)["revision"], "status": status, "source_url": "https://provider.example/pricing", "note": "Fixture reference review"})
	}
	// 用稳定真实 token 回执校验当前路由实际收费，提示词始终英文且每次唯一。
	sequence := 0
	cost := func(name string, multiple float64) {
		t.Helper()
		sequence++
		h.usageOverride("claude-haiku-4-5-20251001", map[string]any{"prompt_tokens": 12, "completion_tokens": 5})
		reply := h.ok("POST", "/v1/chat/completions", tenant.key, chatRequest(name, fmt.Sprintf("Verify reference billing %d.", sequence)))
		got := parseFloatOrZero(reply.header("x-litellm-response-cost"))
		if math.Abs(got-.000037*multiple) > 1e-10 {
			t.Fatalf("%s 实际费用 %g 预期 %g", name, got, .000037*multiple)
		}
	}
	history := func() []map[string]any {
		t.Helper()
		response := h.ok("GET", "/price/deployments/history?deployment_id="+ids["policy-auto"], admin, nil)
		if strings.Contains(string(mustJSON(response.json())), "sk-policy-secret") {
			t.Fatal("历史泄漏凭据")
		}
		return listField(response.json(), "items")
	}
	p := preview("policy-auto")
	if p["policy"].(map[string]any)["mode"] != "manual" || p["official_reference"].(map[string]any)["status"] != "verified" || p["current_official_comparison"].(map[string]any)["status"] != "conflict" {
		t.Fatalf("默认人工或现价/候选参考不正确: %v", p)
	}
	for _, path := range []string{"/price/deployments/policy", "/price/deployments/reference", "/price/deployments/reference/check"} {
		if r := h.do("POST", path, tenant.session, map[string]any{}); r.status != 403 {
			t.Fatal(r.describe())
		}
	}
	for _, body := range []map[string]any{{}, {"id": p["id"], "version": p["version"], "unknown": true}} {
		if r := h.do("POST", "/price/deployments/reference/check", admin, body); r.status != 400 {
			t.Fatal(r.describe())
		}
	}
	if r := h.do("POST", "/price/deployments/reference/check", admin, map[string]any{"id": p["id"], "version": "stale", "reference_version": p["official_reference"].(map[string]any)["revision"]}); r.status != 409 {
		t.Fatal(r.describe())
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
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	cost("policy-auto", 1)
	cost("policy-manual", 2)
	events := history()
	found := false
	for _, event := range events {
		if event["action"] == "price_auto_applied" {
			detail := event["detail"].(map[string]any)
			if len(detail["before"].(map[string]any)["rates"].([]any)) != 5 || len(detail["after"].(map[string]any)["rates"].([]any)) != 5 || detail["official_reference"].(map[string]any)["status"] != "verified" {
				t.Fatal("审计缺少完整五维价及官方来源")
			}
			found = true
		}
	}
	if !found {
		t.Fatal("缺自动调价历史")
	}
	count := len(events)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	if len(history()) != count {
		t.Fatal("重复同步重复写审计")
	}
	// Modelink 错价自动锁定，来源恢复也不抹掉已记录冲突，必须显式重核。
	factor.Store(2)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	cost("policy-auto", 1)
	if preview("policy-auto")["policy"].(map[string]any)["state"] != "official_conflict" {
		t.Fatal("错价未阻断")
	}
	factor.Store(1)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	if preview("policy-auto")["official_reference"].(map[string]any)["status"] != "conflict" {
		t.Fatal("来源刷新擦除冲突")
	}
	if check()["status"] != "verified" {
		t.Fatal("显式重核没有恢复匹配")
	}
	// 同一修订的两名核验者只能提交一次；旧窗口解除不能覆盖刚登记的人工冲突，真实PG事务保证串行CAS。
	stale := preview("policy-auto")
	revision := stale["official_reference"].(map[string]any)["revision"]
	doneReviews := make(chan int, 2)
	for _, note := range []string{"Reviewer A", "Reviewer B"} {
		go func(note string) {
			doneReviews <- h.do("POST", "/price/deployments/reference", admin, map[string]any{"id": stale["id"], "version": stale["version"], "reference_version": revision, "status": "conflict", "source_url": "https://provider.example/pricing", "note": note}).status
		}(note)
	}
	first, second := <-doneReviews, <-doneReviews
	if !((first == 200 && second == 409) || (first == 409 && second == 200)) {
		t.Fatalf("同修订并发结果 %d/%d", first, second)
	}
	if response := h.do("POST", "/price/deployments/reference", admin, map[string]any{"id": stale["id"], "version": stale["version"], "reference_version": revision, "status": "cleared", "source_url": "https://provider.example/pricing", "note": "Stale resolution"}); response.status != 409 {
		t.Fatal("旧窗口覆盖了新冲突: " + response.describe())
	}
	if response := h.do("POST", "/price/deployments/reference/check", admin, map[string]any{"id": stale["id"], "version": stale["version"], "reference_version": revision}); response.status != 409 {
		t.Fatal("旧重核覆盖了新修订: " + response.describe())
	}
	reference("conflict")
	if check()["status"] != "conflict" {
		t.Fatal("自动比较清除了人工锁定")
	}
	reference("cleared")
	if preview("policy-auto")["official_reference"].(map[string]any)["status"] != "unverified" {
		t.Fatal("解除人工冲突被自动认证")
	}
	check()
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	cost("policy-auto", 1)
	for _, value := range []int64{1, 2, 3} {
		state.Store(value)
		response := h.do("POST", "/reload/model_cost_map", admin, nil)
		if value == 3 && response.status < 400 {
			t.Fatal("来源失败被标成功")
		}
		if value != 3 && response.status != 200 {
			t.Fatal(response.describe())
		}
		cost("policy-auto", 1)
	}
	state.Store(0)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	// 过期引用立即阻断；只改变隔离宿主时钟，不改官方核验日期或生产环境。
	clock.Store(time.Date(2026, 12, 8, 0, 0, 0, 0, time.UTC).Unix())
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	if preview("policy-auto")["policy"].(map[string]any)["state"] != "official_expired" || check()["status"] != "expired" {
		t.Fatal("重核延长过期快照")
	}
	clock.Store(time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC).Unix())
	// 未知精确型号保持未知；恢复路由也需重新授权，API Key 不能代替型号证据。
	h.ok("POST", "/model/update", admin, map[string]any{"model_info": map[string]any{"id": ids["policy-auto"]}, "litellm_params": map[string]any{"model": "unknown-model"}})
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	if preview("policy-auto")["policy"].(map[string]any)["state"] != "deployment_changed" {
		t.Fatal("路由变更未撤销授权")
	}
	policy("auto_modelink")
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	if preview("policy-auto")["policy"].(map[string]any)["state"] != "official_unknown" {
		t.Fatal("未知型号自动获得核验")
	}
	h.ok("POST", "/model/update", admin, map[string]any{"model_info": map[string]any{"id": ids["policy-auto"], "pricing_source": "manual"}, "litellm_params": map[string]any{"model": "claude-haiku-4-5-20251001", "rates": policyOfficialRates(t, 2)}})
	policy("auto_modelink")
	if _, err := h.store.DB.Exec(`ALTER TABLE proxy_config ADD CONSTRAINT reject_auto_price_history CHECK (namespace <> 'deployment_price_history' OR value_json::jsonb->>'action' <> 'price_auto_applied') NOT VALID`); err != nil {
		t.Fatal(err)
	}
	if response := h.do("POST", "/reload/model_cost_map", admin, nil); response.status < 400 {
		t.Fatal("审计失败仍报告成功")
	}
	cost("policy-auto", 2)
	if status := h.ok("GET", "/schedule/model_cost_map_reload/status", admin, nil).json(); status["last_error"] != "market_auto_update_failed" {
		t.Fatal("没有事务失败状态")
	}
	if _, err := h.store.DB.Exec(`ALTER TABLE proxy_config DROP CONSTRAINT reject_auto_price_history`); err != nil {
		t.Fatal(err)
	}
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	cost("policy-auto", 1)
	// 明确人工确认可采用存在价差的供应商报价，既有账单不重算，自动冲突仍保留。
	policy("manual")
	factor.Store(2)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	p = preview("policy-auto")
	h.ok("POST", "/price/deployments/apply", admin, map[string]any{"items": []any{map[string]any{"id": p["id"], "version": p["version"]}}})
	cost("policy-auto", 2)
	cost("policy-manual", 2)
}

// TestModelContractMarketPricePolicyCancelInFlight 验证市场抓取等待期间撤销策略，旧请求返回后不能再调价。
// 使用本地阻塞来源与真实 HTTP/PG；所有路径释放等待通道，harness 清理数据库与监听服务。
func TestModelContractMarketPricePolicyCancelInFlight(t *testing.T) {
	h := newHarness(t)
	h.gw.OfficialPriceClock = func() time.Time { return time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC) }
	admin := h.adminSession()
	var blocked atomic.Bool
	entered, release := make(chan struct{}), make(chan struct{})
	var once sync.Once
	defer once.Do(func() { close(release) })
	feed := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if blocked.Load() {
			close(entered)
			<-release
		}
		row := policyOfficialFixture(1)
		row["id"] = "cancel-base"
		_ = json.NewEncoder(w).Encode(map[string]any{"status": true, "data": []any{row}})
	}))
	defer func() { once.Do(func() { close(release) }); feed.Close() }()
	t.Setenv("XHUB_PRICE_FEED_URL", feed.URL)
	h.ok("POST", "/reload/model_cost_map", admin, nil)
	created := h.ok("POST", "/model/new", admin, map[string]any{"model_name": "cancel-policy", "litellm_params": map[string]any{"model": "claude-haiku-4-5-20251001", "rates": policyOfficialRates(t, 2), "api_base": h.credentialAPIBase(), "api_key": "sk-test", "custom_llm_provider": "openai"}, "model_info": map[string]any{"base_model": "cancel-base", "pricing_source": "manual", "transport": "bypass_openai_chat", "endpoint_types": []string{"chat"}}}).json()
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
