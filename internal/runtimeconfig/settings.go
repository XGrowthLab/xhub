// Package runtimeconfig 定义可在线调整的运行默认值；不改变实例的磁盘目录或供应商配置。
package runtimeconfig

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"
	"reflect"
)

const Namespace = "runtime_settings"
const Key = "defaults"

// RetryPolicy 是系统默认执行策略，显式模板整体覆盖；超时约束每次尝试而非整条回退链。
type RetryPolicy struct {
	MaxAttempts      int     `json:"max_attempts"`
	TimeoutSeconds   float64 `json:"timeout_seconds"`
	FailureThreshold int     `json:"failure_threshold"`
	CooldownSeconds  float64 `json:"cooldown_seconds"`
}

// Settings 是单行持久化覆盖；nil 字段恢复内置执行策略或本实例容量启动参数。
type Settings struct {
	RetryPolicy        *RetryPolicy `json:"retry_policy"`
	UsageSpoolMaxBytes *int64       `json:"usage_spool_max_bytes"`
}

// Reader 读取共享存储的最新单行，供请求和管理页面使用，避免跨实例 ORM 缓存掩盖更新。
type Reader interface {
	FreshConfigValue(string, string) (any, bool, error)
}

// DefaultPolicy 返回未配置实例的兼容默认值，无参数、无副作用；新请求及重置设置时使用。
func DefaultPolicy() RetryPolicy {
	return RetryPolicy{MaxAttempts: 1, TimeoutSeconds: 600, FailureThreshold: 3}
}

// EffectivePolicy 返回当前覆盖或兼容默认值的副本；调用方可独立编译请求，不修改持久化对象。
func (s Settings) EffectivePolicy() RetryPolicy {
	if s.RetryPolicy != nil {
		return *s.RetryPolicy
	}
	return DefaultPolicy()
}

// Document 将执行参数转为路由解析器支持的独立映射，供编译默认值使用，无共享可变对象。
func (p RetryPolicy) Document() map[string]any {
	return map[string]any{"max_attempts": p.MaxAttempts, "timeout_seconds": p.TimeoutSeconds, "failure_threshold": p.FailureThreshold, "cooldown_seconds": p.CooldownSeconds}
}

// Decode 严格解析一次完整覆盖；未知字段、部分策略、非有限数及越界值返回错误，不修改原值。
// raw 为数据库 JSON 或管理请求对象，空对象/空字段表示继承；参数字段不能依靠零值悄悄补全。
func Decode(raw any) (Settings, error) {
	var out Settings
	data, err := json.Marshal(raw)
	if err != nil {
		return out, err
	}
	var object map[string]json.RawMessage
	if json.Unmarshal(data, &object) != nil || object == nil {
		return out, errors.New("runtimeSettings.invalid")
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if d.Decode(&out) != nil {
		return out, errors.New("runtimeSettings.invalid")
	}
	if out.RetryPolicy != nil {
		var policy map[string]json.RawMessage
		if json.Unmarshal(object["retry_policy"], &policy) != nil || len(policy) != 4 {
			return out, errors.New("runtimeSettings.invalid")
		}
		for _, value := range policy {
			if string(value) == "null" {
				return out, errors.New("runtimeSettings.invalid")
			}
		}
		p := out.RetryPolicy
		if p.MaxAttempts < 1 || p.MaxAttempts > 10 || p.FailureThreshold < 0 || p.FailureThreshold > 10000 || math.IsNaN(p.TimeoutSeconds) || p.TimeoutSeconds < 0.05 || p.TimeoutSeconds > 86400 || math.IsNaN(p.CooldownSeconds) || p.CooldownSeconds < 0 || p.CooldownSeconds > 86400 {
			return out, errors.New("runtimeSettings.invalid")
		}
	}
	if out.UsageSpoolMaxBytes != nil && (*out.UsageSpoolMaxBytes < 16<<20 || *out.UsageSpoolMaxBytes > 1<<40) {
		return out, errors.New("runtimeSettings.invalid")
	}
	return out, nil
}

// Load 返回共享存储当前覆盖及是否已保存；未配置存储的纯 YAML 实例或未实现 Reader 的夹具沿用默认值。
// 数据库或解析故障返回错误，不能静默撤销已配置的容量和超时；请求与预览共用。
func Load(store any) (Settings, bool, error) {
	r, ok := store.(Reader)
	if !ok || r == nil || (reflect.ValueOf(r).Kind() == reflect.Pointer && reflect.ValueOf(r).IsNil()) {
		return Settings{}, false, nil
	}
	raw, found, err := r.FreshConfigValue(Namespace, Key)
	if err != nil || !found {
		return Settings{}, found, err
	}
	settings, err := Decode(raw)
	return settings, true, err
}
