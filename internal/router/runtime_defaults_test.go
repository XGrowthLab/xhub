package router

import (
	"errors"
	"testing"
)

// runtimeCompileStore 在既有模型目录夹具上提供实时系统默认；只在内存返回数据，无外部副作用。
type runtimeCompileStore struct {
	compileStore
	raw any
	err error
}

// FreshConfigValue 返回系统覆盖或错误，供编译器读取；参数为配置命名空间/键，不写状态。
func (s runtimeCompileStore) FreshConfigValue(string, string) (any, bool, error) {
	return s.raw, s.raw != nil, s.err
}

// TestRuntimeDefaults 验证无绑定与省略策略继承、旧模板覆盖、独立快照及错误传播；内存夹具无需清理。
func TestRuntimeDefaults(t *testing.T) {
	store := runtimeCompileStore{raw: map[string]any{"retry_policy": map[string]any{"max_attempts": 2, "timeout_seconds": 42, "failure_threshold": 0, "cooldown_seconds": 0}}}
	inherited := map[string]any{"model_routes": []any{}}
	if err := ValidateRouteTemplateDocument(inherited); err != nil {
		t.Fatalf("继承模板被拒绝: %v", err)
	}
	for _, selected := range []RouteSettings{BuiltinSettings(), {Settings: inherited, Source: "team", TemplateID: "inherited"}} {
		got := Compile(selected, store, nil)
		if got.Err != nil || got.TimeoutSeconds() != 42 || got.Retries() != 2 {
			t.Fatalf("系统默认未应用: %+v", got)
		}
	}
	if _, exists := inherited["retry_policy"]; exists {
		t.Fatal("编译器修改了模板原文")
	}
	selected := RouteSettings{Settings: BuiltinDocument(), Source: "key", TemplateID: "explicit"}
	if got := Compile(selected, store, nil); got.Err != nil || got.TimeoutSeconds() != 600 {
		t.Fatalf("显式模板被覆盖: %+v", got)
	}
	store.err = errors.New("offline")
	if Compile(BuiltinSettings(), store, nil).Err == nil {
		t.Fatal("存储故障被隐藏")
	}
}
