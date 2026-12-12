package execution

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

// streamLogTestHost 仅按测试设定模拟执行器宿主已冻结的布尔决策，不查询网关或外部配置。
type streamLogTestHost bool

// BypassStreamCaptureEnabled 按固定测试开关返回是否采集，调用标识由网关层独立覆盖。
func (h streamLogTestHost) BypassStreamCaptureEnabled(context.Context, string) bool { return bool(h) }

// rejectingStreamWriter 模拟真实底层写失败，不具备刷新能力。
type rejectingStreamWriter struct{ http.ResponseWriter }

// Write 只接收 p 的首字节并返回断流错误，供测试验证原生错误传播。
func (rejectingStreamWriter) Write(p []byte) (int, error) { return min(1, len(p)), io.ErrClosedPipe }

// TestBypassStreamLog 在 t 内用内存响应器核对策略关闭、原始换行、刷出和 2 MiB 上界。
// 包括写入失败和复用来源缓冲，确保不污染副本或改变客户端实际字节，无外部资源。
func TestBypassStreamLog(t *testing.T) {
	client := httptest.NewRecorder()
	for _, host := range []any{nil, streamLogTestHost(false)} {
		if writer, log := bypassLogWriter(t.Context(), host, "id", client); writer != client || log != nil {
			t.Fatal("未开启记录时不应包装客户端")
		}
	}
	writer, log := bypassLogWriter(t.Context(), streamLogTestHost(true), "id", client)
	line := []byte("data: ok\r\n\r\n")
	if _, err := writer.Write(line); err != nil {
		t.Fatal(err)
	}
	line[0] = '!'
	writer.(http.Flusher).Flush()
	if !client.Flushed || string(log.body) != "data: ok\r\n\r\n" {
		t.Fatal("客户端未及时刷新或副本被后续缓冲覆盖")
	}
	for _, p := range [][]byte{bytes.Repeat([]byte{'x'}, 2<<20), []byte("done")} {
		if n, err := writer.Write(p); err != nil || n != len(p) {
			t.Fatalf("日志上限不应截断客户端：%d %v", n, err)
		}
	}
	if len(log.body) != 2<<20 || client.Body.Len() != (2<<20)+len(line)+4 || !bytes.HasSuffix(client.Body.Bytes(), []byte("done")) {
		t.Fatal("客户端或记录长度错误")
	}
	failed, copy := bypassLogWriter(t.Context(), streamLogTestHost(true), "id", rejectingStreamWriter{client})
	failed.(http.Flusher).Flush()
	if n, err := failed.Write(line); n != 1 || err != io.ErrClosedPipe || len(copy.body) != 0 {
		t.Fatalf("写入错误未传播或残片进入日志：%d %v", n, err)
	}
}
