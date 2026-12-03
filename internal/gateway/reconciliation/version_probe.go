package reconciliation

import (
	"context"
	"net/http"
	"regexp"
	"time"
)

var reportedVersionPattern = regexp.MustCompile(`^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?(\+[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$`)

// parseReportedVersion 从固定平台公开响应中提取有界版本字符串，供连接诊断使用。
// 参数为平台与原始 JSON；返回空值表示未公开可识别版本，错误包络、开发代号和任意文本均不回显。
// 版本只是上游自报信息，调用方不得据此自动选择用量契约、证明正式发布或覆盖历史证据。
func parseReportedVersion(platform string, raw []byte) string {
	v, err := object(raw)
	if err != nil {
		return ""
	}
	switch platform {
	case "newapi":
		if success, ok := v["success"].(bool); !ok || !success {
			return ""
		}
	case "sub2api":
		if textValue(v["code"]) != "0" {
			return ""
		}
	default:
		return ""
	}
	data, _ := v["data"].(map[string]any)
	version, ok := data["version"].(string)
	if !ok || len(version) > 80 || !reportedVersionPattern.MatchString(version) {
		return ""
	}
	return version
}

// reportedVersion 在账单接口验证成功后读取公开版本，返回自报版本及固定相对路径。
// 参数为请求上下文和已保存来源；不发送账单凭据、不跟随重定向，最多耗时两秒且响应不超过 1 MiB。
// 公开信息可能被隐藏或独立限流，因此失败只产生未知版本，不推翻已验证的账单读取能力，也不写入来源配置。
func (s *Service) reportedVersion(ctx context.Context, src Source) (string, string) {
	path := "/api/status"
	if src.Platform == "sub2api" {
		path = "/api/v1/settings/public"
	} else if src.Platform != "newapi" {
		return "", ""
	}
	probeCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	raw, status, err := s.requestHTTP(probeCtx, src, http.MethodGet, path, nil, "", 1<<20)
	if err != nil || status != http.StatusOK {
		return "", ""
	}
	version := parseReportedVersion(src.Platform, raw)
	if version == "" {
		return "", ""
	}
	return version, path
}
