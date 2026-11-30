// 本文件验证 routing 的相关执行契约，阅读顺序为测试宿主/辅助方法，再到各个 Test 场景。
// 具体前置、期望、边界和清理方式见每个测试方法；夹具的空实现仅用于隔离当前测试。
package routing

import (
	"fmt"
	"testing"

	"github.com/sunqirui1987/xhub/internal/config"
	"github.com/sunqirui1987/xhub/internal/router"
)

// TestFallbackClassification 验证限流/服务错误与专用错误分类；成功、普通4xx和非法JSON不触发，无外部状态。
// 参数 t 为 Go 测试上下文；返回值无，断言失败时终止当前测试。
// 测试只操作内存配置或本地假上游，HTTP 服务及正文由本例关闭，不创建外部付费任务或持久化数据。
func TestFallbackClassification(t *testing.T) {
	for _, tc := range []struct {
		status     int
		body, want string
	}{
		{500, "", "general"}, {429, "", "general"}, {400, "invalid-json", ""},
		{400, "{}", ""}, {200, "{\"error\":\"context_length_exceeded\"}", ""},
		{400, "{\"error\":{\"code\":\"context_length_exceeded\"}}", "context"},
		{400, "{\"error\":{\"message\":\"maximum context length exceeded\"}}", "context"},
		{403, "{\"error\":{\"code\":\"content_policy_violation\"}}", "content"},
		{401, "{\"error\":{\"code\":\"invalid_api_key\"}}", ""},
	} {
		if got := FallbackKind(tc.status, []byte(tc.body)); got != tc.want {
			t.Fatalf("状态%d 正文%s: %q != %q", tc.status, tc.body, got, tc.want)
		}
	}
}

// TestFallbackQueue 验证有序目标、去重、空池跳过、禁用和错误传播；前置内存路由，断言无共享配置修改，无需清理。
// 参数 t 为 Go 测试上下文；返回值无，断言失败时终止当前测试。
func TestFallbackQueue(t *testing.T) {
	settings := router.BuiltinSettings()
	settings.ModelFallbacks = map[string]router.FallbackPolicy{"a": {Fallbacks: []string{"missing", "b", "c"}}, "b": {Fallbacks: []string{"c", "a"}}}
	models := []config.ModelEntry{{ModelName: "b", LiteLLMParams: map[string]any{"deployment_id": "b"}}, {ModelName: "c", LiteLLMParams: map[string]any{"deployment_id": "c"}}}
	q := NewFallbackQueue(settings, "a", false)
	for _, want := range []string{"b", "c", ""} {
		pool, _ := q.Next("general", models, router.State{})
		if want == "" {
			if len(pool) != 0 {
				t.Fatal("重复模型被再次调用")
			}
		} else if len(pool) != 1 || pool[0].ModelName != want {
			t.Fatalf("回退顺序 %s: %v", want, pool)
		}
	}
	if pool, _ := NewFallbackQueue(settings, "a", true).Next("general", models, router.State{}); len(pool) != 0 {
		t.Fatal("禁用回退未生效")
	}
	if pool, _ := NewFallbackQueue(settings, "a", false).Next("content", models, router.State{}); len(pool) != 0 {
		t.Fatal("专用类别误用通用策略")
	}
	settings.ModelDefaults = map[string]any{"b": map[string]any{"allocations": "bad"}}
	_, result := NewFallbackQueue(settings, "a", false).Next("general", models, router.State{})
	if result.Err == nil {
		t.Fatal("目标权重错误未传播")
	}
}

// TestPreviewInitialCooldown 验证预览与执行共享首次选路，健康回退优先于解除全冷却。
// 参数 t 为测试上下文；内存目录覆盖单个、全冷却、零权重、禁用回退和非法策略。测试结束无外部资源。
func TestPreviewInitialCooldown(t *testing.T) {
	main := config.ModelEntry{ModelName: "a", LiteLLMParams: map[string]any{"deployment_id": "a1", "model": "a1"}}
	peer := config.ModelEntry{ModelName: "a", LiteLLMParams: map[string]any{"deployment_id": "a2", "model": "a2"}}
	backup := config.ModelEntry{ModelName: "backup", LiteLLMParams: map[string]any{"deployment_id": "b1", "model": "b1"}}
	for _, tc := range []struct {
		name, want                string
		list                      []config.ModelEntry
		noFallback, zero, invalid bool
	}{
		{name: "单部署旧冷却", list: []config.ModelEntry{main, backup}, want: "a"},
		{name: "全冷却无备用", list: []config.ModelEntry{main, peer}, want: "a"},
		{name: "健康备用优先", list: []config.ModelEntry{main, peer, backup}, want: "backup"},
		{name: "禁用回退", list: []config.ModelEntry{main, peer, backup}, noFallback: true, want: "a"},
		{name: "零权重保留排除", list: []config.ModelEntry{main, peer}, zero: true},
		{name: "无效策略不选路", list: []config.ModelEntry{main}, invalid: true, noFallback: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			base := router.BuiltinSettings()
			base.ModelFallbacks = map[string]router.FallbackPolicy{"a": {Fallbacks: []string{"backup"}}}
			settings := base.ForModel("a")
			if tc.zero {
				settings.Policy.Allocations = []router.Allocation{{DeploymentID: "a1"}, {DeploymentID: "a2"}}
			}
			if tc.invalid {
				settings.Policy.Strategy = "invalid"
			}
			state := router.State{Cooldown: map[string]bool{router.CooldownID(main): true, router.CooldownID(peer): true}}
			ordered, _ := NewFallbackQueue(base, "a", tc.noFallback).Initial(tc.list, "a", settings, state, "")
			state.Draw = func() float64 { t.Fatal("预览不应抽样"); return 0 }
			queue := NewFallbackQueue(base, "a", tc.noFallback)
			preview, _ := queue.PreviewInitial(tc.list, "a", settings, state)
			if len(ordered) != len(preview) || (len(preview) == 0) != (tc.want == "") || len(state.Cooldown) != 2 {
				t.Fatalf("首发资格和执行不一致: 预览 %v，执行 %v", preview, ordered)
			}
			if len(preview) > 0 && (queue.PoolAlias != tc.want || ordered[0].ModelName != tc.want) {
				t.Fatalf("应先走 %s: 预览 %s，执行 %s", tc.want, queue.PoolAlias, ordered[0].ModelName)
			}
		})
	}
}

// TestFallbackQueueBoundAndCooldown 验证冷却目标跳过和请求最多访问32个模型的边界。
// 参数 t 为测试上下文，无返回；前置内存模型目录和冷却快照，验证链不可无限放大，无持久数据。
// 测试只操作内存配置或本地假上游，HTTP 服务及正文由本例关闭，不创建外部付费任务或持久化数据。
func TestFallbackQueueBoundAndCooldown(t *testing.T) {
	settings := router.BuiltinSettings()
	settings.ModelFallbacks = map[string]router.FallbackPolicy{}
	models := []config.ModelEntry{}
	for i := 0; i < 40; i++ {
		name := fmt.Sprint(i)
		settings.ModelFallbacks[name] = router.FallbackPolicy{Fallbacks: []string{fmt.Sprint(i + 1)}}
		models = append(models, config.ModelEntry{ModelName: name, LiteLLMParams: map[string]any{"model": name, "deployment_id": name}})
	}
	q := NewFallbackQueue(settings, "0", false)
	backup := config.ModelEntry{ModelName: "1", LiteLLMParams: map[string]any{"model": "alternate-1", "deployment_id": "alternate-1"}}
	models = append(models, backup)
	state := router.State{Cooldown: map[string]bool{router.CooldownID(models[1]): true, router.CooldownID(backup): true}}
	count := 0
	for {
		pool, _ := q.Next("general", models, state)
		if len(pool) == 0 {
			break
		}
		if pool[0].ModelName == "1" {
			t.Fatal("冷却目标未跳过")
		}
		count++
	}
	if count != 30 || len(q.Seen) != 32 {
		t.Fatalf("回退边界错误: 调用%d 已访问%d", count, len(q.Seen))
	}
}

// TestFallbackGroupSource 验证组链优先、显式禁用和每次实际成员更新；仅内存队列，测试后自动释放。
// 参数 t 为 Go 测试上下文；返回值无，断言失败时终止当前测试。
func TestFallbackGroupSource(t *testing.T) {
	settings := router.BuiltinSettings()
	settings.ModelFallbacks = map[string]router.FallbackPolicy{"a": {Fallbacks: []string{"backup-a"}}, "b": {ContextWindow: []string{"backup-b"}}}
	q := NewFallbackQueue(settings, "group", false)
	q.UseDeployment("a")
	q.UseDeployment("b")
	if q.Current != "b" {
		t.Fatalf("成员源粘住: %s", q.Current)
	}
	settings.ModelFallbacks["group"] = router.FallbackPolicy{}
	q = NewFallbackQueue(settings, "group", false)
	q.UseDeployment("b")
	if q.Current != "group" {
		t.Fatal("显式组禁用没有优先")
	}
	settings.ModelFallbacks["group"] = router.FallbackPolicy{ContextWindow: []string{"backup-b"}}
	if !HasFallbackTargets(settings.ModelFallbacks["group"]) || HasFallbackTargets(router.FallbackPolicy{}) {
		t.Fatal("专用错误缓冲判定错误")
	}
}

// TestInitialRoutesThroughCooling 验证尚未发出请求时优先健康部署，所有可用候选冷却时继续发送。
// 参数 t 为内存测试上下文；覆盖单部署、组/回退优先、零权重与回退禁用，快照不写 Redis，无资源清理。
func TestInitialRoutesThroughCooling(t *testing.T) {
	makeDeployment := func(name, id string) config.ModelEntry {
		return config.ModelEntry{ModelName: name, LiteLLMParams: map[string]any{"deployment_id": id}}
	}
	primary, second, backup := makeDeployment("primary", "primary-a"), makeDeployment("primary", "primary-b"), makeDeployment("backup", "backup-a")
	for _, tc := range []struct {
		name     string
		models   []config.ModelEntry
		cooled   []config.ModelEntry
		zero     map[string]any
		disabled bool
		want     []string
		pool     string
	}{
		{name: "single", models: []config.ModelEntry{primary}, cooled: []config.ModelEntry{primary}, want: []string{"primary-a"}, pool: "primary"},
		{name: "all-cooled", models: []config.ModelEntry{primary, second}, cooled: []config.ModelEntry{primary, second}, want: []string{"primary-a", "primary-b"}, pool: "primary"},
		{name: "healthy-sibling", models: []config.ModelEntry{primary, second, backup}, cooled: []config.ModelEntry{primary}, want: []string{"primary-b"}, pool: "primary"},
		{name: "single-primary-with-configured-fallback", models: []config.ModelEntry{primary, backup}, cooled: []config.ModelEntry{primary}, want: []string{"primary-a"}, pool: "primary"},
		{name: "healthy-configured-fallback", models: []config.ModelEntry{primary, second, backup}, cooled: []config.ModelEntry{primary, second}, want: []string{"backup-a"}, pool: "backup"},
		{name: "cooled-configured-fallback", models: []config.ModelEntry{backup}, cooled: []config.ModelEntry{backup}, want: []string{"backup-a"}, pool: "backup"},
		{name: "zero-weight", models: []config.ModelEntry{primary, second}, cooled: []config.ModelEntry{primary, second},
			zero: map[string]any{"allocations": []any{map[string]any{"deployment_id": "primary-a", "weight": 0}, map[string]any{"deployment_id": "primary-b", "weight": 0}}}},
		{name: "explicit-no-fallback", models: []config.ModelEntry{primary, backup}, cooled: []config.ModelEntry{primary}, disabled: true, want: []string{"primary-a"}, pool: "primary"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			settings := router.BuiltinSettings()
			settings.ModelFallbacks = map[string]router.FallbackPolicy{"primary": {Fallbacks: []string{"backup"}}}
			if tc.zero != nil {
				settings.ModelDefaults = map[string]any{"primary": tc.zero}
			}
			queue := NewFallbackQueue(settings, "primary", tc.disabled)
			state := router.State{Cooldown: map[string]bool{}, Draw: func() float64 { return 0 }}
			for _, deployment := range tc.cooled {
				state.Cooldown[router.CooldownID(deployment)] = true
			}
			got, selected := queue.Initial(tc.models, "primary", settings.ForModel("primary"), state, "")
			if selected.Err != nil || len(got) != len(tc.want) || len(got) > 0 && queue.PoolAlias != tc.pool {
				t.Fatalf("候选池不符合回退和健康规则: pool=%s candidates=%v error=%v", queue.PoolAlias, got, selected.Err)
			}
			for i, dep := range got {
				if id := router.DeploymentID(dep); id != tc.want[i] {
					t.Fatalf("候选优先顺序错误: %s, want %s", id, tc.want[i])
				}
			}
			if len(state.Cooldown) != len(tc.cooled) {
				t.Fatal("请求内降级不应修改共享健康状态")
			}
		})
	}
}
