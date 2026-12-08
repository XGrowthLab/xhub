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

// browserBudgetCycleTime 返回隔离浏览器允许推进的固定月度边界；未知状态不产生有效时间。
// 只供本测试文件控制器使用，不读取HTTP任意日期，不会编入生产程序。
func browserBudgetCycleTime(state string) (time.Time, bool) {
	values := map[string]string{
		"initial": "2027-01-20T12:00:00Z", "first": "2027-02-15T00:00:00Z",
		"first_late": "2027-03-01T00:00:00Z", "second": "2027-03-15T00:00:00Z",
		"third": "2027-04-15T00:00:00Z",
	}
	value, ok := values[state]
	if !ok {
		return time.Time{}, false
	}
	now, _ := time.Parse(time.RFC3339, value)
	return now, true
}

// browserBudgetCycleControl 只在私有E2E测试实例推进周期时钟或调用真实补执行器；生产无此路由。
// POST /budget-cycles/clock 接受固定state，POST /budget-cycles/scan补执行；非法输入不改时钟，不改认证时间。
func browserBudgetCycleControl(w http.ResponseWriter, r *http.Request, s *Server, epoch *atomic.Int64, enabled bool) bool {
	if r.URL.Path != "/budget-cycles/clock" && r.URL.Path != "/budget-cycles/scan" {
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
	if r.URL.Path == "/budget-cycles/scan" {
		if err := s.IAM.ReconcileManagedBudgetCycles(r.Context(), s.BudgetCycleNow()); err != nil {
			http.Error(w, "cycle scan failed", http.StatusServiceUnavailable)
			return true
		}
		s.FlushSpend()
		_ = json.NewEncoder(w).Encode(map[string]bool{"scanned": true})
		return true
	}
	var body struct {
		State string `json:"state"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024))
	decoder.DisallowUnknownFields()
	var extra any
	if decoder.Decode(&body) != nil || decoder.Decode(&extra) != io.EOF {
		http.Error(w, "invalid cycle state", 400)
		return true
	}
	now, valid := browserBudgetCycleTime(body.State)
	if !valid {
		http.Error(w, "invalid cycle state", 400)
		return true
	}
	epoch.Store(now.UnixNano())
	_ = json.NewEncoder(w).Encode(map[string]string{"state": body.State, "now": now.Format(time.RFC3339)})
	return true
}

// TestBrowserBudgetCycleControl 验证仅固定场景可推进领域时钟，禁用、非法、额外字段和错误方法保持原值。
// 纯HTTP recorder与内存时钟，不接触数据库、用户记录或生产服务，无需清理。
func TestBrowserBudgetCycleControl(t *testing.T) {
	for _, tc := range []struct {
		name, method, body string
		enabled            bool
		status             int
	}{
		{"first", "POST", `{"state":"first"}`, true, 200}, {"disabled", "POST", `{"state":"first"}`, false, 404},
		{"method", "GET", `{}`, true, 405}, {"invalid", "POST", `{"state":"2099"}`, true, 400},
		{"unknown", "POST", `{"state":"first","now":"2099"}`, true, 400}, {"trailing", "POST", `{"state":"first"}{}`, true, 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var clock atomic.Int64
			clock.Store(99)
			w := httptest.NewRecorder()
			if !browserBudgetCycleControl(w, httptest.NewRequest(tc.method, "/budget-cycles/clock", strings.NewReader(tc.body)), nil, &clock, tc.enabled) || w.Code != tc.status {
				t.Fatalf("周期控制响应错误: status=%d want=%d", w.Code, tc.status)
			}
			if tc.status != 200 && clock.Load() != 99 {
				t.Fatal("非法控制修改了周期时刻")
			}
			if tc.status == 200 {
				want, _ := browserBudgetCycleTime("first")
				if clock.Load() != want.UnixNano() {
					t.Fatal("合法状态未设置目标边界")
				}
			}
		})
	}
	var clock atomic.Int64
	if browserBudgetCycleControl(httptest.NewRecorder(), httptest.NewRequest("POST", "/other", nil), nil, &clock, true) {
		t.Fatal("周期控制拦截了其他路径")
	}
}
