package regression

import (
	"bytes"
	"net/http"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/router"
)

// TestRoutePreviewMatchesInference 验证组织/团队/密钥继承的预览和真实推理对应，预览不外发、不计费、不消耗限流。
// 前置私有 PostgreSQL、独立 Redis、真实网关及本地上游；显式模板/草稿仍拒绝密钥管理权限。
// harness 删除整个私有 schema 并关闭服务，无外部凭据或已有用户数据。
func TestRoutePreviewMatchesInference(t *testing.T) {
	const model = "preview-correspondence"
	h := newHarness(t, deployment(model, "openai/preview-a", nil), deployment(model, "openai/preview-b", nil))
	admin := h.adminSession()
	c := h.openScope(t, admin, "preview-correspondence")
	// makeTemplate 生成确定性模板；name 为名称，chosen 为唯一正权重部署，返回 ID，私有 schema 清理。
	makeTemplate := func(name, chosen string) string {
		weights := map[string]float64{"preview-a": 0, "preview-b": 0}
		weights[chosen] = 1
		return routeTemplate(t, h, admin, name, routeTemplateBody([]any{map[string]any{"model": model, "strategy": "traffic-split", "allocations": routeAllocations(weights)}}, 1, 60, 0, 0))
	}
	org, team, key := makeTemplate("preview org", "preview-a"), makeTemplate("preview team", "preview-b"), makeTemplate("preview key", "preview-a")
	// preview 核对指定凭据的来源及可用部署，并用前后快照验证只读；返回无，无独立资源。
	preview := func(credential, id, source, chosen string) {
		t.Helper()
		before := h.moneyOf(t, c)
		mark := len(h.upstreamCalls())
		for i := 0; i < 3; i++ {
			out := h.ok(http.MethodPost, "/route_template/preview", credential, map[string]any{"model_name": model, "endpoint_id": "chat"}).json()
			if out["template_id"] != id || out["source"] != source {
				t.Fatalf("预览归属不一致 want=%s/%s got=%v", id, source, out)
			}
			if chosen != "" {
				available := []string{}
				for _, row := range listField(out, "data") {
					if reason, _ := row["excluded_reason"].(string); reason == "" {
						available = append(available, stringField(row, "deployment_id"))
					}
				}
				if len(available) != 1 || available[0] != chosen {
					t.Fatalf("预览可用部署=%v want=%s", available, chosen)
				}
			}
		}
		if len(h.upstreamCalls()) != mark || !h.moneyOf(t, c).same(before) {
			t.Fatal("预览外发或改变账单")
		}
	}
	for _, b := range []struct{ scope, id, template, chosen string }{{"organization", c.orgID, org, "preview-a"}, {"team", c.teamID, team, "preview-b"}} {
		bindTemplate(t, h, admin, b.scope, b.id, b.template)
		preview(c.key, b.template, b.scope, b.chosen)
		preview(c.session, b.template, b.scope, b.chosen)
		h.assertBilled(t, c, admin, model, "key-"+b.scope, []string{b.chosen})
		h.resetUpstream()
		r := h.ok(http.MethodPost, "/v1/chat/completions", c.session, chatRequest(model, "session-"+b.scope))
		if calls := h.upstreamCalls(); len(calls) != 1 || calls[0].Body["model"] != b.chosen || parseFloatOrZero(r.header("x-litellm-response-cost")) <= 0 {
			t.Fatalf("会话推理偏离预览或未计费: %v %s", calls, r.describe())
		}
	}
	// 无上限的密钥也累计窗口用量。另发新密钥再设 RPM=1，隔离前面真实推理的计数，
	// 不清Redis桶；计数序列在安全分钟区间启动，避免CI恰在分钟重置时把正常放行误报为限流失效。
	c.key, c.keyID = h.issueKey(t, c.session, c.teamID, c.projectID, "preview-fresh-window")
	c.keySecret = c.key
	bindTemplate(t, h, admin, "key", c.keyID, key)
	h.ok(http.MethodPost, "/key/update", admin, map[string]any{"key": c.key, "rpm_limit": 1, "tpm_limit": 100})
	waitForRateTestMinute(t)
	preview(c.key, key, "key", "preview-a")
	h.assertBilled(t, c, admin, model, "key-priority", []string{"preview-a"})
	preview(c.key, key, "key", "preview-a")
	assertAcceptanceRejected(t, h, admin, c, model, "key-window-exhausted", http.StatusTooManyRequests, "rpm_limit")
	preview(c.session, team, "team", "preview-b")
	personal := h.keyWith(t, c.session, map[string]any{"key_alias": "preview-personal"})
	preview(personal, team, "team", "preview-b")
	for _, input := range []map[string]any{{"model_name": model, "endpoint_id": "chat", "template_id": key}, {"model_name": model, "endpoint_id": "chat", "body": routeTemplateBody([]any{}, 1, 60, 0, 0)}} {
		if r := h.do(http.MethodPost, "/route_template/preview", c.key, input); r.status != 403 {
			t.Fatalf("密钥获得模板管理权限: %s", r.describe())
		}
	}
	for _, input := range []map[string]any{{"model_name": model, "endpoint_id": "unknown"}, {"model_name": "", "endpoint_id": "chat"}} {
		if r := h.do(http.MethodPost, "/route_template/preview", c.session, input); r.status != 400 {
			t.Fatalf("非法预览输入未返回400: %s", r.describe())
		}
	}
	if r := h.do(http.MethodPost, "/route_template/preview", "", map[string]any{"model_name": model, "endpoint_id": "chat"}); r.status != 401 {
		t.Fatalf("匿名预览未拒绝: %s", r.describe())
	}
	h.ok(http.MethodPost, "/key/update", admin, map[string]any{"key": c.key, "models": []string{"another-model"}})
	if r := h.do(http.MethodPost, "/route_template/preview", c.key, map[string]any{"model_name": model, "endpoint_id": "chat"}); r.status != 403 {
		t.Fatalf("预览绕过模型名单: %s", r.describe())
	}
}

// TestRoutePreviewHealthyFallback 验证原部署全部冷却时，预览提示首个健康回退，实际请求只调用该备用。
// 参数 t 提供测试上下文；用真实 Chat、私有 Redis 及 PostgreSQL 验证只读、禁用回退和不可见目标，夹具回收数据及进程。
func TestRoutePreviewHealthyFallback(t *testing.T) {
	redis := isolatedSpendRedis(t)
	const model, fallback = "preview-main-cooled", "preview-healthy-fallback"
	h := newHarness(t, deployment(model, "preview-cooled-a", nil), deployment(model, "preview-cooled-b", nil), deployment(fallback, "preview-healthy", nil))
	admin := h.adminSession()
	scope := h.openScope(t, admin, "preview-healthy-fallback")
	body := routeTemplateBody([]any{}, 1, 60, 1, 60)
	body["fallbacks"] = []any{map[string]any{model: []string{fallback}}}
	bindTemplate(t, h, admin, "key", scope.keyID, routeTemplate(t, h, admin, "healthy first fallback", body))
	for _, dep := range h.gw.Cfg.ModelList {
		if dep.ModelName == model {
			if err := redis.Set(t.Context(), "xhub:cooldown:"+router.CooldownID(dep), "1", time.Minute).Err(); err != nil {
				t.Fatal(err)
			}
		}
	}
	before := h.moneyOf(t, scope)
	path := "/route_template/preview"
	input := map[string]any{"model_name": model, "endpoint_id": "chat"}
	preview := h.ok(http.MethodPost, path, scope.key, input).json()
	if preview["initial_fallback_model"] != fallback {
		t.Fatalf("健康回退未优先: %v", preview)
	}
	for _, row := range listField(preview, "data") {
		if row["excluded_reason"] != "deployment is cooling down" || row["cooldown_bypassed"] == true {
			t.Fatalf("健康回退可用时不应恢复主候选: %v", row)
		}
	}
	native := chatRequest(model, "Confirm the first route without fallback.")
	native["disable_fallbacks"] = true
	input["request"] = native
	disabled := h.ok(http.MethodPost, path, scope.key, input).json()
	if len(listField(disabled, "data")) != 2 || disabled["initial_fallback_model"] != nil || listField(disabled, "data")[0]["cooldown_bypassed"] != true {
		t.Fatalf("请求禁用回退时应保留原模型资格: %v", disabled)
	}
	if len(h.upstreamCalls()) != 0 || !h.moneyOf(t, scope).same(before) {
		t.Fatal("预览不应调用上游或改变费用")
	}
	h.ok(http.MethodPost, "/v1/chat/completions", scope.key, chatRequest(model, "Send through the healthy fallback."))
	if calls := h.upstreamSince(0); len(calls) != 1 || calls[0] != "preview-healthy" {
		t.Fatalf("真实首发偏离预览: %v", calls)
	}
	h.ok(http.MethodPost, "/key/update", admin, map[string]any{"key": scope.key, "models": []string{model}})
	delete(input, "request")
	hidden := h.ok(http.MethodPost, path, scope.key, input).json()
	if hidden["initial_fallback_model"] != nil || len(h.upstreamCalls()) != 1 {
		t.Fatalf("预览暴露了不可见回退或产生了调用: %v", hidden)
	}
}

// TestRoutePreviewFallbackVisibility 验证真实预览列出有权限的回退目标且保留顺序。
// 前置隔离网关及三条回退，密钥只允许其中两条；核对结果与上游和账单副作用，测试 harness 回收 schema。
func TestRoutePreviewFallbackVisibility(t *testing.T) {
	h := newHarness(t)
	admin := h.adminSession()
	scope := h.openScope(t, admin, "preview-fallback-visibility")
	for _, name := range []string{"preview-main", "preview-first", "preview-hidden", "preview-last"} {
		addFlatPricedModel(t, h, admin, name, map[string]any{
			"input_cost_per_token": testInputRate, "output_cost_per_token": testOutputRate,
		}, "chat")
	}
	body := routeTemplateBody([]any{}, 1, 60, 0, 0)
	body["fallbacks"] = []any{map[string]any{"preview-main": []string{"preview-first", "preview-hidden", "preview-last"}}}
	template := routeTemplate(t, h, admin, "preview visible fallback", body)
	bindTemplate(t, h, admin, "key", scope.keyID, template)
	h.ok(http.MethodPost, "/key/update", admin, map[string]any{
		"key": scope.key, "models": []string{"preview-main", "preview-first", "preview-last"},
	})
	before := h.moneyOf(t, scope)
	result := h.ok(http.MethodPost, "/route_template/preview", scope.key, map[string]any{
		"model_name": "preview-main", "endpoint_id": "chat",
	}).json()
	fallback, _ := result["fallback_policy"].(map[string]any)
	order, _ := fallback["fallbacks"].([]any)
	if len(order) != 2 || order[0] != "preview-first" || order[1] != "preview-last" {
		t.Fatalf("可见回退目标或顺序不正确: %v", fallback)
	}
	if len(h.upstreamCalls()) != 0 || !h.moneyOf(t, scope).same(before) {
		t.Fatal("回退预览不应调用上游或改变消费")
	}
}

// TestRoutePreviewAuthorizedKeyID 验证管理员和持有人可用密钥 ID 预览生效路由，不能混入草稿、绕过停用状态或跨用户读取。
// 参数 t 提供测试上下文，真实网关、数据库与本地上游由独立 harness 建立并清理；核对结果不含凭据、不计费且无出站。
func TestRoutePreviewAuthorizedKeyID(t *testing.T) {
	const model, path = "preview-key-model", "/route_template/preview"
	dep := deployment(model, "openai/preview-a", nil)
	dep.ModelInfo["endpoint_types"] = []string{"chat", "responses", "messages"}
	h := newHarness(t, dep)
	admin := h.adminSession()
	c := h.openScope(t, admin, "preview-key-owner")
	other := h.provision(t, admin, "unrelated-user")
	id := routeTemplate(t, h, admin, "effective key template", routeTemplateBody([]any{}, 1, 60, 0, 0))
	bindTemplate(t, h, admin, "team", c.teamID, id)
	input := map[string]any{"key_id": c.keyID, "model_name": model, "endpoint_id": "chat", "request": chatRequest(model, "Hello")}
	before, mark := h.moneyOf(t, c), len(h.upstreamCalls())
	for _, source := range []string{"team", "key"} {
		if source == "key" {
			bindTemplate(t, h, admin, "key", c.keyID, id)
		}
		for _, caller := range []string{admin, c.session} {
			response := h.ok(http.MethodPost, path, caller, input)
			out := response.json()
			if bytes.Contains(response.body, []byte(c.key)) || out["template_id"] != id || out["source"] != source || len(listField(out, "data")) != 1 {
				t.Fatalf("按密钥预览泄露凭据或生效路由不匹配，期望 %s/%s", source, id)
			}
		}
	}
	// 核实界面的样例进入同一协议编译器。此部署只能把标准入口转为 Chat，托管搜索必须被排除。
	for _, tc := range []struct {
		endpoint string
		request  map[string]any
		excluded bool
	}{
		{"messages", map[string]any{"model": model, "messages": []any{map[string]string{"role": "user", "content": "Hello"}}, "stream": true, "max_tokens": 64}, false},
		{"responses", map[string]any{"model": model, "input": "Hello", "tools": []any{map[string]any{"type": "function", "name": "lookup_status", "parameters": map[string]any{"type": "object", "properties": map[string]any{}}}}}, false},
		{"responses", map[string]any{"model": model, "input": "Hello", "tools": []any{map[string]string{"type": "web_search"}}}, true},
	} {
		out := h.ok(http.MethodPost, path, admin, map[string]any{"key_id": c.keyID, "model_name": model, "endpoint_id": tc.endpoint, "request": tc.request}).json()
		rows := listField(out, "data")
		if len(rows) != 1 || (stringField(rows[0], "excluded_reason") != "") != tc.excluded {
			t.Fatalf("%s 请求能力筛选与部署不符：%v", tc.endpoint, rows)
		}
	}
	if r := h.do(http.MethodPost, path, admin, map[string]any{"key_id": c.key, "model_name": model, "endpoint_id": "chat"}); r.status != 400 || bytes.Contains(r.body, []byte(c.key)) {
		t.Fatal("密钥预览应拒收明文且不得回显")
	}
	for name, field := range map[string]any{"body": map[string]any{}, "team_id": c.teamID, "organization_id": c.orgID, "template_id": id, "key_id": " "} {
		invalid := map[string]any{"key_id": c.keyID, "model_name": model, "endpoint_id": "chat"}
		invalid[name] = field
		if r := h.do(http.MethodPost, path, admin, invalid); r.status != 400 {
			t.Fatalf("非法覆盖 %s 返回 %d，预期 400", name, r.status)
		}
	}
	if r := h.do(http.MethodPost, path, other.session, input); r.status != 404 {
		t.Fatalf("跨组织读取返回 %d，预期 404", r.status)
	}
	if r := h.do(http.MethodPost, path, c.key, input); r.status != 403 {
		t.Fatalf("密钥代替管理会话返回 %d，预期 403", r.status)
	}
	h.ok(http.MethodPost, "/key/update", admin, map[string]any{"key": c.keyID, "models": []string{"another-model"}})
	if r := h.do(http.MethodPost, path, admin, input); r.status != 403 {
		t.Fatalf("未应用密钥模型限制，返回 %d", r.status)
	}
	h.ok(http.MethodPost, "/key/update", admin, map[string]any{"key": c.keyID, "models": []string{model}})
	h.ok(http.MethodPost, "/key/block", admin, map[string]any{"key": c.keyID})
	if r := h.do(http.MethodPost, path, admin, input); r.status != 403 {
		t.Fatalf("已停用密钥预览返回 %d，预期 403", r.status)
	}
	if len(h.upstreamCalls()) != mark || !h.moneyOf(t, c).same(before) {
		t.Fatal("按密钥预览改变了账单或产生了上游请求")
	}
}
