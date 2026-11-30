package dialogue

import (
	"fmt"
	llmdialogue "github.com/sunqirui1987/xhub/internal/llm/dialogue"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// nativeThinkingEvents 返回完整原生思考/工具 SSE 样本，参数无，返回事件列表；仅供纯内存传输测试，无外部副作用。
func nativeThinkingEvents() []string {
	return []string{`{"type":"message_start","message":{"id":"msg_native","type":"message","role":"assistant","model":"private","content":[],"usage":{"input_tokens":8}}}`, `{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}`, `{"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Plan"}}`, `{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"native-"}}`, `{"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"signature"}}`, `{"type":"content_block_stop","index":0}`, `{"type":"content_block_start","index":1,"content_block":{"type":"redacted_thinking","data":"native-cipher"}}`, `{"type":"content_block_stop","index":1}`, `{"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"call","name":"lookup","caller":{"type":"direct"},"input":{}}}`, `{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\"path\":"}}`, `{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\"a\"}"}}`, `{"type":"content_block_stop","index":2}`, `{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":2}}`, `{"type":"message_stop"}`}
}

// TestNativeMessagesStreamHistory 验证原生签名分片/密文/工具参数/usage保留以及坏流不能发布归属或成功终态。
// 参数 t 为上下文；完整、缺终态、缺结束原因、未闭合块、错误类型/索引/JSON均使用内存HTTP，无外部清理。
func TestNativeMessagesStreamHistory(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func([]string) []string
		ok     bool
	}{{"valid", func(e []string) []string { return e }, true}, {"no_terminal", func(e []string) []string { return e[:len(e)-1] }, false}, {"no_reason", func(e []string) []string { return append(e[:len(e)-2], e[len(e)-1]) }, false}, {"open_block", func(e []string) []string { return append(e[:11], e[12:]...) }, false}, {"bad_signature", func(e []string) []string { e[3] = strings.Replace(e[3], `"native-"`, `42`, 1); return e }, false}, {"bad_index", func(e []string) []string { e[1] = strings.Replace(e[1], `"index":0`, `"index":1.5`, 1); return e }, false}, {"bad_args", func(e []string) []string { e[10] = strings.Replace(e[10], `\"a\"}`, `broken`, 1); return e }, false}, {"bad_caller", func(e []string) []string { e[8] = strings.Replace(e[8], `"direct"`, `"programmatic"`, 1); return e }, false}, {"delta_after_stop", func(e []string) []string { e[6] = e[4]; return e }, false}} {
		t.Run(tc.name, func(t *testing.T) {
			var raw strings.Builder
			for _, e := range tc.change(nativeThinkingEvents()) {
				fmt.Fprintf(&raw, "data: %s\n\n", e)
			}
			w := httptest.NewRecorder()
			resp := &http.Response{Body: io.NopCloser(strings.NewReader(raw.String()))}
			committed := false
			var result llmdialogue.DialogueResult
			wrote, usage, _, capture, err := PipeDialogue(w, resp, time.Now(), "public", "anthropic-messages", "anthropic-messages", func(r llmdialogue.DialogueResult) {
				if strings.Contains(w.Body.String(), "message_stop") {
					t.Error("归属在终态之后才提交")
				}
				committed = true
				result = r
			})
			if (err == nil) != tc.ok || committed != tc.ok {
				t.Fatalf("原生流生命周期不符: committed=%t err=%v body=%s", committed, err, capture)
			}
			if tc.ok {
				if !wrote || usage["total_tokens"] != float64(10) || result.Native == nil || !strings.Contains(string(capture), `"model":"public"`) {
					t.Fatalf("原生流事实丢失: %v %s", usage, capture)
				}
				content := result.Native["content"].([]any)
				if content[0].(map[string]any)["signature"] != "native-signature" || content[1].(map[string]any)["data"] != "native-cipher" || content[2].(map[string]any)["input"].(map[string]any)["path"] != "a" {
					t.Fatalf("快照拼接改变内容: %v", content)
				}
			} else if strings.Contains(string(capture), `"type":"message_stop"`) {
				t.Fatal("坏流仍发布成功终态")
			}
		})
	}
}

// TestNativeMessagesStreamServerTool 验证服务端工具分片与引用流式透传，异常分片或引用不得产出成功终态。
// 参数 t 为测试上下文；使用原生 SSE 内存夹具，校验响应捕获和终态回调，无外部依赖或清理。
func TestNativeMessagesStreamServerTool(t *testing.T) {
	for _, tc := range []struct {
		name, fragment, citation string
		want                     bool
	}{
		{"valid", `\"fixture\"}`, `{"type":"web_search_result_location","url":"https://example.test/source"}`, true},
		{"invalid tool arguments", `null`, `{"type":"web_search_result_location"}`, false},
		{"invalid citation", `\"fixture\"}`, `"not-a-citation"`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			events := []string{
				`{"type":"message_start","message":{"id":"msg_tool","type":"message","role":"assistant","content":[],"usage":{"input_tokens":3}}}`,
				`{"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"srvtoolu_fixture","name":"web_search","input":{}}}`,
				`{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\"query\":"}}`,
				fmt.Sprintf(`{"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"%s"}}`, tc.fragment),
				`{"type":"content_block_stop","index":0}`,
				`{"type":"content_block_start","index":1,"content_block":{"type":"web_search_tool_result","tool_use_id":"srvtoolu_fixture","content":[]}}`,
				`{"type":"content_block_stop","index":1}`,
				`{"type":"content_block_start","index":2,"content_block":{"type":"text","text":"Found it.","citations":null}}`,
				fmt.Sprintf(`{"type":"content_block_delta","index":2,"delta":{"type":"citations_delta","citation":%s}}`, tc.citation),
				`{"type":"content_block_stop","index":2}`,
				`{"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2,"server_tool_use":{"web_search_requests":1}}}`,
				`{"type":"message_stop"}`,
			}
			raw := "data: " + strings.Join(events, "\n\ndata: ") + "\n\n"
			var result llmdialogue.DialogueResult
			wrote, _, _, capture, err := PipeDialogue(httptest.NewRecorder(), &http.Response{Body: io.NopCloser(strings.NewReader(raw))},
				time.Now(), "alias", "anthropic-messages", "anthropic-messages", func(r llmdialogue.DialogueResult) { result = r })
			if tc.want != (err == nil) || tc.want != strings.Contains(string(capture), `"type":"message_stop"`) {
				t.Fatalf("服务端工具流终态错误: %v %s", err, capture)
			}
			if tc.want {
				blocks := result.Native["content"].([]any)
				tool := blocks[0].(map[string]any)["input"].(map[string]any)
				citations := blocks[2].(map[string]any)["citations"].([]any)
				if !wrote || tool["query"] != "fixture" || len(citations) != 1 {
					t.Fatalf("原生工具分片或引用不完整: %+v", result)
				}
			} else if result.Native != nil {
				t.Fatalf("畸形流提交了终态: %+v", result)
			}
		})
	}
}
