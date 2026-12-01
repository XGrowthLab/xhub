package usageattempt

import (
	"encoding/json"
	"math"
	"testing"
)

// TestSafeUsage 验证正常零值、缓存期限分桶、非法数值和未知敏感字段；纯内存测试且无持久化清理。
func TestSafeUsage(t *testing.T) {
	raw := map[string]any{"input_tokens": json.Number("0"), "output_tokens": 2, "prompt": "private", "token_secret": "secret", "bad_tokens": math.Inf(1), "negative_tokens": -1, "cache_creation": map[string]any{"ephemeral_1h_input_tokens": json.Number("12"), "credential": "secret"}, "extension": map[string]any{"input_tokens": 3}}
	got := SafeUsage(raw)
	encoded, _ := json.Marshal(got)
	if string(encoded) != `{"cache_creation":{"ephemeral_1h_input_tokens":12},"input_tokens":0,"output_tokens":2}` {
		t.Fatalf("安全计量筛选错误: %s", encoded)
	}
	got["cache_creation"].(map[string]any)["ephemeral_1h_input_tokens"] = 99
	if raw["cache_creation"].(map[string]any)["ephemeral_1h_input_tokens"] != json.Number("12") {
		t.Fatal("证据副本修改了原输入")
	}
	if len(SafeUsage(nil)) != 0 {
		t.Fatal("未知用量不能补零")
	}
}
