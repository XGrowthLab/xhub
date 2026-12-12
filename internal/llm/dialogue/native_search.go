package dialogue

import (
	"fmt"
	"strings"
)

// NativeWebSearchRequested 检查原生对话正文是否声明托管搜索；protocol 为出站协议，body 是已解析的请求副本。
// 路由能力检查与计费共同调用；只识别协议明确的搜索工具、工具选择及 Responses 的 additional_tools，
// 不把历史搜索结果或普通同名函数当作新请求，也不修改正文或访问外部服务。
func NativeWebSearchRequested(protocol string, body map[string]any) bool {
	field, _, _ := nativeSearchLocation(protocol, body)
	return field != ""
}

// NativeWebSearchField 供透传路由失败诊断定位首个托管搜索声明。
// protocol 是入口协议，body 是路由检查过的请求。只组合固定字段名和数组下标，未命中返回空串；
// 不回显工具类型、名称或内容。仅在拒绝时格式化路径，成功请求的路由和计费无需分配路径字符串。
func NativeWebSearchField(protocol string, body map[string]any) string {
	field, input, tool := nativeSearchLocation(protocol, body)
	if input >= 0 {
		return fmt.Sprintf("input[%d].tools[%d].type", input, tool)
	}
	if tool >= 0 {
		return fmt.Sprintf("tools[%d].type", tool)
	}
	return field
}

// nativeSearchLocation 统一路由、计费与拒绝日志的搜索识别规则；protocol 和 body 同 NativeWebSearchRequested。
// 返回首个声明的固定字段名及所属 input、tools 下标，空字段代表无声明，-1 表示不在对应数组内。
// 仅遍历协议允许声明工具的位置，不修改原始请求，也不解析历史工具输出。
func nativeSearchLocation(protocol string, body map[string]any) (field string, input, tool int) {
	if protocol != "openai-responses" && protocol != "openai-chat" && protocol != "anthropic-messages" {
		return "", -1, -1
	}
	if protocol == "openai-chat" && body["web_search_options"] != nil {
		return "web_search_options", -1, -1
	}
	isSearch := func(kind string) bool {
		// 原生协议可能增加带日期的搜索类型；显式禁用时不能让未知版本绕过策略或漏记搜索费用。
		return kind == "web_search" || strings.HasPrefix(kind, "web_search_")
	}
	// 首个匹配项的原始下标要计入同列的其他工具及无效对象，避免把调用方指向错误的声明。
	searchTool := func(container map[string]any) int {
		tools, _ := container["tools"].([]any)
		for i, item := range tools {
			tool, _ := item.(map[string]any)
			kind, _ := tool["type"].(string)
			if isSearch(kind) {
				return i
			}
		}
		return -1
	}
	if i := searchTool(body); i >= 0 {
		return "tools", -1, i
	}
	if choice, ok := body["tool_choice"].(map[string]any); ok {
		kind, _ := choice["type"].(string)
		if isSearch(kind) {
			return "tool_choice.type", -1, -1
		}
	}
	if protocol == "openai-responses" {
		items, _ := body["input"].([]any)
		for i, item := range items {
			part, _ := item.(map[string]any)
			if part["type"] == "additional_tools" {
				if j := searchTool(part); j >= 0 {
					return "tools", i, j
				}
			}
		}
	}
	return "", -1, -1
}
