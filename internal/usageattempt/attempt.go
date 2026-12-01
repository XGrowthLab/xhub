// Package usageattempt 定义不含正文或凭据的上游尝试事实，供执行器、可靠队列和对账共享。
package usageattempt

import (
	"encoding/json"
	"math"
	"strings"
	"time"
)

// Record 是一次实际出站的不可变终态快照；未 Finalized 的持久标记表示仍在执行或结果未知。
// DispatchStarted 只证明网关进入发送边界，不能证明供应商受理；费用未知必须保持空文本。
type Record struct {
	ID              string          `json:"id"`
	RequestID       string          `json:"request_id"`
	Ordinal         int             `json:"ordinal"`
	Supplier        string          `json:"supplier"`
	APIBase         string          `json:"api_base"`
	Model           string          `json:"model"`
	Protocol        string          `json:"protocol"`
	Endpoint        string          `json:"endpoint"`
	StartedAt       time.Time       `json:"started_at"`
	SnapshotAt      time.Time       `json:"snapshot_at"`
	State           string          `json:"state"`
	Finalized       bool            `json:"finalized"`
	StatusCode      int             `json:"status_code"`
	FailureKind     string          `json:"failure_kind,omitempty"`
	NewAPIRequestID string          `json:"newapi_request_id,omitempty"`
	ClientRequestID string          `json:"client_request_id,omitempty"`
	UsageReported   bool            `json:"usage_reported"`
	Usage           map[string]any  `json:"usage,omitempty"`
	BillingUsage    map[string]any  `json:"billing_usage,omitempty"`
	PriceSource     json.RawMessage `json:"price_source,omitempty"`
	PriceSnapshot   json.RawMessage `json:"price_snapshot,omitempty"`
}

// SafeUsage 只复制已知计量字段和数值分桶，拒绝文本、负数、非有限值及未知嵌套对象。
// 参数是供应商原始 usage；返回独立可序列化副本，供持久化，不修改输入或猜测缺失字段。
func SafeUsage(raw map[string]any) map[string]any {
	out := map[string]any{}
	for key, value := range raw {
		if key == "cache_creation" || key == "prompt_tokens_details" || key == "input_tokens_details" || key == "completion_tokens_details" || key == "output_tokens_details" || key == "cache_write_tokens_details" {
			if nested, ok := value.(map[string]any); ok {
				if clean := SafeUsage(nested); len(clean) > 0 {
					out[key] = clean
				}
			}
			continue
		}
		if !(strings.Contains(key, "token") || key == "web_search_requests" || key == "web_search_tool_count") || len(key) > 80 {
			continue
		}
		switch n := value.(type) {
		case json.Number:
			if f, e := n.Float64(); e == nil && f >= 0 && !math.IsNaN(f) && !math.IsInf(f, 0) {
				out[key] = n
			}
		case float64:
			if n >= 0 && !math.IsNaN(n) && !math.IsInf(n, 0) {
				out[key] = n
			}
		case int:
			if n >= 0 {
				out[key] = n
			}
		case int64:
			if n >= 0 {
				out[key] = n
			}
		}
	}
	return out
}
