package regression

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// TestResponsesBridgePrefixRouting 通过真实 HTTP、密钥、数据库与本地 Responses 上游验证跨协议多轮缓存。
// 参数 t 为测试上下文，无返回值。覆盖 JSON/SSE、首轮推断、显式会话、跨密钥隔离、原生与非法输入。
// 夹具根据实际出站键报告命中，日志必须只采信上游用量。harness 回收身份、账单和模型，测试关闭上游。
func TestResponsesBridgePrefixRouting(t *testing.T) {
	type observed struct{ key, text string }
	seen := make(chan observed, 16)
	var count atomic.Int32
	var previous atomic.Pointer[observed]
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if json.NewDecoder(r.Body).Decode(&body) != nil || r.URL.Path != "/v1/responses" {
			t.Errorf("未收到预期的 Responses 请求: %s", r.URL.Path)
			w.WriteHeader(400)
			return
		}
		id := count.Add(1)
		k, _ := body["prompt_cache_key"].(string)
		request := observed{k, string(mustJSON(body))}
		prev := previous.Swap(&request)
		seen <- request
		response := nativeAgentResponse(fmt.Sprintf("resp_prefix_%d", id), "OK", false, nil)
		if k != "" && prev != nil && prev.key == k {
			response["usage"].(map[string]any)["input_tokens_details"] = map[string]any{"cached_tokens": 4}
		}
		writeAgentResponse(w, response, body["stream"] == true)
	}))
	defer up.Close()
	dep := chatDeployment("bridge-prefix")
	dep.ModelInfo["transport"] = "bypass_openai_responses"
	dep.ModelInfo["endpoint_types"] = []string{"chat", "messages", "responses"}
	dep.LiteLLMParams["api_base"] = up.URL + "/v1"
	h := newHarness(t, dep)
	admin := h.adminSession()
	owner := h.openScope(t, admin, "prefix-first")
	second := h.openScope(t, admin, "prefix-second")
	var prior string
	for _, path := range []string{"/v1/messages", "/v1/chat/completions"} {
		input := []any{map[string]any{"role": "user", "content": "Keep this prefix."}}
		body := map[string]any{"model": dep.ModelName, "messages": input, "max_tokens": 64}
		if path == "/v1/messages" {
			body["session_id"] = "private-prefix-session"
		}
		// send 发送完整请求并核实一次实际出站和日志身份，返回上游收到的路由提示。
		send := func(key string, want float64) string {
			t.Helper()
			reply := h.ok("POST", path, key, body)
			if !strings.Contains(reply.text(), "OK") {
				t.Fatalf("%s 回答丢失: %s", path, reply.describe())
			}
			var got observed
			select {
			case got = <-seen:
			default:
				t.Fatal("未出站，不能把整条响应缓存当成前缀复用")
			}
			if got.key == "" || strings.Contains(got.text, "private-prefix-session") || !strings.Contains(got.text, "Keep this prefix.") {
				t.Fatalf("%s 缺键、泄露会话或丢失原文: %s", path, got.text)
			}
			h.flushSpend()
			log := h.ok("GET", "/spend/logs/ui/"+reply.header("x-litellm-call-id"), admin, nil).json()
			metadata, _ := log["metadata"].(map[string]any)
			cached, _ := floatField(metadata, "cached_tokens")
			if cached != want || log["status"] != "success" {
				t.Fatalf("%s 日志缓存读取应按上游用量记录: %v", path, metadata)
			}
			return got.key
		}
		k := send(owner.key, 0)
		body["messages"] = append(input, map[string]any{"role": "assistant", "content": "OK"}, map[string]any{"role": "user", "content": "Continue."})
		body["stream"] = true
		if k == prior || k != send(owner.key, 4) || k == send(second.key, 0) {
			t.Fatalf("%s 会话不稳定或跨调用方复用", path)
		}
		body["prompt_cache_key"] = "supplied"
		if send(owner.key, 0) != "supplied" {
			t.Fatal("调用方传入的缓存键被覆盖")
		}
		prior = k
		body["session_id"] = " "
		before := count.Load()
		if r := h.do("POST", path, owner.key, body); r.status != 400 || count.Load() != before {
			t.Fatalf("非法会话没有在出站前拒绝: %s", r.describe())
		}
	}
	h.ok("POST", "/v1/responses", owner.key, map[string]any{"model": dep.ModelName, "input": "Check native requests.", "session_id": "private-prefix-session"})
	select {
	case got := <-seen:
		if got.key != "" {
			t.Fatalf("原生 Responses 不应注入键: %s", got.text)
		}
	default:
		t.Fatal("原生 Responses 没有出站")
	}
}
