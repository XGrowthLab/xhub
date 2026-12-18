package dialogue

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/sunqirui1987/xhub/internal/config"
	dpcontract "github.com/sunqirui1987/xhub/internal/dataplane/contract"
	llmdialogue "github.com/sunqirui1987/xhub/internal/llm/dialogue"
)

// TestBridgeCacheKeyIsolation 验证同一会话跨轮稳定，身份、入口、公开模型和真实模型互相隔离。
// 参数 t 为测试上下文，无返回值。只组装内存中的候选正文，覆盖无可信身份、探测和不可编码的边界，无需清理。
func TestBridgeCacheKeyIsolation(t *testing.T) {
	plan := dpcontract.RoutePlan{Caller: "key:private-hash", Alias: "public", SessionID: "private-session", SessionSource: "explicit"}
	const chat = "openai-chat"
	// key 按指定路由、入口和真实模型生成测试键，返回空串表示跳过，不共享正文。
	key := func(p *dpcontract.RoutePlan, source, model string) string {
		payload := map[string]any{"model": model}
		applyBridgeCacheKey(payload, source, p)
		v, _ := payload["prompt_cache_key"].(string)
		return v
	}
	stable := key(&plan, chat, "real")
	if len(stable) > 64 || !strings.HasPrefix(stable, "xh_v1_") || strings.Contains(stable, "private") || key(&plan, chat, "real") != stable {
		t.Fatalf("缓存键缺失、泄露明文或不稳定: %q", stable)
	}
	other, alias, session := plan, plan, plan
	other.Caller, alias.Alias, session.SessionID = "key:second", "other", "other"
	seen := map[string]bool{stable: true}
	for _, k := range []string{key(&other, chat, "real"), key(&alias, chat, "real"), key(&session, chat, "real"), key(&plan, chat, "other"), key(&plan, "anthropic-messages", "real")} {
		if k == "" || seen[k] {
			t.Fatalf("身份、模型、协议或会话没有隔离: %q", k)
		}
		seen[k] = true
	}
	anonymous, random, unknown := plan, plan, plan
	anonymous.Caller, random.SessionSource, unknown.SessionSource = "", "generated", "prompt"
	for _, k := range []string{key(nil, chat, "real"), key(&plan, "openai-responses", "real"), key(&anonymous, chat, "real"), key(&random, chat, "real"), key(&unknown, chat, "real")} {
		if k != "" {
			t.Errorf("无可靠跨协议信号时不应注入: %q", k)
		}
	}
	for _, bad := range []any{func() {}, []any{map[string]any{"role": "assistant"}}, []any{map[string]any{"role": "user", "content": func() {}}}} {
		payload := map[string]any{"input": bad}
		applyBridgeCacheKey(payload, chat, &unknown)
		if _, ok := payload["prompt_cache_key"]; ok {
			t.Fatal("无法安全编码首轮时应跳过")
		}
	}
}

// TestBridgeCacheKeyProjectedPrefix 使用实际解析器及部署编码器核验 Chat/Messages 的稳定首轮和显式键优先。
// 参数 t 为测试上下文，无返回值。续轮移动缓存标记、改变问题并检查原文及候选隔离，纯内存不发网络请求。
func TestBridgeCacheKeyProjectedPrefix(t *testing.T) {
	for _, source := range []string{"anthropic-messages", "openai-chat"} {
		// build 构建给定首条文本、后续轮次和客户端缓存键的候选，返回出站缓存键，失败由当前测试报告。
		build := func(text string, more bool, supplied string) string {
			t.Helper()
			first := map[string]any{"type": "text", "text": text}
			if source == "anthropic-messages" && !more {
				first["cache_control"] = map[string]any{"type": "ephemeral"}
			}
			turns := []any{map[string]any{"role": "user", "content": []any{first}}}
			if more {
				turns = append(turns, map[string]any{"role": "assistant", "content": "OK"}, map[string]any{"role": "user", "content": "Continue."})
			}
			body := map[string]any{"messages": turns, "max_tokens": 128, "stream": more}
			if supplied != "" {
				body["prompt_cache_key"] = supplied
			}
			original, _ := json.Marshal(body)
			parsed, err := llmdialogue.ParseDialogue(source, body)
			if err != nil {
				t.Fatal(err)
			}
			dep := config.ModelEntry{LiteLLMParams: map[string]any{"model": "real", "api_base": "http://127.0.0.1:39999", "api_key": "fixture-secret"}, ModelInfo: map[string]any{"transport": "bypass_openai_responses"}}
			p := dpcontract.RoutePlan{Caller: "user:example", Alias: "public", SessionID: string(original), SessionSource: "prompt"}
			built, err := BuildDialogue(dep, parsed, nil, &p)
			if err != nil {
				t.Fatalf("%s 跨协议编码失败: %v", source, err)
			}
			var out map[string]any
			after, _ := json.Marshal(body)
			if json.Unmarshal(built.Body, &out) != nil || string(original) != string(after) || !strings.Contains(string(built.Body), text) || strings.Contains(string(built.Body), "cache_control") {
				t.Fatalf("%s 转换污染输入或丢失原文: %s", source, built.Body)
			}
			dep.ModelInfo["transport"] = "bypass_openai_chat"
			if supplied == "" {
				fallback, err := BuildDialogue(dep, parsed, nil, &p)
				if err != nil || strings.Contains(string(fallback.Body), "prompt_cache_key") {
					t.Fatalf("回退 Chat 不应携带合成键: %s %v", fallback.Body, err)
				}
			}
			k, _ := out["prompt_cache_key"].(string)
			return k
		}
		k := build("Keep this prefix.", false, "")
		if k == "" || k != build("Keep this prefix.", true, "") || k == build("Different prefix.", true, "") {
			t.Fatalf("%s 的追加轮次或首轮内容未正确影响缓存键", source)
		}
		if build("Keep this prefix.", false, "my-key") != "my-key" {
			t.Fatalf("%s 覆盖了显式键", source)
		}
	}
}
