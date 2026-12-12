package dialogue

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"strings"
	"unicode"
)

const maxInlinePDFBytes = 20 << 20
const inlinePDFPrefix = "data:application/pdf;base64,"

// validPDFBytes 校验已通过编码长度限制的 Base64 内容，返回是否符合 PDF 文件头、字节上限和严格编码。
// 投影与预算校验只需要判断格式，不需要保存解码后的文件。分块复用缓冲，任何损坏的尾部都必须拒绝。
func validPDFBytes(data string) bool {
	const block = 4096
	var encoded [block]byte
	var decoded [block / 4 * 3]byte
	encoding := base64.StdEncoding.Strict()
	total := 0
	data = strings.TrimRight(data, "\r\n")
	for len(data) != 0 {
		// 标准库允许 CR/LF。每块须凑齐四字符分组，避免将跨块换行误判为截断；
		// 常见单行数据直接拷贝，换行数据也无需构造一份完整的去换行文件。
		size := 0
		for size < block && len(data) != 0 {
			count := min(len(data), block-size)
			s := data[:count]
			data = data[count:]
			if strings.IndexByte(s, '\n') < 0 && strings.IndexByte(s, '\r') < 0 {
				size += copy(encoded[size:], s)
				continue
			}
			for i := range len(s) {
				if s[i] != '\r' && s[i] != '\n' {
					encoded[size] = s[i]
					size++
				}
			}
		}
		n, err := encoding.Decode(decoded[:], encoded[:size])
		// 完整的中间块不允许填充，否则拼接两个独立的 Base64 串会被误当成同一个文件。
		if err != nil || (len(data) != 0 && n != len(decoded)) || (total == 0 && !bytes.HasPrefix(decoded[:n], []byte("%PDF-"))) {
			return false
		}
		total += n
	}
	return total > 0 && total <= maxInlinePDFBytes
}

// parsePDFPart 解析用户的内联 PDF；block、protocol 和 role 是入口协议的原始内容块。
// 返回跨协议文件项或明确错误；只接受有界 Base64 PDF，不下载地址、不解析文档，也不静默丢弃文件引用。
// 协议桥接时构造 data URL，严格预算只校验数据，不需要分配投影。
func parsePDFPart(block map[string]any, protocol, role string) (ContentPart, error) {
	return inspectPDFPart(block, protocol, role, true)
}

// inspectPDFPart 供协议投影和严格预算共用同一套文件校验。前三个参数为内容块、协议与消息角色。
// project 为真时返回带 data URL 的文件项，否则仅返回元信息，错误时不得将文件发往上游。
func inspectPDFPart(block map[string]any, protocol, role string, project bool) (ContentPart, error) {
	part := ContentPart{Type: "file", Filename: "document.pdf"}
	if role != "user" {
		return part, fmt.Errorf("document content requires user role")
	}
	var data, filename string
	switch protocol {
	case "openai-chat":
		if block["type"] != "file" || dialogueFields(block, "type", "file") != nil {
			return part, fmt.Errorf("unsupported Chat file content")
		}
		file := dialogueMap(block["file"])
		if file == nil || dialogueFields(file, "filename", "file_data") != nil {
			return part, fmt.Errorf("inline Chat PDF required")
		}
		data, _ = file["file_data"].(string)
		if v := file["filename"]; v != nil {
			var ok bool
			filename, ok = v.(string)
			if !ok {
				return part, fmt.Errorf("invalid PDF filename")
			}
		}
	case "openai-responses":
		if block["type"] != "input_file" || dialogueFields(block, "type", "filename", "file_data") != nil {
			return part, fmt.Errorf("inline Responses PDF required")
		}
		data, _ = block["file_data"].(string)
		if v := block["filename"]; v != nil {
			var ok bool
			filename, ok = v.(string)
			if !ok {
				return part, fmt.Errorf("invalid PDF filename")
			}
		}
	case "anthropic-messages":
		if block["type"] != "document" || dialogueFields(block, "type", "source", "title") != nil {
			return part, fmt.Errorf("unsupported Messages document content")
		}
		source := dialogueMap(block["source"])
		if source == nil || dialogueFields(source, "type", "media_type", "data") != nil || source["type"] != "base64" || source["media_type"] != "application/pdf" {
			return part, fmt.Errorf("inline Messages PDF required")
		}
		b64, ok := source["data"].(string)
		if !ok {
			return part, fmt.Errorf("PDF data must be a string")
		}
		data = b64
		if v := block["title"]; v != nil {
			var valid bool
			filename, valid = v.(string)
			if !valid {
				return part, fmt.Errorf("invalid PDF title")
			}
		}
	default:
		return part, fmt.Errorf("unsupported PDF protocol")
	}
	if filename != "" {
		if len(filename) > 255 || strings.ContainsAny(filename, "/\\") || strings.IndexFunc(filename, unicode.IsControl) >= 0 {
			return part, fmt.Errorf("invalid PDF filename")
		}
		part.Filename = filename
	}
	encoded := data
	if protocol != "anthropic-messages" {
		var ok bool
		encoded, ok = strings.CutPrefix(data, inlinePDFPrefix)
		if !ok {
			return part, fmt.Errorf("PDF must be a bounded inline base64 data URL")
		}
	}
	if len(encoded) > base64.StdEncoding.EncodedLen(maxInlinePDFBytes) {
		return part, fmt.Errorf("PDF must be a bounded inline base64 data URL")
	}
	if !validPDFBytes(encoded) {
		return part, fmt.Errorf("invalid PDF bytes")
	}
	if project {
		part.URL = data
		if protocol == "anthropic-messages" {
			part.URL = inlinePDFPrefix + data
		}
	}
	return part, nil
}

// encodePDFPart 把已校验的内联 PDF 映射到目标协议；part 为共享投影，protocol 为目标协议。
// 返回协议内容块或不支持错误；保留文件字节及文件名，不获取远端资源，供 EncodeDialogue 调用。
func encodePDFPart(part ContentPart, protocol string) (map[string]any, error) {
	if !strings.HasPrefix(part.URL, inlinePDFPrefix) || part.Filename == "" {
		return nil, fmt.Errorf("validated inline PDF required")
	}
	switch protocol {
	case "openai-chat":
		return map[string]any{"type": "file", "file": map[string]any{"filename": part.Filename, "file_data": part.URL}}, nil
	case "openai-responses":
		return map[string]any{"type": "input_file", "filename": part.Filename, "file_data": part.URL}, nil
	case "anthropic-messages":
		return map[string]any{"type": "document", "title": part.Filename, "source": map[string]any{"type": "base64", "media_type": "application/pdf", "data": strings.TrimPrefix(part.URL, inlinePDFPrefix)}}, nil
	default:
		return nil, fmt.Errorf("PDF content requires a supported protocol")
	}
}

// ValidateBudgetInputPDF 供严格预算校验用户内联文件；block 和 protocol 为实际入站内容及协议。
// 返回格式错误；缓存提示由预算层单独检查，本函数不保存或修改文件，也不允许不透明引用。
func ValidateBudgetInputPDF(block map[string]any, protocol string) error {
	copy := make(map[string]any, len(block))
	for key, value := range block {
		if key != "cache_control" {
			copy[key] = value
		}
	}
	_, err := inspectPDFPart(copy, protocol, "user", false)
	return err
}
