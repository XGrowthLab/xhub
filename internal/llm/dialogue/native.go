package dialogue

// 映射依据及 MIT 授权见 third_party/litellm/NOTICE.md；不包含 enterprise 代码或 Python 运行时依赖。

import (
	"encoding/json"
	"fmt"
	"maps"
	"math"
	"slices"
	"strings"
	"unicode/utf8"
)

// cloneObject 复制 JSON 对象供协议投影与模型改名使用；参数为原始正文，返回独立对象或编码错误。
// 请求/响应适配器调用；不共享嵌套引用，不允许非 JSON 值。保留请求解码后已有的精确数字，无外部副作用。
func cloneObject(body map[string]any) (map[string]any, error) {
	if body == nil {
		return nil, fmt.Errorf("JSON object required")
	}
	// 已解码的对象和数组需要独立；字符串不可变，可以共享。这样无需为每个候选重读整段对话。
	if cloned, ok := cloneDecodedJSON(body, 0); ok {
		return cloned.(map[string]any), nil
	}
	// 内部调用方也能传入自定义 Marshaler、整数切片或异常数据；让原编解码过程决定其表示和错误。
	raw, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	copyExactNumbers(out, body)
	return out, nil
}

// cloneDecodedJSON 供 cloneObject 复制解码器产生的 JSON 值，只共享不可变标量。value 是当前节点，depth 从根的 0 开始。
// 返回独立的对象或数组；false 表示需要用标准 JSON 编解码处理该根。限制快速路径栈深，让深树及循环仍走原校验。
func cloneDecodedJSON(value any, depth int) (any, bool) {
	if depth > 64 {
		return nil, false
	}
	switch v := value.(type) {
	case nil, bool:
		return v, true
	case string:
		// 标准编码器会替换非法 UTF-8；只有原样往返的字符串才可直接共享。
		return v, utf8.ValidString(v)
	case float64:
		return v, !math.IsInf(v, 0) && !math.IsNaN(v)
	case json.Number:
		// 标准解码会拒绝超出 float64 范围的值；对有效数值仍保留原字面量和精度。
		_, err := v.Float64()
		return v, err == nil && json.Valid([]byte(v))
	case map[string]any:
		if v == nil {
			return nil, true
		}
		out := make(map[string]any, len(v))
		for k, item := range v {
			if !utf8.ValidString(k) {
				return nil, false
			}
			copied, ok := cloneDecodedJSON(item, depth+1)
			if !ok {
				return nil, false
			}
			out[k] = copied
		}
		return out, true
	case []any:
		if v == nil {
			return nil, true
		}
		out := make([]any, len(v))
		for i, item := range v {
			copied, ok := cloneDecodedJSON(item, depth+1)
			if !ok {
				return nil, false
			}
			out[i] = copied
		}
		return out, true
	default:
		return nil, false
	}
}

// copyExactNumbers 把 source 中已解析的精确数字移入 target 中对应的 JSON 对象或数组。
// cloneObject 回退到标准编解码后调用。函数返回应保留的值，只改写 target，保留其他数字的既有 Go 类型。
func copyExactNumbers(target, source any) any {
	switch source := source.(type) {
	case json.Number:
		return source
	case map[string]any:
		if object, ok := target.(map[string]any); ok {
			for key, value := range object {
				object[key] = copyExactNumbers(value, source[key])
			}
		}
	case []any:
		if items, ok := target.([]any); ok {
			for i := range min(len(items), len(source)) {
				items[i] = copyExactNumbers(items[i], source[i])
			}
		}
	}
	return target
}

// projectedFieldPositions 保存投影前的消息位置和工具路径，只用于当前请求的诊断。
type projectedFieldPositions struct {
	turns []int
	tools []string
}

// ParseDialogue 同时保存原协议正文和可桥接的文本、用户图片和函数投影，参数为入口协议与护栏后的正文。
// 统一入口调用；同协议交由上游校验新增字段，跨协议仅允许已映射的能力，返回输入错误或私有对话。
// 参考 LiteLLM 的原生适配优先、桥接后备分层，不按模型名称猜测协议；未知能力不会被悄悄删除后外发。
// Responses 规范已识别的完整公开历史：旧桥接 ID 和 Grok 公开摘要元数据；其他原生项、密文和引用保留身份。
func ParseDialogue(protocol string, body map[string]any) (Dialogue, error) {
	if protocol != "openai-responses" && protocol != "openai-chat" && protocol != "anthropic-messages" {
		return parseUnifiedDialogue(protocol, body, projectedFieldPositions{})
	}
	native, err := cloneObject(body)
	if err != nil {
		return Dialogue{}, err
	}
	if protocol == "openai-responses" {
		normalizeLegacyResponsesTextIDs(native)
		normalizeResponsesMessageMetadata(native)
	}
	// 后台异步生成需要检索/取消生命周期，当前标准入口只有受控的临时续接，必须在外发前拒绝。
	if value := native["background"]; value != nil {
		flag, ok := value.(bool)
		if !ok {
			return Dialogue{}, fmt.Errorf("background must be boolean")
		}
		if flag {
			return Dialogue{}, fmt.Errorf("background Responses require a native lifecycle endpoint")
		}
	}
	if value := native["n"]; value != nil {
		number, ok := dialogueNumber(value)
		if !ok || number != 1 {
			return Dialogue{}, fmt.Errorf("only one completion is supported")
		}
	}
	projected := map[string]any{}
	for _, key := range []string{"model", "stream", "stream_options", "tools", "tool_choice", "max_tokens", "max_completion_tokens", "max_output_tokens", "temperature", "top_p"} {
		if v, ok := native[key]; ok {
			projected[key] = v
		}
	}
	key := "messages"
	if protocol == "openai-responses" {
		key = "input"
		projected["instructions"] = native["instructions"]
	}
	if protocol == "anthropic-messages" {
		projected["system"] = stripCacheHints(native["system"])
	}
	value := native[key]
	if text, ok := value.(string); ok && protocol == "openai-responses" {
		value = []any{map[string]any{"role": "user", "content": text}}
	}
	if value == nil {
		return parseUnifiedDialogue(protocol, projected, projectedFieldPositions{})
	}
	if protocol == "openai-chat" && (native["input"] != nil || native["previous_response_id"] != nil) {
		return Dialogue{}, fmt.Errorf("unsupported unified capability: Responses fields on Chat")
	}
	items, ok := value.([]any)
	if !ok || len(items) == 0 {
		return Dialogue{}, fmt.Errorf("nonempty conversation is required")
	}
	var bridgeError error
	if protocol == "openai-responses" {
		var boundary string
		boundary, err = projectResponsesStreamOptions(native, projected)
		if err != nil {
			return Dialogue{}, atRequestField("stream_options", err)
		}
		if boundary != "" {
			bridgeError = &RequestFieldError{Field: "stream_options", Message: boundary}
		}
	}
	var turns []any
	var positions projectedFieldPositions
	responseTools := append([]any(nil), dialogueList(native["tools"])...)
	toolPaths := map[int]string{}
	for i, item := range items {
		m := dialogueMap(item)
		if m == nil {
			return Dialogue{}, fmt.Errorf("conversation item must be an object")
		}
		cp, _ := cloneObject(m)
		if protocol == "openai-chat" {
			if err := projectWorkBuddyMessageTracking(cp); err != nil {
				return Dialogue{}, err
			}
			if err := projectChatToolIndices(cp); err != nil {
				return Dialogue{}, err
			}
		}
		if protocol == "anthropic-messages" {
			for j, value := range dialogueList(cp["content"]) {
				citationBoundary, err := projectMessagesCitations(dialogueMap(value))
				if err != nil {
					return Dialogue{}, atRequestField(fmt.Sprintf("messages[%d].content[%d]", i, j), err)
				}
				if citationBoundary != "" {
					bridgeError = &RequestFieldError{Field: fmt.Sprintf("messages[%d].content[%d].citations", i, j), Message: citationBoundary}
				}
				if err := projectMessagesCaller(dialogueMap(value)); err != nil {
					return Dialogue{}, atRequestField(fmt.Sprintf("messages[%d].content[%d].caller", i, j), err)
				}
			}
		}
		if protocol == "openai-responses" {
			switch dialogueString(cp["type"]) {
			case "additional_tools":
				// Codex 会把延迟工具声明放在输入项里；它们是工具定义，不是用户消息，必须与顶层工具一同双向映射。
				definitions, ok := cp["tools"].([]any)
				if !ok {
					return Dialogue{}, &RequestFieldError{Field: fmt.Sprintf("input[%d].tools", i), Message: "additional_tools requires tools array"}
				}
				for j := range definitions {
					toolPaths[len(responseTools)+j] = fmt.Sprintf("input[%d].tools[%d]", i, j)
				}
				responseTools = append(responseTools, definitions...)
				continue
			case "web_search_call":
				if !ValidWebSearchHistory(cp) {
					return Dialogue{}, &RequestFieldError{Field: fmt.Sprintf("input[%d]", i), Message: "invalid web search history item"}
				}
				// 搜索执行事实只能由原生 Responses 保留；跨协议不伪造工具结果，也不重复执行历史搜索。
				bridgeError = &RequestFieldError{Field: fmt.Sprintf("input[%d].type", i), Message: "web search history requires native Responses"}
				continue
			case "tool_search_call", "tool_search_output":
				// 客户端执行工具发现等价于一次工具往返；结果中的定义必须在下一次 Chat 请求中真正可调用。
				definitions, err := projectClientSearchHistory(cp)
				if err != nil {
					// 托管搜索历史没有通用 Chat 等价物；保留原生正文，桥接明确拒绝，不假装已经执行搜索。
					bridgeError = atRequestField(fmt.Sprintf("input[%d]", i), err)
					continue
				}
				for j := range definitions {
					toolPaths[len(responseTools)+j] = fmt.Sprintf("input[%d].tools[%d]", i, j)
				}
				responseTools = append(responseTools, definitions...)
			case "", "message", "function_call", "function_call_output", "custom_tool_call", "custom_tool_call_output":
				if err := projectAgentCall(cp); err != nil {
					return Dialogue{}, atRequestField(fmt.Sprintf("input[%d]", i), err)
				}
			case "reasoning":
				if cp["encrypted_content"] != nil {
					bridgeError = &RequestFieldError{Field: fmt.Sprintf("input[%d].encrypted_content", i), Message: "encrypted reasoning history requires native Responses"}
					continue
				}
				// 官方客户端会为公开推理补 encrypted_content:null；共享投影移除空占位，原生正文仍保留原值。
				delete(cp, "encrypted_content")
			case "compaction":
				// 压缩历史承载不可重建的上下文，必须保留完整密文且只交原生 Responses 校验。
				if cipher, ok := cp["encrypted_content"].(string); !ok || strings.TrimSpace(cipher) == "" {
					return Dialogue{}, &RequestFieldError{Field: fmt.Sprintf("input[%d].encrypted_content", i), Message: "compaction requires nonempty encrypted_content"}
				}
				bridgeError = &RequestFieldError{Field: fmt.Sprintf("input[%d].type", i), Message: "input item compaction requires native Responses"}
				continue
			case "item_reference":
				bridgeError = &RequestFieldError{Field: fmt.Sprintf("input[%d].type", i), Message: "input item item_reference requires native Responses"}
				continue
			default:
				return Dialogue{}, &RequestFieldError{Field: fmt.Sprintf("input[%d].type", i), Message: "unsupported input item " + dialogueString(cp["type"])}

			}
		}
		if protocol == "openai-responses" {
			boundary, err := projectResponsesToolImages(cp)
			if err != nil {
				return Dialogue{}, err
			}
			if boundary != "" {
				bridgeError = &RequestFieldError{Field: fmt.Sprintf("input[%d].output", i), Message: boundary}
			}
		}
		for _, field := range []string{"phase", "namespace"} {
			if cp[field] != nil {
				bridgeError = &RequestFieldError{Field: fmt.Sprintf("%s[%d].%s", key, i, field), Message: "requires native " + protocol}
				delete(cp, field)
			}
		}
		refusalBridgeError, err := projectRefusalHistory(protocol, cp)
		if err != nil {
			return Dialogue{}, err
		}
		if refusalBridgeError != "" {
			bridgeError = &RequestFieldError{Field: fmt.Sprintf("%s[%d].content", key, i), Message: refusalBridgeError}
		}
		cp["content"] = stripCacheHints(cp["content"])
		if protocol == "anthropic-messages" {
			if value, exists := cp["output_config"]; exists {
				field := fmt.Sprintf("messages[%d].output_config", i)
				if dialogueMap(value) == nil {
					return Dialogue{}, &RequestFieldError{Field: field, Message: "output_config must be an object"}
				}
				// 会话中途调整推理强度的语义与顶层配置不同，完整保留给原生上游。
				bridgeError = &RequestFieldError{Field: field, Message: "per-message output_config requires native Messages"}
				delete(cp, "output_config")
			}
			// cache_control 是缓存性能提示，桥接不能保证命中；保留原文、工具结果及其错误文本。
			parts := dialogueList(cp["content"])
			for j, part := range parts {
				block := dialogueMap(part)
				if hosted, err := ValidateMessagesServerBlock(block); hosted {
					field := fmt.Sprintf("messages[%d].content[%d]", i, j)
					if err != nil {
						return Dialogue{}, atRequestField(field, err)
					}
					if cp["role"] != "assistant" {
						return Dialogue{}, &RequestFieldError{Field: field + ".type", Message: "server tool history requires an assistant message"}
					}
					bridgeError = &RequestFieldError{Field: field + ".type", Message: "server tool history requires native Messages"}
					// 在共享副本留空位以保留后续字段错误的原索引。原生续轮仍送回完整工具调用和结果。
					parts[j] = map[string]any{"type": "text", "text": ""}
					continue
				}
				// 工具发现引用只能原协议重放；共享文本投影不能因此阻断原生请求，也不能丢引用后跨协议发送。
				referenceBoundary, e := projectMessagesToolReferences(block, dialogueString(cp["role"]))
				if e != nil {
					return Dialogue{}, atRequestField(fmt.Sprintf("messages[%d].content[%d]", i, j), e)
				}
				if referenceBoundary != "" {
					bridgeError = &RequestFieldError{Field: fmt.Sprintf("messages[%d].content[%d]", i, j), Message: referenceBoundary}
				}
				imageBoundary, e := projectMessagesToolResultImages(block, dialogueString(cp["role"]))
				if e != nil {
					return Dialogue{}, atRequestField(fmt.Sprintf("messages[%d].content[%d]", i, j), e)
				}
				if imageBoundary != "" {
					bridgeError = &RequestFieldError{Field: fmt.Sprintf("messages[%d].content[%d].content", i, j), Message: imageBoundary}
				}
				if block["is_error"] == true && block["tool_use_id"] != nil {
					text, e := textContent(block["content"])
					if e != nil {
						return Dialogue{}, e
					}
					block["content"] = "[tool_error] " + text
					block["is_error"] = false
				}
			}
		}
		turns = append(turns, cp)
		positions.turns = append(positions.turns, i)
	}
	projected[key] = turns
	var tools []any
	var bindings map[string]ToolBinding
	if protocol == "openai-responses" {
		projection, err := projectAgentTools(responseTools, toolPaths)
		if err != nil {
			return Dialogue{}, err
		}
		tools, bindings, positions.tools = projection.tools, projection.bindings, projection.fields
		if projection.bridgeError != nil {
			bridgeError = projection.bridgeError
		}
		// 指定的 namespace/custom 工具选择也必须使用相同的 Chat 函数名，避免选择一个未注册名称。
		if choice := dialogueMap(native["tool_choice"]); choice != nil {
			if choice["type"] == "function" || choice["type"] == "custom" {
				projected["tool_choice"] = map[string]any{"type": "function", "name": qualifiedToolName(dialogueString(choice["namespace"]), dialogueString(choice["name"]))}
			} else if choice["type"] == "tool_search" && bindings["tool_search"].ClientSearch {
				projected["tool_choice"] = map[string]any{"type": "function", "name": "tool_search"}
			}
		}
	}
	for i, value := range dialogueList(native["tools"]) {
		if protocol == "openai-responses" {
			break
		}
		tool := dialogueMap(value)
		if tool == nil {
			return Dialogue{}, fmt.Errorf("tool must be an object")
		}
		cp, _ := cloneObject(tool)
		delete(cp, "cache_control")
		if protocol == "anthropic-messages" {
			field := fmt.Sprintf("tools[%d]", i)
			if name := messagesServerToolName(dialogueString(cp["type"])); name != "" {
				// 托管工具由 Anthropic 执行，没有客户端函数 schema。原生保留全部配置和用量上限。
				if dialogueString(cp["name"]) != name {
					return Dialogue{}, &RequestFieldError{Field: field + ".name", Message: "invalid name for the server tool type"}
				}
				option := ".type"
				if _, exists := cp["max_uses"]; exists {
					option = ".max_uses"
				}
				bridgeError = &RequestFieldError{Field: field + option, Message: "server tools require native Messages"}
				continue
			}
			if value, exists := cp["eager_input_streaming"]; exists {
				flag, ok := value.(bool)
				if !ok {
					return Dialogue{}, &RequestFieldError{Field: field + ".eager_input_streaming", Message: "eager_input_streaming must be boolean"}
				}
				if flag {
					bridgeError = &RequestFieldError{Field: field + ".eager_input_streaming", Message: "fine-grained tool streaming requires native Messages"}
				}
				delete(cp, "eager_input_streaming")
			}
			// 延迟加载只在原协议生效；false 可按普通工具转换，true 依赖 Anthropic 的发现机制。
			if value, exists := cp["defer_loading"]; exists {
				flag, ok := value.(bool)
				if !ok {
					return Dialogue{}, &RequestFieldError{Field: fmt.Sprintf("tools[%d].defer_loading", i), Message: "defer_loading must be boolean"}
				}
				if flag {
					bridgeError = &RequestFieldError{Field: fmt.Sprintf("tools[%d].defer_loading", i), Message: "deferred Messages tools require native Messages"}
				}
				delete(cp, "defer_loading")
			}
			positions.tools = append(positions.tools, field)
		}
		tools = append(tools, cp)
	}
	if _, exists := native["tools"]; exists {
		if _, ok := native["tools"].([]any); !ok {
			return Dialogue{}, fmt.Errorf("tools must be an array")
		}
		projected["tools"] = tools
	} else if len(tools) > 0 {
		projected["tools"] = tools
	}
	// 这里只校验共享结构。无法投影的不透明项仍保留在原正文，不能伪造为用户文本。
	d, err := parseUnifiedDialogue(protocol, projected, positions)
	if err != nil {
		return Dialogue{}, err
	}
	for _, key := range []string{"reasoning", "text", "response_format", "metadata", "thinking", "output_config"} {
		if v := native[key]; v != nil && dialogueMap(v) == nil {
			return Dialogue{}, fmt.Errorf("%s must be an object", key)
		}
	}
	if v := native["include"]; v != nil {
		list, ok := v.([]any)
		if !ok {
			return Dialogue{}, fmt.Errorf("include must be an array")
		}
		for _, v := range list {
			if _, ok := v.(string); !ok {
				return Dialogue{}, fmt.Errorf("include values must be strings")
			}
		}
	}
	for _, key := range []string{"parallel_tool_calls", "store"} {
		if v := native[key]; v != nil {
			if _, ok := v.(bool); !ok {
				return Dialogue{}, fmt.Errorf("%s must be boolean", key)
			}
		}
	}
	d.Source, d.Native, d.BridgeError, d.ToolBindings = protocol, native, bridgeError, bindings
	return d, nil
}

// stripCacheHints 为文本投影复制内容并去除 Anthropic 的缓存提示；参数为 system 或 content。
// ParseDialogue 调用，返回原文本或复制后的数组；只影响跨协议投影，同协议原文完整保留。
// 缓存提示不影响生成语义，不能把 thinking、图像等内容当作缓存提示删除。
func stripCacheHints(value any) any {
	list, ok := value.([]any)
	if !ok {
		return value
	}
	out := make([]any, 0, len(list))
	for _, value := range list {
		if m := dialogueMap(value); m != nil {
			cp, _ := cloneObject(m)
			delete(cp, "cache_control")
			out = append(out, cp)
		} else {
			out = append(out, value)
		}
	}
	return out
}

// bridgeOptions 将已知扩展参数映射到目标协议，参数为带原文的对话、目标协议及已编码的共享正文。
// EncodeDialogue 调用，返回映射后正文或明确的能力错误；只做参数转换，不发送请求。
// 参照 LiteLLM Responses/Chat 的 reasoning_effort 与 response_format 映射；Messages 只接收已验证的语义映射。
// 不支持的生成能力明确拒绝；缓存路由等非内容提示仅按下面记录的规则规范化。
func bridgeOptions(d Dialogue, target string, out map[string]any) (map[string]any, error) {
	core := map[string]bool{}
	for _, k := range []string{"model", "stream", "stream_options", "tools", "tool_choice", "max_tokens", "max_completion_tokens", "max_output_tokens", "temperature", "top_p", "messages", "input", "instructions", "system"} {
		core[k] = true
	}
	for _, key := range slices.Sorted(maps.Keys(d.Native)) {
		value := d.Native[key]
		if core[key] || value == nil {
			continue
		}
		switch key {
		case "background", "n":
			// false 后台开关和单候选已在解析时验证，跨协议不产生异步任务或多候选语义。
		case "store":
			if value != false {
				return nil, &RequestFieldError{Field: key, Message: "requires native protocol"}
			}
		case "reasoning":
			r := dialogueMap(value)
			for k, v := range r {
				if k == "context" {
					if target != "openai-chat" && v != nil {
						return nil, &RequestFieldError{Field: "reasoning.context", Message: "requires native Responses or Chat"}
					}
					// Chat 的公开推理已在 EncodeDialogue 按 active/all turns 范围投影，不能将该 Responses 字段直接发给上游。
					continue
				}
				if k == "summary" && v != nil {
					if !validReasoningSummary(v) {
						return nil, &RequestFieldError{Field: "reasoning.summary", Message: "invalid reasoning summary"}
					}
					// LiteLLM 同样拆分 effort 与摘要提示；Chat 保留公开推理，但没有原生摘要粒度参数。
					continue
				}
				if k != "effort" && v != nil {
					return nil, &RequestFieldError{Field: "reasoning." + k, Message: "requires native Responses"}
				}
			}
			if target == "anthropic-messages" {
				if err := bridgeMessagesReasoning(r["effort"], out); err != nil {
					return nil, atRequestField("reasoning.effort", err)
				}
			} else if target == "openai-chat" {
				out["reasoning_effort"] = r["effort"]
			} else {
				return nil, &RequestFieldError{Field: key, Message: "requires native Responses or Chat"}
			}
		case "reasoning_effort":
			if target == "anthropic-messages" {
				if err := bridgeMessagesReasoning(value, out); err != nil {
					return nil, atRequestField(key, err)
				}
				continue
			}
			if target != "openai-responses" {
				return nil, &RequestFieldError{Field: key, Message: "requires OpenAI protocol"}
			}
			out["reasoning"] = map[string]any{"effort": value}
		case "text":
			if target == "anthropic-messages" {
				// 纯文本是 Messages 的默认输出；结构化格式和 verbosity 没有已认证的等价映射。
				t := dialogueMap(value)
				if err := dialogueFields(t, "format"); err != nil {
					return nil, atRequestField("text", err)
				}
				if format, exists := t["format"]; exists {
					f := dialogueMap(format)
					if len(f) != 1 || f["type"] != "text" {
						return nil, &RequestFieldError{Field: "text.format", Message: "requires native Responses or Chat"}
					}
				}
				continue
			}
			if target != "openai-chat" {
				return nil, &RequestFieldError{Field: "text", Message: "options require native Responses or Chat"}
			}
			t := dialogueMap(value)
			if format, exists := t["format"]; exists && dialogueMap(format) == nil {
				return nil, &RequestFieldError{Field: "text.format", Message: "must be an object"}
			}
			if format := dialogueMap(t["format"]); format["type"] == "text" && len(format) != 1 {
				return nil, atRequestField("text.format", dialogueFields(format, "type"))
			}
			for k := range t {
				if k != "format" && k != "verbosity" {
					return nil, &RequestFieldError{Field: "text." + k, Message: "unsupported by this protocol bridge"}
				}
			}
			if v := t["verbosity"]; v != nil {
				out["verbosity"] = v
			}
			if f := dialogueMap(t["format"]); f != nil && f["type"] != "text" {
				if f["type"] == "json_schema" {
					schema, _ := cloneObject(f)
					delete(schema, "type")
					out["response_format"] = map[string]any{"type": "json_schema", "json_schema": schema}
				} else if f["type"] == "json_object" {
					out["response_format"] = f
				} else {
					return nil, &RequestFieldError{Field: "text.format.type", Message: "unsupported by this protocol bridge; use text, json_schema or json_object"}
				}
			}
		case "response_format":
			if target != "openai-responses" {
				return nil, &RequestFieldError{Field: key, Message: "requires OpenAI protocol"}
			}
			f := dialogueMap(value)
			if f["type"] == "json_schema" {
				schema, _ := cloneObject(dialogueMap(f["json_schema"]))
				if schema == nil {
					return nil, &RequestFieldError{Field: "response_format.json_schema", Message: "must be an object"}
				}
				schema["type"] = "json_schema"
				out["text"] = map[string]any{"format": schema}
			} else {
				out["text"] = map[string]any{"format": f}
			}
		case "include":
			for index, item := range dialogueList(value) {
				if item != "reasoning.encrypted_content" {
					return nil, &RequestFieldError{Field: fmt.Sprintf("include[%d]", index), Message: "include requires native Responses for this entry"}
				}
			}
			// include 是可选返回字段请求，不是已提交的密文；不伪造密文，真正的密文历史仍由 ParseDialogue 拒绝。
		case "client_metadata":
			if err := agentClientMetadata(value); err != nil {
				return nil, atRequestField(key, err)
			}
		case "metadata":
			if target != "openai-chat" && target != "openai-responses" {
				return nil, &RequestFieldError{Field: key, Message: "requires OpenAI protocol"}
			}
			if d.Source == "anthropic-messages" {
				if err := dialogueFields(dialogueMap(value), "user_id"); err != nil {
					return nil, atRequestField(key, err)
				}
			}
			if d.Source != "anthropic-messages" && (target == "openai-chat" || target == "openai-responses") {
				out[key] = value
			}
			// Anthropic metadata.user_id 是客户端归属提示，身份始终由虚拟密钥决定，不转换成网关用户。
		case "parallel_tool_calls":
			if target == "anthropic-messages" {
				parallel, ok := value.(bool)
				if !ok {
					return nil, &RequestFieldError{Field: key, Message: "must be boolean"}
				}
				if len(dialogueList(out["tools"])) > 0 {
					choice := dialogueMap(out["tool_choice"])
					if choice == nil {
						choice = map[string]any{"type": "auto"}
						out["tool_choice"] = choice
					}
					// none 已禁止全部工具，不附加该类型不支持的并行开关。
					if choice["type"] != "none" {
						choice["disable_parallel_tool_use"] = !parallel
					}
				}
				continue
			}
			if target != "openai-chat" && target != "openai-responses" {
				return nil, &RequestFieldError{Field: key, Message: "requires OpenAI protocol"}
			}
			out[key] = value
		case "prompt_cache_key":
			if target == "anthropic-messages" {
				if _, ok := value.(string); !ok {
					return nil, &RequestFieldError{Field: key, Message: "must be a string"}
				}
				// OpenAI 的缓存路由提示不属于对话内容或鉴权；Messages 没有同义字段。
				// 不擅自启用有额外缓存写入费用的 cache_control，也不承诺缓存命中或保留期。
				continue
			}
			if target != "openai-chat" && target != "openai-responses" {
				return nil, &RequestFieldError{Field: key, Message: "requires OpenAI protocol"}
			}
			out[key] = value
		case "prompt_cache_retention", "service_tier", "safety_identifier", "user":
			if target != "openai-chat" && target != "openai-responses" {
				return nil, &RequestFieldError{Field: key, Message: "requires OpenAI protocol"}
			}
			out[key] = value
		case "context_management":
			// 与额度预占共用严格校验；仅 keep=all 无清理动作可跨协议等价保留。
			if err := ValidateKeepAllContextManagement(value); err != nil {
				return nil, atRequestField(key, err)
			}
		case "thinking", "output_config":
			if d.Source != "anthropic-messages" || (target != "openai-responses" && target != "openai-chat") {
				return nil, &RequestFieldError{Field: key, Message: "requires native Messages"}
			}
			thinking := dialogueMap(d.Native["thinking"])
			for k, v := range thinking {
				if k != "type" && !(k == "display" && v == "omitted") {
					return nil, &RequestFieldError{Field: "thinking." + k, Message: "requires native Messages"}
				}
			}
			if err := dialogueFields(dialogueMap(d.Native["output_config"]), "effort"); d.Native["output_config"] != nil && err != nil {
				return nil, atRequestField("output_config", err)
			}
			if thinking["type"] == "disabled" && dialogueMap(d.Native["output_config"])["effort"] != nil {
				return nil, &RequestFieldError{Field: "output_config.effort", Message: "thinking disabled conflicts with effort"}
			}
			if thinking["type"] == "disabled" {
				if target == "openai-chat" {
					out["reasoning_effort"] = "none"
				} else {
					out["reasoning"] = map[string]any{"effort": "none"}
				}
			}
			if typ := thinking["type"]; typ != nil && typ != "adaptive" && typ != "disabled" {
				return nil, &RequestFieldError{Field: "thinking.type", Message: "thinking budget requires native Messages"}
			}
			effort := dialogueMap(d.Native["output_config"])["effort"]
			if effort == nil && thinking["type"] == "adaptive" {
				effort = "medium"
			}
			if effort != nil {
				if target == "openai-chat" {
					out["reasoning_effort"] = effort
				} else {
					out["reasoning"] = map[string]any{"effort": effort}
				}
			}
		default:
			return nil, &RequestFieldError{Field: key, Message: "requires native " + d.Source}
		}
	}
	return out, nil
}

// bridgeMessagesReasoning 供 bridgeOptions 将显式关闭推理的 OpenAI 请求编码至 Messages。
// 参数为 reasoning effort 与目标正文；只有显式 none 输出 disabled，缺省保持供应商默认，避免拒绝不支持关闭推理的型号。
// 返回能力错误时不修改正文；非零推理需要尚未实现的签名响应与回放链，必须在发送前拒绝。
func bridgeMessagesReasoning(effort any, out map[string]any) error {
	if effort == nil {
		return nil
	}
	if effort != "none" {
		return fmt.Errorf("reasoning effort requires native Messages: signed thinking response and replay are not supported by this bridge")
	}
	out["thinking"] = map[string]any{"type": "disabled"}
	return nil
}

// ParseDialogueResult 保留上游原生结果，同时提取文本/函数/用量供日志、计费和可表达的跨协议结果使用。
// 参数为登记协议与 JSON 正文，返回结果或协议错误；同步响应和 SSE 完成事件调用，无外部副作用。
// 推理、加密项及供应商扩展保留到同协议输出；跨协议不能表达时显式报错。
func ParseDialogueResult(protocol string, raw []byte) (DialogueResult, error) {
	if protocol != "openai-responses" && protocol != "openai-chat" && protocol != "anthropic-messages" {
		return parseUnifiedDialogueResult(protocol, raw)
	}
	var native map[string]any
	if err := json.Unmarshal(raw, &native); err != nil {
		return DialogueResult{}, err
	}
	projection, err := cloneObject(native)
	if err != nil {
		return DialogueResult{}, err
	}
	bridgeError := ""
	var messagesReasoning string
	if protocol == "anthropic-messages" {
		var err error
		messagesReasoning, bridgeError, err = projectMessagesResult(projection)
		if err != nil {
			return DialogueResult{}, err
		}
	} else if protocol == "openai-responses" {
		list, ok := projection["output"].([]any)
		if !ok {
			return DialogueResult{}, fmt.Errorf("invalid upstream output")
		}
		items := []any{}
		for _, value := range list {
			item := dialogueMap(value)
			if item == nil {
				return DialogueResult{}, fmt.Errorf("invalid upstream output item")
			}
			switch item["type"] {
			case "message", "function_call":
				if item["namespace"] != nil && item["namespace"] != "" {
					bridgeError = "namespaced function call"
				}
				if item["type"] == "message" {
					content := []any{}
					for _, part := range dialogueList(item["content"]) {
						block := dialogueMap(part)
						if block["type"] == "refusal" {
							if _, ok := block["refusal"].(string); !ok {
								return DialogueResult{}, fmt.Errorf("invalid refusal")
							}
							bridgeError = "refusal output"
						} else {
							content = append(content, part)
						}
					}
					if item["content"] != nil {
						if _, ok := item["content"].([]any); ok {
							item["content"] = content
						}
					}
				}
				items = append(items, item)
			case "reasoning":
				if dialogueString(item["id"]) == "" {
					return DialogueResult{}, fmt.Errorf("reasoning item ID required")
				}
				// Responses 的 store=false 现会默认携带密文。校验后交给 Messages 的不透明封装，不能因此丢弃正常答案。
				if _, err := MessagesReasoningBlock(item); err != nil {
					return DialogueResult{}, err
				}
			default:
				bridgeError = "output item " + dialogueString(item["type"])
			}
		}
		projection["output"] = items
	} else {
		for _, value := range dialogueList(projection["choices"]) {
			message := dialogueMap(dialogueMap(value)["message"])
			if message["refusal"] != nil {
				if _, ok := message["refusal"].(string); !ok {
					return DialogueResult{}, fmt.Errorf("invalid refusal")
				}
				bridgeError = "refusal output"
				delete(message, "refusal")
			}
		}
	}
	encoded, _ := json.Marshal(projection)
	r, err := parseUnifiedDialogueResult(protocol, encoded)
	if err != nil {
		return r, err
	}
	if protocol == "openai-chat" {
		choices := dialogueList(native["choices"])
		if len(choices) == 1 {
			value := dialogueMap(dialogueMap(choices[0])["message"])["reasoning_content"]
			if value != nil {
				if _, ok := value.(string); !ok {
					return DialogueResult{}, fmt.Errorf("invalid upstream reasoning_content")
				}
			}
			r.Reasoning = dialogueString(value)
		}
	} else if protocol == "anthropic-messages" {
		r.Reasoning = messagesReasoning
		if native["stop_reason"] == "refusal" {
			r.Refused = true
			r.Refusal, err = MessagesRefusalExplanation(native["stop_details"])
			if err != nil {
				return DialogueResult{}, err
			}
			// 拒绝前已经生成的内容不构成完整答案，也不能继续作为可执行工具交给另一协议。
			// 原生调用仍保留全部原文，由支持该 stop_reason 的客户端处理部分输出。
			if len(dialogueList(native["content"])) > 0 {
				bridgeError = "partial output before Messages refusal requires native Messages"
			}
			r.Stop = "stop"
		}
	} else {
		for _, part := range dialogueList(native["output"]) {
			item := dialogueMap(part)
			if item["type"] == "reasoning" {
				for _, summary := range dialogueList(item["summary"]) {
					r.Reasoning += dialogueString(dialogueMap(summary)["text"])
				}
			}
		}
	}
	r.Source, r.Native, r.BridgeError = protocol, native, bridgeError
	return r, nil
}
