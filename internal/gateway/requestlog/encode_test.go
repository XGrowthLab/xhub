package requestlog

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// TestPromptJSONKeepsHeadersBodyAndResponse 前置含凭据的请求，验证正文、查询和头脱敏；内存测试无需清理。
func TestPromptJSONKeepsHeadersBodyAndResponse(t *testing.T) {
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions", nil)
	req.Header.Set("Authorization", "Bearer sk-local-master")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Request-Id", "trace-1")
	messages, response, proxy := Encode(req,
		[]byte(`{"model":"gpt-4o-mini","messages":[{"role":"user","content":"hello"}]}`),
		[]byte(`{"id":"chatcmpl-1","choices":[{"message":{"role":"assistant","content":"hi"}}]}`),
	)
	var msgs []map[string]any
	if err := json.Unmarshal([]byte(messages), &msgs); err != nil {
		t.Fatal(err)
	}
	if len(msgs) != 1 || msgs[0]["content"] != "hello" {
		t.Fatalf("messages %s", messages)
	}
	if !strings.Contains(response, "chatcmpl-1") || !strings.Contains(response, `"hi"`) {
		t.Fatalf("response %s", response)
	}
	var doc map[string]any
	if err := json.Unmarshal([]byte(proxy), &doc); err != nil {
		t.Fatal(err)
	}
	if doc["method"] != "POST" || doc["url"] != "/v1/chat/completions" {
		t.Fatalf("proxy %s", proxy)
	}
	headers, _ := doc["headers"].(map[string]any)
	if headers["Authorization"] != "***" {
		t.Fatalf("authorization leaked: %v", headers)
	}
	if headers["X-Request-Id"] != "trace-1" || headers["Content-Type"] != "application/json" {
		t.Fatalf("headers %v", headers)
	}
	body, _ := doc["body"].(map[string]any)
	if body["model"] != "gpt-4o-mini" {
		t.Fatalf("body %v", body)
	}
	if strings.Contains(proxy, "sk-local-master") || strings.Contains(messages, "sk-") {
		t.Fatalf("secret leaked: %s", proxy)
	}
	polled := httptest.NewRequest(http.MethodGet, "/api/v1/generate/record-info?taskId=suno-1", nil)
	_, _, polledProxy := Encode(polled, nil, []byte(`{"data":{"taskId":"suno-1"}}`))
	if !strings.Contains(polledProxy, "/api/v1/generate/record-info?taskId=suno-1") {
		t.Fatalf("query dropped %s", polledProxy)
	}
}

// TestEncodeRedactsQueryAndCustomCredentialHeaders 验证日志文档对常见查询凭据和扩展鉴权头脱敏。
// 前置合成 HTTP 请求，不修改原始请求；不访问外部服务，无持久数据需要清理。
func TestEncodeRedactsQueryAndCustomCredentialHeaders(t *testing.T) {
	req := httptest.NewRequest(http.MethodPost, "/v1/chat/completions?api_key=secret-query&taskId=task-1", nil)
	req.Header.Set("X-Custom-Token", "secret-header")
	_, _, proxy := Encode(req, []byte(`{"messages":[{"content":"Hello"}]}`), nil)
	if strings.Contains(proxy, "secret-query") || strings.Contains(proxy, "secret-header") || !strings.Contains(proxy, "taskId=task-1") {
		t.Fatalf("凭据脱敏或普通查询参数保存错误: %s", proxy)
	}
	if req.URL.Query().Get("api_key") != "secret-query" || req.Header.Get("X-Custom-Token") != "secret-header" {
		t.Fatal("日志脱敏修改了实际请求")
	}
}

// TestEncodeOmitsInlinePDF 验证三协议的文件字节不会写入请求日志，普通文字与文件名称仍可排障。
// 使用独立内存 JSON 和 HTTP 请求，覆盖损坏 JSON 的保守降级；不写盘、不修改原始请求，无需清理。
func TestEncodeOmitsInlinePDF(t *testing.T) {
	for _, raw := range []string{
		`{"messages":[{"content":[{"type":"text","text":"Keep this text"},{"type":"file","file":{"filename":"sample.pdf","file_data":"data:application/pdf;base64,secretpdf"}}]}]}`,
		`{"input":[{"content":[{"type":"input_file","filename":"sample.pdf","file_data":"data:application/pdf;base64,secretpdf"},{"type":"input_text","text":"Keep this text"}]}]}`,
		`{"messages":[{"content":[{"type":"document","title":"sample.pdf","source":{"type":"base64","media_type":"application/pdf","data":"secretpdf"}},{"type":"text","text":"Keep this text"}]}]}`,
	} {
		messages, _, proxy := Encode(nil, []byte(raw), nil)
		if strings.Contains(messages+proxy, "secretpdf") || !strings.Contains(proxy, "sample.pdf") || !strings.Contains(proxy, "Keep this text") || !strings.Contains(proxy, "[file content omitted]") {
			t.Fatalf("PDF 日志脱敏或普通信息保留失败: %s", proxy)
		}
	}
	_, _, proxy := Encode(nil, []byte(`{"file_data":"secretpdf`), nil)
	if strings.Contains(proxy, "secretpdf") || !strings.Contains(proxy, "unparsed body omitted") {
		t.Fatal("损坏正文包含文件时应保守省略")
	}
}

// TestRedactSecretTextHandlesEmbeddedKeys 验证普通任务标识保留且独立和嵌入的密钥样式被掩盖；纯函数无需清理。
func TestRedactSecretTextHandlesEmbeddedKeys(t *testing.T) {
	got := redactSecretText("task-1 sk-short prefixsk-ABCDEFGHIJKLMNOPQRST")
	if !strings.Contains(got, "task-1") || strings.Contains(got, "sk-short") || strings.Contains(got, "sk-ABCDEFGHIJKLMNOPQRST") {
		t.Fatalf("密钥或普通标识处理错误: %s", got)
	}
}

// TestEncodeStreamFiles 用 t 在内存中验证多附件终态与无法组装的原生 SSE 都不会保留文件原件。
// 同时检查正常文本和客户端原始字节不变，无外部服务和持久化资源。
func TestEncodeStreamFiles(t *testing.T) {
	for _, tc := range []struct{ frame, want string }{
		{`{"type":"response.completed","response":{"output":[{"file_data":"private-pdf-1"},{"file_data":"private-pdf-2"},{"text":"Safe text"}]}}`, "Safe text"},
		{`{"type":"content_block_start","content_block":{"source":{"media_type":"application/pdf","type":"base64","data":"private-pdf-3"}}}`, "file content omitted"},
		{`{"type":"content_block_delta","delta":{"text":"Safe text"}}`, "Safe text"},
	} {
		wire := "data: " + tc.frame + "\r\n\r\n"
		raw := []byte(wire)
		_, response, _ := Encode(nil, nil, raw)
		if strings.Contains(response, "private-pdf") || !strings.Contains(response, tc.want) || string(raw) != wire {
			t.Fatalf("流式日志的文件处理影响了原文或遗漏了附件，期望保留 %q", tc.want)
		}
	}
}

// TestEncodeMultilineStreamFiles 在 t 内存中组合真实多行 SSE 终态、附件和坏帧。
// 验证 CRLF、注释、缺失尾空行及损坏事件的日志降级，既不改客户端字节也不落附件，无需外部清理。
func TestEncodeMultilineStreamFiles(t *testing.T) {
	for _, tc := range []struct{ wire, want string }{
		{"event: response.completed\r\ndata: {\"type\":\"response.completed\",\r\n: ping\r\ndata: \"response\":{\"id\":\"resp_safe\",\"output\":[{\"file_data\":\"private-pdf\"}]}}\r\n\r\n", "resp_safe"},
		{"event: content_block_start\ndata: {\"type\":\"content_block_start\",\ndata: \"content_block\":{\"source\":{\"type\":\"base64\",\"media_type\":\"application/pdf\",\"data\":\"private-pdf\"}}}\n\ndata: {\"type\":\"message_stop\"}\n\n", "file content omitted"},
		{"data: {\"choices\": [\ndata: {\"delta\":{\"content\":\"Keep text\",\"file_data\":\"private-pdf\"}}]}", "Keep text"},
		{"data: {\"file_data\":\"private-pdf", "omitted"},
		{"data: [{\"file_data\":\"private-pdf\"}]\n\n", "omitted"},
		{"data: {\"type\":\"content_block_delta\",\ndata: \"delta\":{\"text\":\"Keep text\"}}\n\n", "Keep text"},
		{"data: {\"delta\":{\"text\":\"Explain file_data and application/pdf\"}}\n\n", "Explain file_data and application/pdf"},
	} {
		raw := []byte(tc.wire)
		_, got, _ := Encode(nil, nil, raw)
		if strings.Contains(got, "private-pdf") || !strings.Contains(got, tc.want) || string(raw) != tc.wire {
			t.Errorf("多行响应日志应保留 %q、去除附件且不修改输入，实际附件泄露 %v", tc.want, strings.Contains(got, "private-pdf"))
		}
	}
}
