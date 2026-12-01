package gateway

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// browserOfficialPriceClockControl 仅供隔离浏览器测试切换内置参考的有效/过期时点，绝不编入生产二进制。
// 参数为测试控制服务请求、核验时钟及专属夹具开关；只接受两个固定状态，错误不改时钟，不影响账单和认证时间。
func browserOfficialPriceClockControl(w http.ResponseWriter, r *http.Request, clock *atomic.Int64, enabled bool) bool {
	if r.URL.Path != "/pricing-reference/clock" {
		return false
	}
	if !enabled {
		http.NotFound(w, r)
		return true
	}
	if r.Method != http.MethodPost {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return true
	}
	var body struct {
		State string `json:"state"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024))
	decoder.DisallowUnknownFields()
	var extra any
	if decoder.Decode(&body) != nil || decoder.Decode(&extra) != io.EOF || (body.State != "fresh" && body.State != "expired") {
		http.Error(w, "invalid fixture state", 400)
		return true
	}
	day, hour := 1, 12
	if body.State == "expired" {
		day, hour = 8, 0
	}
	clock.Store(time.Date(2026, 12, day, hour, 0, 0, 0, time.UTC).Unix())
	_ = json.NewEncoder(w).Encode(map[string]string{"state": body.State})
	return true
}

// TestBrowserOfficialPriceClockControl 验证测试专用控制只改核验时钟且非法/禁用状态保留原值；纯内存，无外部配置和清理。
func TestBrowserOfficialPriceClockControl(t *testing.T) {
	for _, tc := range []struct {
		name, method, body string
		enabled            bool
		status             int
		day                int
	}{{"fresh", "POST", `{"state":"fresh"}`, true, 200, 1}, {"expired", "POST", `{"state":"expired"}`, true, 200, 8}, {"disabled", "POST", `{"state":"expired"}`, false, 404, 0}, {"method", "GET", `{}`, true, 405, 0}, {"invalid", "POST", `{"state":"2099"}`, true, 400, 0}, {"extra", "POST", `{"state":"expired","date":"2099"}`, true, 400, 0}, {"trailing", "POST", `{"state":"expired"}{}`, true, 400, 0}} {
		t.Run(tc.name, func(t *testing.T) {
			var clock atomic.Int64
			clock.Store(99)
			w := httptest.NewRecorder()
			if !browserOfficialPriceClockControl(w, httptest.NewRequest(tc.method, "/pricing-reference/clock", strings.NewReader(tc.body)), &clock, tc.enabled) || w.Code != tc.status {
				t.Fatalf("控制状态=%d want=%d", w.Code, tc.status)
			}
			if tc.day == 0 && clock.Load() != 99 {
				t.Fatal("失败控制改变了时钟")
			}
			if tc.day > 0 && time.Unix(clock.Load(), 0).UTC().Day() != tc.day {
				t.Fatal("合法时点未生效")
			}
		})
	}
	var clock atomic.Int64
	if browserOfficialPriceClockControl(httptest.NewRecorder(), httptest.NewRequest("GET", "/other", nil), &clock, true) {
		t.Fatal("拦截了其他测试路径")
	}
}
