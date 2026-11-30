package transport

import (
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"testing"
)

// bedrockThinkingRejection 为恢复单测构造脱敏的 AWS SDK 包装错误。
// 参数是调用操作、内部 HTTP 状态和 ValidationException 正文；返回 JSON 错误包络，不联网或写入外部数据。
func bedrockThinkingRejection(operation string, status int, message string) []byte {
	wrapped := fmt.Sprintf("%s: operation error Bedrock Runtime: %s, https response error StatusCode: %d, RequestID: 00000000-0000-0000-0000-000000000001, ValidationException: %s", operation, operation, status, message)
	raw, _ := json.Marshal(map[string]any{"type": "error", "error": map[string]any{"type": "<nil>", "message": wrapped}})
	return raw
}

// TestRecoverAnthropicBedrockThinking 验证两种 Bedrock 调用包装只在明确的验签 400 时清理完成历史。
// 参数 t 为测试上下文；前置纯合成原生请求，验证正常、错误状态、引用文本及包装不匹配边界。
// 成功保留用户正文、当前推理参数及精确扩展数字，失败不改输入；内存测试无需外部清理。
func TestRecoverAnthropicBedrockThinking(t *testing.T) {
	const payload = `{"model":"new-model","thinking":{"type":"adaptive"},"opaque":9007199254740993,"messages":[{"role":"user","content":"Calculate 2 plus 2."},{"role":"assistant","content":[{"type":"thinking","thinking":"","signature":"OLD_SIGNATURE"},{"type":"text","text":"4"}]},{"role":"user","content":"Add 1."}]}`
	const core = "***.***.content.0: Invalid `signature` in `thinking` block"
	stream := string(bedrockThinkingRejection("InvokeModelWithResponseStream", 400, core))
	for _, tc := range []struct {
		name, rejection string
		status          int
		want            bool
	}{
		{"stream wrapper", stream, 400, true},
		{"nonstream wrapper", string(bedrockThinkingRejection("InvokeModel", 400, core)), 400, true},
		{"precise location and request IDs", string(bedrockThinkingRejection("InvokeModel", 400, "messages.1.content.0: Invalid `signature` in `thinking` block (request id: outer-1) (request id: outer-2)")), 400, true},
		{"outer status mismatch", stream, 502, false},
		{"inner status mismatch", string(bedrockThinkingRejection("InvokeModel", 422, core)), 400, false},
		{"different service", strings.Replace(stream, "Bedrock Runtime", "SageMaker Runtime", 1), 400, false},
		{"different exception", strings.Replace(stream, "ValidationException", "AccessDeniedException", 1), 400, false},
		{"operation mismatch", strings.Replace(stream, "Runtime: InvokeModelWithResponseStream,", "Runtime: InvokeModel,", 1), 400, false},
		{"unsupported operation", string(bedrockThinkingRejection("Converse", 400, core)), 400, false},
		{"missing request ID", strings.Replace(stream, "00000000-0000-0000-0000-000000000001", "", 1), 400, false},
		{"quoted wrapper", strings.Replace(stream, `"message":"`, `"message":"Invalid user input: `, 1), 400, false},
		{"quoted inner error", string(bedrockThinkingRejection("InvokeModel", 400, "Invalid tool result: "+core)), 400, false},
		{"unrelated validation", string(bedrockThinkingRejection("InvokeModel", 400, "max_tokens must be positive")), 400, false},
		{"malformed JSON", `{"error":`, 400, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			input := []byte(payload)
			got, ok := RecoverAnthropicThinking(input, tc.status, []byte(tc.rejection))
			if ok != tc.want || string(input) != payload {
				t.Fatalf("Bedrock 验签恢复决定或原请求不符: recovered=%v want=%v", ok, tc.want)
			}
			if !ok {
				if got != nil {
					t.Fatal("拒绝恢复时不应产生出站副本")
				}
				return
			}
			var actual, expected map[string]json.RawMessage
			_ = json.Unmarshal(got, &actual)
			_ = json.Unmarshal([]byte(strings.Replace(payload, `{"type":"thinking","thinking":"","signature":"OLD_SIGNATURE"},`, "", 1)), &expected)
			var actualMessages, expectedMessages []map[string]json.RawMessage
			_ = json.Unmarshal(actual["messages"], &actualMessages)
			_ = json.Unmarshal(expected["messages"], &expectedMessages)
			delete(actual, "messages")
			delete(expected, "messages")
			if !reflect.DeepEqual(actual, expected) || !reflect.DeepEqual(actualMessages, expectedMessages) {
				t.Fatalf("恢复后改变了历史正文、推理配置或精确数字: %s", got)
			}
		})
	}
}

// TestRecoverAnthropicBedrockActiveTools 验证包装解开后仍沿用旧轮定位和活动工具保护。
// 参数 t 为测试上下文；前置一轮完成历史及一轮未完成工具调用，只有精确指向旧 thinking 才能恢复。
// 脱敏路径、当前签名、缺少工具结果和不含剩余内容的历史均不清理；纯内存样本无需清理。
func TestRecoverAnthropicBedrockActiveTools(t *testing.T) {
	const old = `{"role":"assistant","content":[{"type":"thinking","signature":"OLD_SIGNATURE"},{"type":"text","text":"Previous answer."}]}`
	const payload = `{"messages":[{"role":"user","content":"First question."},` + old + `,{"role":"user","content":"Check the service."},{"role":"assistant","content":[{"type":"thinking","signature":"ACTIVE_SIGNATURE"},{"type":"tool_use","id":"check_1","name":"check","input":{}}]},{"role":"user","content":[{"type":"tool_result","tool_use_id":"check_1","content":"Healthy."}]}]}`
	for _, tc := range []struct {
		name, body, path string
		want             bool
	}{
		{"precise completed block", payload, "messages.1.content.0", true},
		{"masked location", payload, "***.***.content.0", false},
		{"active block", payload, "messages.3.content.0", false},
		{"text instead of thinking", payload, "messages.1.content.1", false},
		{"unanswered tool", strings.Replace(payload, `[{"type":"tool_result","tool_use_id":"check_1","content":"Healthy."}]`, `"Continue."`, 1), "messages.1.content.0", false},
		{"thinking-only old turn", strings.Replace(payload, `,{"type":"text","text":"Previous answer."}`, "", 1), "messages.1.content.0", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rejection := bedrockThinkingRejection("InvokeModelWithResponseStream", 400, tc.path+": Invalid `signature` in `thinking` block")
			got, ok := RecoverAnthropicThinking([]byte(tc.body), http.StatusBadRequest, rejection)
			if ok != tc.want {
				t.Fatalf("Bedrock 工具历史保护不符: recovered=%v want=%v", ok, tc.want)
			}
			if ok {
				var before, after struct{ Messages []map[string]json.RawMessage }
				_ = json.Unmarshal([]byte(tc.body), &before)
				_ = json.Unmarshal(got, &after)
				if !reflect.DeepEqual(before.Messages[2:], after.Messages[2:]) || strings.Contains(string(got), "OLD_SIGNATURE") || !strings.Contains(string(got), "Previous answer.") {
					t.Fatalf("恢复改写了活动工具链或历史答案: %s", got)
				}
			}
		})
	}
}
