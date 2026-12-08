package identity

import (
	"bytes"
	"encoding/json"
	"strconv"
	"strings"

	"github.com/sunqirui1987/xhub/internal/iam"
)

// monthlyRequiredFields 校验完整 JSON 输入中明确要求的字段，供严格写接口在类型解码后使用。
// paths 支持点分隔及数组 *；缺失或 null 返回具体路径，显式 false、零和空数组保留给领域校验，不写数据。
func monthlyRequiredFields(raw json.RawMessage, paths []string) error {
	for _, path := range paths {
		if err := monthlyRequiredPath(raw, strings.Split(path, "."), ""); err != nil {
			return err
		}
	}
	return nil
}

// monthlyRequiredPath 递归检查单个要求路径；prefix 记录数组下标，使客户端可定位漏填的审批步骤。
// 仅处理已通过标准 JSON 类型解析的输入；不修改原始字节，不将实际输入值放入错误响应。
func monthlyRequiredPath(raw json.RawMessage, parts []string, prefix string) error {
	invalid := func(field string) error { return &iam.MonthlyError{Code: "monthly_invalid", Field: field} }
	if len(raw) == 0 || bytes.Equal(bytes.TrimSpace(raw), []byte("null")) {
		return invalid(prefix)
	}
	if len(parts) == 0 {
		return nil
	}
	if parts[0] == "*" {
		var rows []json.RawMessage
		if json.Unmarshal(raw, &rows) != nil {
			return invalid(prefix)
		}
		for i, row := range rows {
			if err := monthlyRequiredPath(row, parts[1:], prefix+"["+strconv.Itoa(i)+"]"); err != nil {
				return err
			}
		}
		return nil
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil {
		return invalid(prefix)
	}
	if prefix != "" {
		prefix += "."
	}
	return monthlyRequiredPath(fields[parts[0]], parts[1:], prefix+parts[0])
}
