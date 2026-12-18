package dialogue

import (
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	dpdiagnostics "github.com/sunqirui1987/xhub/internal/dataplane/diagnostics"
	llmdialogue "github.com/sunqirui1987/xhub/internal/llm/dialogue"
)

// TestProjectedHistoryBeforeTerminal 验证 Chat 的稀疏工具索引与文本交错时按公开顺序保存并保留自定义参数。
// 参数 t 为测试上下文，无返回值。内存写入器模拟流，覆盖提交失败、歧义参数和成功终态，无需清理。
func TestProjectedHistoryBeforeTerminal(t *testing.T) {
	for _, tc := range []struct {
		name, arguments string
		fail            bool
	}{
		{"plain", `"line 1\nline 2"`, false}, {"wrapped", `{"content":"line 1\nline 2"}`, false},
		{"ambiguous", `{"input":"x","content":"y"}`, false}, {"storage", `"line 1\nline 2"`, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w := httptest.NewRecorder()
			s := dialogueStream{writer: w, protocol: "openai-responses", model: "test", id: "resp_a", textBlock: -1,
				calls: map[int]*llmdialogue.Turn{}, blocks: map[int]int{}, toolIndices: map[int]int{}, toolBindings: map[string]llmdialogue.ToolBinding{"note": {Name: "note", Custom: true}}}
			committed := false
			storageErr := errors.New("history write failed")
			s.checkedCommit = func(r llmdialogue.DialogueResult) error {
				committed = true
				if strings.Contains(w.Body.String(), ".done") || strings.Contains(w.Body.String(), "response.completed") {
					t.Fatal("历史提交前发布了完成事件")
				}
				if tc.fail {
					return storageErr
				}
				history := ResponseHistory(llmdialogue.Dialogue{Source: "openai-responses", Native: map[string]any{"input": "First."}}, nil, r)
				if len(history) != 4 || history[1].Native["call_id"] != "call_b" || history[1].Native["input"] != "line 1\nline 2" || history[2].Native["type"] != "message" || history[3].Native["call_id"] != "call_a" {
					t.Fatalf("顺序、参数或工具归属丢失: %+v", history)
				}
				return nil
			}
			if err := s.toolDelta(7, "call_b", "note", tc.arguments); err != nil {
				t.Fatal(err)
			}
			if err := s.textDelta("Keep this text."); err != nil {
				t.Fatal(err)
			}
			if err := s.toolDelta(2, "call_a", "read", "{}"); err != nil {
				t.Fatal(err)
			}
			err := s.finish()
			switch {
			case tc.name == "ambiguous":
				if committed || !errors.Is(err, dpdiagnostics.ErrUnsupportedResponseBridge) || !strings.Contains(err.Error(), "custom tool") {
					t.Fatalf("参数错误不应伪装成存储失败: %v", err)
				}
			case tc.fail:
				if !errors.Is(err, storageErr) || !committed {
					t.Fatalf("存储失败未传播: %v", err)
				}
			case err != nil || !committed:
				t.Fatalf("历史未保存: %v", err)
			}
			if strings.Contains(w.Body.String(), "response.completed") != (err == nil) {
				t.Fatal("终态与历史提交结果不一致")
			}
		})
	}
}

// TestProjectedHistoryRejectsInvalidIndex 验证输出数不符、未知工具与重复索引不会写入会话。
// 参数 t 为测试上下文，无返回值。使用内存切片模拟无效映射，断言错误类别且不触发持久化，无需清理。
func TestProjectedHistoryRejectsInvalidIndex(t *testing.T) {
	s := dialogueStream{textBlock: 1, checkedCommit: func(llmdialogue.DialogueResult) error { t.Fatal("无效映射不应提交"); return nil }}
	for _, out := range [][]any{nil, {map[string]any{"type": "function_call"}, map[string]any{"type": "message"}}, {map[string]any{"type": "message"}, map[string]any{"type": "message"}}} {
		response := map[string]any{"output": out}
		err := s.commitProjectedResponse(llmdialogue.DialogueResult{}, response, []int{99}, make([]any, 2))
		if !errors.Is(err, dpdiagnostics.ErrUnsupportedResponseBridge) {
			t.Fatalf("应明确拒绝无效索引: %v", err)
		}
	}
}
