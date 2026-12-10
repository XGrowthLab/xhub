package identity

import (
	"github.com/sunqirui1987/xhub/internal/router"
	"testing"
)

// TestSeedRuntimeInheritance 验证新建模板保留继承或显式覆盖；无数据库，非法策略交给严格校验拒绝，不需清理。
func TestSeedRuntimeInheritance(t *testing.T) {
	for _, raw := range []any{nil, map[string]any{}, map[string]any{"model_routes": []any{}}} {
		body := seedFromBuiltin(raw)
		if _, found := body["retry_policy"]; found {
			t.Fatal("省略策略不应固化系统默认")
		}
		encoded, err := encodeTemplateBody(body)
		if err != nil {
			t.Fatal(err)
		}
		if err = validateTemplateModelRouting(encoded); err != nil {
			t.Fatalf("继承模板无效: %v", err)
		}
	}
	explicit := router.BuiltinDocument()
	if seedFromBuiltin(explicit)["retry_policy"] == nil {
		t.Fatal("显式策略丢失")
	}
	for _, policy := range []any{nil, map[string]any{"timeout_seconds": 2}, "invalid"} {
		encoded, _ := encodeTemplateBody(seedFromBuiltin(map[string]any{"retry_policy": policy}))
		if validateTemplateModelRouting(encoded) == nil {
			t.Fatal("非法显式策略未拒绝")
		}
	}
}
