package identity

import (
	"embed"
	"encoding/json"
	"net/http"
	"strings"
)

// monthlyLocaleFiles 保存服务端错误和 XLSX 文案；与前端相同支持 zh-CN/en，自定义题目和答卷不翻译。
//
//go:embed monthly_messages.*.json
var monthlyLocaleFiles embed.FS

var monthlyMessages = loadMonthlyMessages()

// loadMonthlyMessages 在启动时加载受版本管理的双语字典；静态资源损坏时拒绝启动，不静默输出半份报表。
// 无参数，返回只读语言映射，供 monthlyText 调用；不读取用户文件或外部数据。
func loadMonthlyMessages() map[string]map[string]string {
	result := make(map[string]map[string]string, 2)
	for _, locale := range []string{"en", "zh-CN"} {
		data, err := monthlyLocaleFiles.ReadFile("monthly_messages." + locale + ".json")
		if err != nil {
			panic(err)
		}
		var messages map[string]string
		if err := json.Unmarshal(data, &messages); err != nil {
			panic(err)
		}
		result[locale] = messages
	}
	return result
}

// monthlyLocale 从导出参数或 Accept-Language 选择受支持语言；未知语言使用 en，不把任意值用作路径。
// 月度 HTTP 接口调用，无副作用。
func monthlyLocale(r *http.Request) string {
	locale := r.URL.Query().Get("locale")
	if locale == "" {
		locale = r.Header.Get("Accept-Language")
	}
	if strings.HasPrefix(strings.ToLower(locale), "zh") {
		return "zh-CN"
	}
	return "en"
}

// monthlyText 返回指定语言的语义键文案；未知语言回退英文，未知键使用一般错误说明。
// 仅翻译界面/文件标签和错误，调用方不得将用户输入作为键。
func monthlyText(locale, key string) string {
	messages, ok := monthlyMessages[locale]
	if !ok {
		messages = monthlyMessages["en"]
	}
	if value, ok := messages[key]; ok {
		return value
	}
	return messages["monthly_internal"]
}
