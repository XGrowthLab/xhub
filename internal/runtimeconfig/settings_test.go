package runtimeconfig

import (
	"encoding/json"
	"errors"
	"testing"
)

// TestDecode 覆盖空覆盖、完整策略、非法类型/范围/未知字段；纯解析无外部资源，不需清理。
func TestDecode(t *testing.T) {
	for _, text := range []string{`{}`, `{"retry_policy":null,"usage_spool_max_bytes":null}`, `{"usage_spool_max_bytes":2147483648,"retry_policy":{"max_attempts":2,"timeout_seconds":0.05,"failure_threshold":0,"cooldown_seconds":0}}`} {
		var value any
		_ = json.Unmarshal([]byte(text), &value)
		got, err := Decode(value)
		if err != nil {
			t.Fatalf("合法运行配置被拒绝: %s: %v", text, err)
		}
		if got.EffectivePolicy().TimeoutSeconds <= 0 {
			t.Fatal("默认超时无效")
		}
		if got.EffectivePolicy().Document()["max_attempts"] == nil {
			t.Fatal("未生成完整路由策略")
		}
	}
	for _, text := range []string{`null`, `[]`, `{"unknown":1}`, `{"usage_spool_max_bytes":0}`, `{"usage_spool_max_bytes":1099511627777}`, `{"usage_spool_max_bytes":"2147483648"}`, `{"retry_policy":{}}`, `{"retry_policy":{"max_attempts":1,"timeout_seconds":600,"failure_threshold":null,"cooldown_seconds":0}}`, `{"retry_policy":{"max_attempts":11,"timeout_seconds":600,"failure_threshold":0,"cooldown_seconds":0}}`, `{"retry_policy":{"max_attempts":1,"timeout_seconds":0,"failure_threshold":0,"cooldown_seconds":0}}`, `{"retry_policy":{"max_attempts":1,"timeout_seconds":600,"failure_threshold":0,"cooldown_seconds":-1}}`, `{"retry_policy":{"max_attempts":1,"timeout_seconds":600,"failure_threshold":10001,"cooldown_seconds":0}}`} {
		var value any
		_ = json.Unmarshal([]byte(text), &value)
		if _, err := Decode(value); err == nil {
			t.Fatalf("非法运行配置被接受: %s", text)
		}
	}
}

// readerStub 模拟配置读取边界，用于区分不存在、存储故障及格式故障，无网络行为。
type readerStub struct {
	raw   any
	found bool
	err   error
}

// FreshConfigValue 返回预置读取结果，参数为固定命名空间/键；不写入状态。
func (r readerStub) FreshConfigValue(namespace, key string) (any, bool, error) {
	return r.raw, r.found, r.err
}

// TestLoad 验证读取错误不被默认值掩盖，缺失才继承；纯内存，无清理。
func TestLoad(t *testing.T) {
	for _, reader := range []any{nil, (*readerStub)(nil), readerStub{}, readerStub{raw: map[string]any{}, found: true}} {
		got, _, err := Load(reader)
		if err != nil || got.EffectivePolicy() != DefaultPolicy() {
			t.Fatalf("默认配置错误: %+v %v", got, err)
		}
	}
	for _, reader := range []any{readerStub{err: errors.New("offline")}, readerStub{raw: "broken", found: true}} {
		if _, _, err := Load(reader); err == nil {
			t.Fatal("存储错误被隐藏")
		}
	}
}
