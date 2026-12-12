package execution

import (
	"context"
	"net/http"

	"github.com/sunqirui1987/xhub/internal/auth"
	"github.com/sunqirui1987/xhub/internal/dataplane/contract"
)

// beginLogCapture 将 ctx、已认证的请求标识和主体交给支持正文记录的网关；不支持的宿主不产生副作用。
// 标准和原生入口在读取正文前调用，记录行为不参与鉴权、路由或预算。
func beginLogCapture(ctx context.Context, host any, callID string, p *auth.Principal) {
	if capture, ok := host.(contract.CaptureBeginner); ok {
		capture.BeginLogCapture(ctx, callID, p)
	}
}

// bypassStreamLog 在原生对话成功写入客户端的同时保留有限的日志副本。
// ForwardOfficial 仅为 2xx SSE 调用此写入器。同步响应、协议解析、计费和重试仍使用各自原有数据。
type bypassStreamLog struct {
	http.ResponseWriter
	body []byte
}

// bypassLogWriter 在 host 对当前 callID 的已冻结策略允许时包装客户端 w，ctx 为入口上下文。
// 仅原生对话调用；关闭时返回原写入器和 nil，不分配正文。包装器随本次请求释放。
func bypassLogWriter(ctx context.Context, host any, callID string, w http.ResponseWriter) (http.ResponseWriter, *bypassStreamLog) {
	policy, ok := host.(interface {
		BypassStreamCaptureEnabled(context.Context, string) bool
	})
	if !ok || !policy.BypassStreamCaptureEnabled(ctx, callID) {
		return w, nil
	}
	c := &bypassStreamLog{ResponseWriter: w}
	return c, c
}

// Write 先透传 p，原样返回底层的写入长度和错误。只有完整写入的行进入副本。
// 与普通流保持同一 2 MiB 哨兵，达到边界后 captureExchange 会标为不完整，不会保存截断正文。
func (c *bypassStreamLog) Write(p []byte) (int, error) {
	n, err := c.ResponseWriter.Write(p)
	if remaining := (2 << 20) - len(c.body); err == nil && n == len(p) && remaining > 0 {
		c.body = append(c.body, p[:min(remaining, n)]...)
	}
	return n, err
}

// Flush 把原生传输逐行刷新的调用转给原客户端，不支持刷新时沿用原有的空操作。
func (c *bypassStreamLog) Flush() {
	if f, ok := c.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}
