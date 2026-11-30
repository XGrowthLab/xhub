package regression

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
)

// writeNativeFieldsReply 输出合成 Anthropic JSON 或 SSE。参数为响应写入器、原生内容、上游统计及流开关。
// 将工具参数分片、引用独立发送，模拟实际协议；只写本地测试连接，无需持久资源。
func writeNativeFieldsReply(w http.ResponseWriter, content []any, searches int, stream bool) {
	usage := map[string]any{"input_tokens": 3, "output_tokens": 2, "server_tool_use": map[string]any{"web_search_requests": searches}}
	stop := "end_turn"
	if searches > 0 {
		stop = "tool_use"
	}
	message := map[string]any{"id": fmt.Sprintf("msg_fixture_%d", searches), "type": "message", "role": "assistant", "model": "vendor", "content": content, "stop_reason": stop, "usage": usage}
	if !stream {
		writeJSON(w, message)
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	emit := func(frame map[string]any) {
		raw, _ := json.Marshal(frame)
		fmt.Fprintf(w, "data: %s\n\n", raw)
	}
	message["content"], message["stop_reason"], message["usage"] = []any{}, nil, map[string]any{"input_tokens": 3}
	emit(map[string]any{"type": "message_start", "message": message})
	for index, part := range content {
		block := part.(map[string]any)
		start := make(map[string]any)
		for key, value := range block {
			start[key] = value
		}
		delete(start, "citations")
		var args []byte
		if block["type"] == "server_tool_use" || block["type"] == "tool_use" {
			start["input"] = map[string]any{}
			args, _ = json.Marshal(block["input"])
		}
		emit(map[string]any{"type": "content_block_start", "index": index, "content_block": start})
		if len(args) > 0 {
			middle := len(args) / 2
			for _, fragment := range []string{string(args[:middle]), string(args[middle:])} {
				emit(map[string]any{"type": "content_block_delta", "index": index, "delta": map[string]any{"type": "input_json_delta", "partial_json": fragment}})
			}
		}
		if citations, ok := block["citations"].([]any); ok {
			for _, citation := range citations {
				emit(map[string]any{"type": "content_block_delta", "index": index, "delta": map[string]any{"type": "citations_delta", "citation": citation}})
			}
		}
		emit(map[string]any{"type": "content_block_stop", "index": index})
	}
	emit(map[string]any{"type": "message_delta", "delta": map[string]any{"stop_reason": stop}, "usage": usage})
	emit(map[string]any{"type": "message_stop"})
}

// TestMessagesNativeToolFields 通过真实网关和隔离数据库验证原生字段、JSON/SSE 工具续轮、跨协议拒绝及实际搜索用量计费。
// 参数 t 为回归上下文；本地上游核对收到的原始字段和续轮，结束时关闭监听并由 harness 清理数据库。
func TestMessagesNativeToolFields(t *testing.T) {
	const beta = "mid-conversation-output-config-2026-07-01"
	const serverID = "srvtoolu_fixture"
	const searchRate = 0.01
	citation := map[string]any{"type": "web_search_result_location", "url": "https://example.test/source", "title": "Fixture", "encrypted_index": "cipher-index", "cited_text": "Fixture source"}
	content := []any{
		map[string]any{"type": "server_tool_use", "id": serverID, "name": "web_search", "input": map[string]any{"query": "Fixture source"}},
		map[string]any{"type": "web_search_tool_result", "tool_use_id": serverID, "content": []any{
			map[string]any{"type": "web_search_result", "url": "https://example.test/source", "title": "Fixture", "encrypted_content": "cipher-source"},
		}},
		map[string]any{"type": "text", "text": "I found the source.", "citations": []any{citation}},
		map[string]any{"type": "tool_use", "id": "toolu_lookup", "name": "lookup", "input": map[string]any{"id": "fixture"}},
	}
	messages := []any{
		map[string]any{"role": "user", "content": "Find the fixture."},
		map[string]any{"role": "system", "content": []any{}, "output_config": map[string]any{"effort": "low"}},
		map[string]any{"role": "user", "content": "Check the source."},
	}
	tools := []any{
		map[string]any{"type": "web_search_20250305", "name": "web_search", "max_uses": float64(2)},
		map[string]any{"name": "lookup", "input_schema": map[string]any{"type": "object"}, "eager_input_streaming": true},
	}
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("上游无法解析 Messages: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		history, _ := body["messages"].([]any)
		if r.URL.Path != "/v1/messages" || r.Header.Get("Anthropic-Beta") != beta || body["model"] != "vendor" ||
			!reflect.DeepEqual(body["tools"], tools) || len(history) < len(messages) || !reflect.DeepEqual(history[:len(messages)], messages) {
			t.Errorf("出站协议、beta 或原生请求字段不符: %s %#v", r.URL.Path, body)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		stream, _ := body["stream"].(bool)
		if len(history) == len(messages) {
			writeNativeFieldsReply(w, content, 1, stream)
			return
		}
		if !reflect.DeepEqual(history[len(messages)], map[string]any{"role": "assistant", "content": content}) {
			t.Errorf("续轮工具结果或引用被改写: %#v", history)
		}
		writeNativeFieldsReply(w, []any{map[string]any{"type": "text", "text": "Verified."}}, 0, stream)
	}))
	t.Cleanup(upstream.Close)
	dep := deployment("native-fields", "vendor", map[string]any{
		"api_base": upstream.URL, "custom_llm_provider": "anthropic", "search_context_cost_per_query": searchRate,
	})
	dep.ModelInfo["transport"] = "bypass_anthropic_messages"
	dep.ModelInfo["endpoint_types"] = []string{"messages"}
	bridge := deployment("native-fields-bridge", "vendor-bridge", map[string]any{"api_base": upstream.URL})
	bridge.ModelInfo["endpoint_types"] = []string{"messages"}
	h := openHarness(t, false, dep, bridge)
	admin := h.adminSession()
	owner := h.openScope(t, admin, dep.ModelName)

	for _, tc := range []struct {
		name   string
		stream bool
	}{{"json", false}, {"sse", true}} {
		t.Run(tc.name, func(t *testing.T) {
			headers := map[string]string{"Anthropic-Beta": beta, "X-Session-Id": "fields-" + tc.name}
			body := map[string]any{"model": dep.ModelName, "max_tokens": 64, "stream": tc.stream, "messages": messages, "tools": tools}
			first := h.doHeaders(http.MethodPost, "/v1/messages", owner.key, body, headers)
			if first.status != http.StatusOK || (tc.stream && !strings.Contains(first.text(), `"type":"message_stop"`)) {
				t.Fatalf("Messages 首轮未成功完成: %s", first.describe())
			}
			actual := historyReadMessages(t, first, tc.stream)
			if !reflect.DeepEqual(actual, content) {
				t.Fatalf("客户端收到的搜索、引用或工具参数不完整: %#v", actual)
			}
			body["messages"] = append(append([]any{}, messages...),
				map[string]any{"role": "assistant", "content": actual},
				map[string]any{"role": "user", "content": []any{map[string]any{"type": "tool_result", "tool_use_id": "toolu_lookup", "content": "Verified"}}})
			next := h.doHeaders(http.MethodPost, "/v1/messages", owner.key, body, headers)
			if next.status != http.StatusOK || !strings.Contains(next.text(), "Verified.") ||
				(tc.stream && !strings.Contains(next.text(), `"type":"message_stop"`)) {
				t.Fatalf("原生工具续轮失败: %s", next.describe())
			}
			h.flushSpend()
			for index, reply := range []reply{first, next} {
				log := h.ok(http.MethodGet, "/spend/logs/ui/"+reply.header("X-LiteLLM-Call-Id"), admin, nil).json()
				spend, _ := floatField(log, "spend")
				want := 3*testInputRate + 2*testOutputRate
				if index == 0 {
					want += searchRate
				}
				if log["status"] != "success" || !nearlyEqual(spend, want) {
					t.Fatalf("实际搜索次数或工具续轮计费错误: round=%d want=%g log=%v", index+1, want, log)
				}
			}
		})
	}
	t.Run("bridge blocked", func(t *testing.T) {
		body := map[string]any{"model": bridge.ModelName, "max_tokens": 64, "messages": messages}
		before := calls.Load()
		got := h.do(http.MethodPost, "/v1/messages", owner.key, body)
		if got.status != http.StatusBadRequest || !strings.Contains(got.text(), "messages[1].output_config") || calls.Load() != before {
			t.Fatalf("跨协议应报告字段并拒绝出站: %s", got.describe())
		}
	})
}
