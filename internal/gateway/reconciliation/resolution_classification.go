package reconciliation

import (
	"strconv"
	"strings"
)

// resolutionClassification 验证管理员动作的结构化原因，并返回新事件自己的分类而不继承旧状态。
// finding 是冻结账单事实，input 是本次动作；证据不足、分类越权或未知原因均返回稳定 400。
func resolutionClassification(finding Finding, input ResolutionInput) (string, string, error) {
	invalid := failure("invalid", 400)
	if input.Action != "confirm_failure" && input.Cause != "" {
		return "", "", invalid
	}
	switch input.Action {
	case "accept_difference":
		if !contains([]string{"", "price_configuration", "price_rule", "usage", "rounding", "other"}, input.Category) {
			return "", "", invalid
		}
		return input.Category, "", nil
	case "confirm_failure":
		if (input.Category != "" && input.Category != "request_failed") || !confirmableFailure(finding) {
			return "", "", invalid
		}
		cause := input.Cause
		if cause == "" {
			cause = "unknown"
		}
		if !contains([]string{"insufficient_balance", "service_unavailable", "rate_limited", "authentication", "invalid_request", "content_policy", "network_error", "unknown"}, cause) {
			return "", "", invalid
		}
		return "request_failed", cause, nil
	case "confirm_direct_call":
		if (input.Category != "" && input.Category != "direct_upstream") || finding.Status != "unmatched_supplier" || finding.XHubAmount != "" || finding.XHubRecord != nil {
			return "", "", invalid
		}
		if amount, err := decimal(finding.SupplierAmount); err != nil || amount.Sign() < 0 {
			return "", "", invalid
		}
		return "direct_upstream", "", nil
	case "waiting_supplier", "reopen":
		// 重新打开和等待供应商不能携带旧分类，否则前端可能继续把待核查记录隐藏。
		if input.Category != "" {
			return "", "", invalid
		}
		return "", "", nil
	default:
		return "", "", invalid
	}
}

// confirmableFailure 判断冻结证据是否允许管理员确认零费用失败；不从 HTTP 错误码猜测失败根因。
// 必须有已完成且收到 4xx/5xx 的尝试，双方无已知费用或正用量；部分响应、歧义、缺金额不能归档。
func confirmableFailure(finding Finding) bool {
	local := finding.XHubRecord
	if local == nil || local.AttemptID == "" || !local.AttemptFinalized || local.AttemptState != "response_observed" || local.StatusCode < 400 || local.StatusCode >= 600 || local.UsageReported {
		return false
	}
	if finding.Status != "unmatched_xhub" && finding.Status != "amounts_equal" && finding.Status != "difference" {
		return false
	}
	if finding.Model != "" && local.Model != "" && finding.Model != local.Model {
		return false
	}
	for _, reason := range []string{"model_difference", "duplicate_request_id", "out_of_scope", "missing_amount", "attempt_history_incomplete", "attempt_result_unconfirmed", "unsupported_currency", "unsupported_precision"} {
		if contains(finding.Reasons, reason) {
			return false
		}
	}
	for _, amount := range []string{finding.XHubAmount, local.Amount} {
		value, err := decimal(amount)
		if err != nil || value.Sign() != 0 {
			return false
		}
	}
	if finding.SupplierAmount == "" {
		// 没有供应商记录与已有记录缺失金额含义不同，后者仍可能存在未知扣费。
		if len(finding.SupplierRecord) != 0 {
			return false
		}
	} else if value, err := decimal(finding.SupplierAmount); err != nil || value.Sign() != 0 {
		return false
	}
	if finding.Difference != "" {
		if value, err := decimal(finding.Difference); err != nil || value.Sign() != 0 {
			return false
		}
	}
	return zeroUsage(local.Usage) && zeroUsage(local.RawUsage) && zeroSupplierUsage(finding.SupplierRecord)
}

// zeroSupplierUsage 核验 evidence 明确保留的供应商计量字段，不能因金额为零而忽略免费或部分输出。
// 输入是已脱敏冻结记录；只读取 token、缓存和媒体数量，不把账号、时间、倍率、单价或费用当用量。
// other 若存在但已损坏，则无法排除缺失用量，保守返回 false；缺少整个可选对象不补造正用量。
func zeroSupplierUsage(row map[string]any) bool {
	if !zeroUsageFields(row,
		"input_tokens output_tokens prompt_tokens completion_tokens cache_read_tokens cache_creation_tokens cache_creation_5m_tokens cache_creation_1h_tokens cache_creation_30m_tokens cache_creation_12h_tokens image_count image_input_tokens image_output_tokens image_tokens audio_tokens audio_input_tokens audio_output_tokens",
		"prompt_tokens_details completion_tokens_details cache_write_tokens_details cache_creation") {
		return false
	}
	if raw, exists := row["other"]; exists {
		other, valid := raw.(map[string]any)
		if !valid {
			return false
		}
		return zeroUsageFields(other,
			"cache_tokens cache_creation_tokens cache_creation_tokens_5m cache_creation_tokens_1h cache_creation_tokens_30m cache_creation_tokens_12h image_count image_input_tokens image_output_tokens image_tokens audio_tokens audio_input_tokens audio_output_tokens",
			"billing_tokens prompt_tokens_details completion_tokens_details cache_write_tokens_details")
	}
	return true
}

// zeroUsageFields 只检查白名单中的标量计量和分桶对象；允许字段省略，但已提供字段必须为全零且类型合法。
// scalarKeys 与 bucketKeys 来自固定 evidence 契约，供两类供应商字段共用，无外部读取或数据修改。
func zeroUsageFields(row map[string]any, scalarKeys, bucketKeys string) bool {
	for _, key := range strings.Fields(scalarKeys) {
		if value, exists := row[key]; exists {
			if _, nested := value.(map[string]any); nested || !zeroUsage(map[string]any{key: value}) {
				return false
			}
		}
	}
	for _, key := range strings.Fields(bucketKeys) {
		if value, exists := row[key]; exists {
			bucket, valid := value.(map[string]any)
			if !valid || !zeroUsage(bucket) {
				return false
			}
		}
	}
	return true
}

// zeroUsage 递归核验已知用量分桶全部为精确零，空对象表示未报告；不通过浮点容差抹掉微量消耗。
// 输入来自冻结尝试的安全 usage 快照；非法、负数和未知类型保守留待核查，不产生数据库副作用。
func zeroUsage(usage map[string]any) bool {
	for _, value := range usage {
		if nested, ok := value.(map[string]any); ok {
			if !zeroUsage(nested) {
				return false
			}
			continue
		}
		text := textValue(value)
		if integer, ok := value.(int64); ok {
			text = strconv.FormatInt(integer, 10)
		}
		amount, err := decimal(text)
		if err != nil || amount.Sign() != 0 {
			return false
		}
	}
	return true
}
