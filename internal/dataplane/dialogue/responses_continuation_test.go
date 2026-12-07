// 本文件验证 dialogue 的相关执行契约，阅读顺序为测试宿主/辅助方法，再到各个 Test 场景。
// 具体前置、期望、边界和清理方式见每个测试方法；夹具的空实现仅用于隔离当前测试。
package dialogue

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	llmdialogue "github.com/sunqirui1987/xhub/internal/llm/dialogue"
)

// TestResponsesRequestRestoresToolsAndValidates 验证增量输入恢复工具调用和指令隔离。
// 参数 t 为测试上下文；正常、缺输入、错误字段均在内存检查，无外部数据需要清理。
func TestResponsesRequestRestoresToolsAndValidates(t *testing.T) {
	history := []llmdialogue.Turn{{Role: "user", Text: "first"}, {Role: "assistant", Calls: []llmdialogue.Turn{{ID: "call-a", Name: "lookup", Arguments: "{}"}}}}
	body := map[string]any{"input": []any{map[string]any{"type": "function_call_output", "call_id": "call-a", "output": "found"}}, "previous_response_id": "resp-a", "store": false, "instructions": "current", "guardrails": []any{"rule"}}
	out, err := ResponsesRequestBody(body, history)
	if err != nil {
		t.Fatal(err)
	}
	d, err := llmdialogue.ParseDialogue("openai-responses", DialogueRequestBody(out))
	if err != nil || len(d.Turns) != 4 || d.Turns[2].Calls[0].ID != "call-a" || d.Turns[3].Role != "tool" {
		t.Fatalf("工具历史恢复失败: %+v %v", d, err)
	}
	next := ResponseHistory(d, out, llmdialogue.DialogueResult{Text: "done"})
	if len(next) != 4 || next[0].Native["content"] != "first" || len(history) != 2 || out["guardrails"] == nil || body["previous_response_id"] != "resp-a" {
		t.Fatalf("指令隔离或原始数据修改: %+v", next)
	}
	for _, invalid := range []map[string]any{{"input": "x", "store": "false"}, {"input": "x", "previous_response_id": 12}, {"input": "x", "previous_response_id": ""}, {"input": []any{}}} {
		if _, err := ResponsesRequestBody(invalid, history); err == nil {
			t.Fatalf("无效增量输入被接受: %v", invalid)
		}
	}
	empty, err := ResponsesRequestBody(map[string]any{"input": "new", "store": true}, nil)
	if err != nil || empty["store"] != nil {
		t.Fatalf("首次请求失败: %v %v", empty, err)
	}
}

// TestResponsesStreamCommitsBeforeCompletion 验证成功流先提交回复再发终态，截断流不能提交。
// 参数 t 为测试上下文；上游和响应均为内存，验证错误路径，无外部数据需要清理。
func TestResponsesStreamCommitsBeforeCompletion(t *testing.T) {
	good := "data: {\"id\":\"chatcmpl-stream\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"answer\"}}]}\n\ndata: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
	for _, tc := range []struct {
		raw     string
		success bool
	}{{good, true}, {strings.Split(good, "data: {\"choices\"")[0], false}} {
		w := httptest.NewRecorder()
		resp := &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(tc.raw))}
		calls := 0
		_, _, _, _, err := PipeDialogue(w, resp, time.Now(), "model", "openai-chat", "openai-responses", func(result llmdialogue.DialogueResult) {
			calls++
			if strings.Contains(w.Body.String(), "\"type\":\"response.completed\"") || result.Text != "answer" || result.ID != "chatcmpl-stream" {
				t.Fatalf("提交时序/内容错误: %+v", result)
			}
		})
		if tc.success != (err == nil) || (tc.success && calls != 1) || (!tc.success && calls != 0) {
			t.Fatalf("失败流发布上下文: calls=%d err=%v", calls, err)
		}
	}
}

// TestResponsesRequestRestoresCodexContext 验证已授权历史与 Codex 上下文合并，原始入站数组保持不变。
// 参数为测试上下文；对旧解析和原生解析都检查低权限消息及游标处理，纯内存无需清理。
func TestResponsesRequestRestoresCodexContext(t *testing.T) {
	item := map[string]any{"type": "function_call_output", "namespace": "agent", "name": "browser_tabs", "output": "[]"}
	history := []llmdialogue.Turn{{Role: "user", Text: "Prior user input"}}
	for _, native := range []bool{false, true} {
		body := map[string]any{"input": []any{item}, "previous_response_id": "resp-context"}
		result, err := ResponsesRequestBody(body, history, native)
		if err != nil {
			t.Fatalf("无法保留上下文并恢复历史: %v", err)
		}
		input := result["input"].([]any)
		if len(input) != 2 || input[1].(map[string]any)["role"] != "user" || result["previous_response_id"] != nil {
			t.Fatalf("续接未保留用户上下文或把游标传给上游: %v", result)
		}
		if item["type"] != "function_call_output" || len(body["input"].([]any)) != 1 || body["previous_response_id"] != "resp-context" {
			t.Fatal("响应正文组装修改了入站日志载体")
		}
	}
}
