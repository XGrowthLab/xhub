package dialogue

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

// TestPDFBlockValidation 对照既有标准库严格解码，验证块边界、跨块换行、提前填充和尾部损坏。
// 参数 t 为单测上下文；使用内存数据，校验器不得为大附件分配等长的解码副本，测试结束由 GC 回收。
func TestPDFBlockValidation(t *testing.T) {
	encoding := base64.StdEncoding.Strict()
	for _, size := range []int{5, 6, 3070, 3071, 3072, 3073, 6144, 6145} {
		payload := encoding.EncodeToString([]byte("%PDF-" + strings.Repeat("a", size-5)))
		split := min(len(payload)-1, 4095)
		for _, value := range []string{
			payload, payload + "\r\n", payload[:split] + "\r\n" + payload[split:],
			payload + "QUJD", payload + "=", payload[:len(payload)-1], payload + "???",
			payload[:split] + "?" + payload[split:], "JVBERi1=", "", "\r\n",
		} {
			decoded, err := encoding.DecodeString(value)
			want := err == nil && bytes.HasPrefix(decoded, []byte("%PDF-"))
			if validPDFBytes(value) != want {
				t.Fatalf("分块校验偏离严格解码: 文件字节=%d, 编码长度=%d, 预期有效=%v, 解码错误=%v", size, len(value), want, err)
			}
		}
	}
}

// TestPDFDecodedLimit 验证 20 MiB 文件与多一字节文件可能有相同编码长度，不能仅按 Base64 长度放行。
// 参数 t 为单测上下文，纯内存合成文件无需外部清理。
func TestPDFDecodedLimit(t *testing.T) {
	header := base64.StdEncoding.EncodeToString([]byte("%PDF-1"))
	body := header + strings.Repeat("A", base64.StdEncoding.EncodedLen(maxInlinePDFBytes)-len(header)-1)
	if !validPDFBytes(body+"=") || validPDFBytes(body+"A") {
		t.Fatal("相同编码长度的 PDF 未按实际字节数限制在 20 MiB")
	}
}

// BenchmarkPDFValidation 对比协议投影与严格预算准入处理同一份 4 MiB PDF 的耗时和临时内存。
// 参数 b 为 Go 基准上下文；只在计时前构造合成文件，异常立即失败，内存夹具由测试进程回收。
func BenchmarkPDFValidation(b *testing.B) {
	const size = 4 << 20
	raw := bytes.Repeat([]byte("x"), size)
	copy(raw, "%PDF-1.4\n")
	encoded := base64.StdEncoding.EncodeToString(raw)
	for _, protocol := range []string{"openai-chat", "anthropic-messages"} {
		part, err := encodePDFPart(ContentPart{Type: "file", Filename: "sample.pdf", URL: "data:application/pdf;base64," + encoded}, protocol)
		if err != nil {
			b.Fatal(err)
		}
		b.Run(protocol+"/project", func(b *testing.B) {
			b.ReportAllocs()
			b.SetBytes(size)
			for b.Loop() {
				if _, err := parsePDFPart(part, protocol, "user"); err != nil {
					b.Fatal(err)
				}
			}
		})
		b.Run(protocol+"/budget", func(b *testing.B) {
			b.ReportAllocs()
			b.SetBytes(size)
			for b.Loop() {
				if err := ValidateBudgetInputPDF(part, protocol); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}

// pdfBody 构造带有前后文本的协议内联 PDF；protocol 为入口协议，返回独立请求与原始文件数据。
// 供纯内存跨协议测试使用，不访问外部服务或写入用户文件，测试结束由 GC 回收。
func pdfBody(protocol string) (map[string]any, string) {
	data := "data:application/pdf;base64," + base64.StdEncoding.EncodeToString([]byte("%PDF-1.4\nsynthetic\n%%EOF"))
	part, _ := encodePDFPart(ContentPart{Type: "file", Filename: "fixture.pdf", URL: data}, protocol)
	textType, field := "text", "messages"
	if protocol == "openai-responses" {
		textType, field = "input_text", "input"
	}
	return map[string]any{field: []any{map[string]any{"role": "user", "content": []any{map[string]any{"type": textType, "text": "Before 原文"}, part, map[string]any{"type": textType, "text": "After"}}}}}, data
}

// TestPDFProtocolMatrix 验证三种协议之间全部九种组合保留文件字节、名称、图文顺序与用户文本。
// 使用独立内存合成 PDF 和原始正文快照，不访问供应商、不写磁盘，测试完成自动回收。
func TestPDFProtocolMatrix(t *testing.T) {
	for _, source := range []string{"openai-chat", "openai-responses", "anthropic-messages"} {
		body, data := pdfBody(source)
		before, _ := json.Marshal(body)
		parsed, err := ParseDialogue(source, body)
		if err != nil || len(parsed.Turns) != 1 || len(parsed.Turns[0].Content) != 3 {
			t.Fatalf("%s 文件解析失败: %+v %v", source, parsed.Turns, err)
		}
		if parsed.Turns[0].Content[1].URL != data {
			t.Fatal("文件内容被改变")
		}
		for _, target := range []string{"openai-chat", "openai-responses", "anthropic-messages"} {
			encoded, err := EncodeDialogue(parsed, target, "upstream")
			if err != nil {
				t.Fatalf("%s -> %s: %v", source, target, err)
			}
			again, err := ParseDialogue(target, encoded)
			if err != nil || !reflect.DeepEqual(parsed.Turns, again.Turns) {
				t.Fatalf("%s -> %s 文件或顺序改变: %+v %v", source, target, again.Turns, err)
			}
		}
		after, _ := json.Marshal(body)
		if string(before) != string(after) {
			t.Fatal("原始请求被修改")
		}
	}
}

// TestPDFInputBoundaries 验证无效 Base64、错误 MIME、路径文件名、非用户角色及不透明引用均明确拒绝。
// 仅构造内存请求，不联网，不写文件，不保留测试数据。
func TestPDFInputBoundaries(t *testing.T) {
	for _, block := range []map[string]any{
		{"type": "input_file", "file_id": "file-private"},
		{"type": "input_file", "file_data": "https://example.com/a.pdf"},
		{"type": "input_file", "file_data": "data:text/plain;base64,JVBERi0="},
		{"type": "input_file", "file_data": "data:application/pdf;base64,???"},
		{"type": "input_file", "file_data": "data:application/pdf;base64,YWJj"},
		{"type": "input_file", "filename": "../x.pdf", "file_data": "data:application/pdf;base64,JVBERi0="},
		{"type": "input_file", "file_data": "data:application/pdf;base64," + strings.Repeat("A", base64.StdEncoding.EncodedLen(maxInlinePDFBytes)+4)},
	} {
		if _, err := parsePDFPart(block, "openai-responses", "user"); err == nil {
			t.Fatal("非法 PDF 被接受")
		}
	}
	body, _ := pdfBody("openai-chat")
	block := body["messages"].([]any)[0].(map[string]any)["content"].([]any)[1].(map[string]any)
	if _, err := parsePDFPart(block, "openai-chat", "assistant"); err == nil {
		t.Fatal("非用户文件被接受")
	}
	if _, err := encodePDFPart(ContentPart{Type: "file", Filename: "a.pdf", URL: "https://example.com"}, "openai-chat"); err == nil {
		t.Fatal("远程文件被静默转换")
	}
}

// TestPDFBudgetValidation 验证严格预算复用格式校验时允许缓存提示、保留原始正文并拒绝文件引用。
// 使用三协议合成内存数据和独立副本，不访问网络或持久资源，测试结束自动回收。
func TestPDFBudgetValidation(t *testing.T) {
	for _, protocol := range []string{"openai-chat", "openai-responses", "anthropic-messages"} {
		body, _ := pdfBody(protocol)
		field := "messages"
		if protocol == "openai-responses" {
			field = "input"
		}
		block := body[field].([]any)[0].(map[string]any)["content"].([]any)[1].(map[string]any)
		block["cache_control"] = map[string]any{"type": "ephemeral"}
		before, _ := json.Marshal(block)
		if err := ValidateBudgetInputPDF(block, protocol); err != nil {
			t.Fatalf("%s 合法 PDF 被预算校验拒绝: %v", protocol, err)
		}
		after, _ := json.Marshal(block)
		if string(before) != string(after) {
			t.Fatal("预算校验修改了原始 PDF 内容")
		}
	}
	if err := ValidateBudgetInputPDF(map[string]any{"type": "input_file", "file_id": "opaque"}, "openai-responses"); err == nil {
		t.Fatal("不透明文件引用不能用于严格预算")
	}
}
