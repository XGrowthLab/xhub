package regression

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

// TestDefaultBillingSpoolLongStreams 用真实网关、隔离数据库与文件队列重现长调用耗尽旧默认容量的场景。
// 参数 t 为测试上下文，无返回值。上游等全部请求到齐后才发送终态，验证预留、每笔结算和归还。
// 失败也会释放所有在途请求，关闭本地上游，harness 与 TempDir 回收账单、身份、模型与目录。
func TestDefaultBillingSpoolLongStreams(t *testing.T) {
	const count = 65
	t.Setenv("XHUB_USAGE_SPOOL_DIR", t.TempDir())
	for _, k := range []string{"XHUB_USAGE_SPOOL_MAX_BYTES", "XHUB_USAGE_SPOOL_RECORD_BYTES", "XHUB_USAGE_SPOOL_MAX_ENTRIES"} {
		t.Setenv(k, "")
	}
	arrived := make(chan struct{}, count)
	barrier := make(chan struct{})
	up := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		arrived <- struct{}{}
		<-barrier
		writeChatAgentResponse(w, "chatcmpl-"+r.Header.Get("X-Request-Id"), "OK", "", "", true)
	}))
	defer up.Close()
	dep := chatDeployment("spool-long-streams")
	dep.LiteLLMParams["api_base"] = up.URL + "/v1"
	h := newHarness(t, dep)
	admin := h.adminSession()
	owner := h.openScope(t, admin, "long-streams")
	var wg sync.WaitGroup
	release := sync.OnceFunc(func() { close(barrier) })
	defer wg.Wait()
	defer release()
	done := make(chan reply, count)
	for i := range count {
		body := chatRequest(dep.ModelName, fmt.Sprintf("Check stream %d.", i))
		body["stream"] = true
		wg.Add(1)
		go func() {
			defer wg.Done()
			done <- h.do("POST", "/v1/chat/completions", owner.key, body)
		}()
	}
	timer := time.NewTimer(30 * time.Second)
	defer timer.Stop()
	for i := range count {
		select {
		case <-arrived:
		case r := <-done:
			t.Fatalf("只有 %d 笔出站，提前收到响应: %s", i, r.describe())
		case <-timer.C:
			t.Fatalf("等待 %d 笔出站超时，仅收到 %d 笔", count, i)
		}
	}
	spool := h.ok("GET", "/admin/runtime-settings", admin, nil).json()["spool"].(map[string]any)
	if spool["empty_capacity"] != float64(256) || spool["status"].(map[string]any)["Reserved"] != float64(count) {
		t.Fatalf("默认上限或在途预留数错误: %v", spool)
	}
	release()
	timer.Reset(30 * time.Second)
	for i := range count {
		select {
		case r := <-done:
			if r.status != 200 {
				t.Fatalf("长流未完成: %s", r.describe())
			}
		case <-timer.C:
			t.Fatalf("等待 %d 笔长流结束超时，仅完成 %d 笔", count, i)
		}
	}
	bills := h.spendLogs(t, admin)
	ids := make(map[string]bool)
	for _, bill := range bills {
		id := stringField(bill, "request_id")
		amount, _ := bill["spend"].(float64)
		if id == "" || ids[id] || bill["status"] != "success" || !nearlyEqual(amount, 8*testInputRate+2*testOutputRate) {
			t.Fatalf("长流结算缺失、重复或费用错误: %v", bill)
		}
		ids[id] = true
	}
	if len(ids) != count {
		t.Fatalf("期望 %d 条独立账单，得到 %d", count, len(ids))
	}
	status := h.ok("GET", "/admin/runtime-settings", admin, nil).json()["spool"].(map[string]any)["status"].(map[string]any)
	if status["Reserved"] != float64(0) || status["Pending"] != float64(0) {
		t.Fatalf("在途预留或账单未清空: %v", status)
	}
}
