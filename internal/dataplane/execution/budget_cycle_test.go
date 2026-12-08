package execution

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/auth"
)

// cycleProbe 是周期能力测试宿主，只记录受理快照和是否放行，不访问数据库或供应商。
type cycleProbe struct {
	now, admittedAt time.Time
	principal       *auth.Principal
	allowed         bool
}

// BudgetCycleNow 返回测试固定时刻；用于验证执行器不另取系统时钟，无副作用。
func (h *cycleProbe) BudgetCycleNow() time.Time { return h.now }

// BeginBudgetCycle 记录执行器传入的身份和原始时刻；拒绝时写响应，验证错误不会被吞掉。
func (h *cycleProbe) BeginBudgetCycle(w http.ResponseWriter, _ *http.Request, p *auth.Principal, start time.Time) bool {
	h.principal, h.admittedAt = p, start
	if !h.allowed {
		w.WriteHeader(http.StatusTooManyRequests)
	}
	return h.allowed
}

// TestBudgetCycleExecutionHooks 验证无周期宿主兼容、UTC时刻冻结和失败停止；纯内存HTTP，无需清理。
func TestBudgetCycleExecutionHooks(t *testing.T) {
	before := time.Now()
	r := httptest.NewRequest("POST", "/v1/chat/completions", nil)
	p := &auth.Principal{UserID: "cycle-employee"}
	if !admitBudgetCycle(struct{}{}, httptest.NewRecorder(), r, p, before) {
		t.Fatal("没有周期能力的既有测试宿主不应被拒绝")
	}
	for _, allowed := range []bool{false, true} {
		h := &cycleProbe{now: time.Date(2027, 2, 1, 0, 0, 0, 0, time.FixedZone("fixture", 8*3600)), allowed: allowed}
		start := h.now.UTC()
		h.now = h.now.AddDate(0, 1, 0)
		w := httptest.NewRecorder()
		if got := admitBudgetCycle(h, w, r, p, start); got != allowed || h.principal != p || !h.admittedAt.Equal(start) || start.Location() != time.UTC {
			t.Fatalf("受理身份、冻结时刻或失败状态丢失: allowed=%v got=%v time=%s", allowed, got, h.admittedAt)
		}
		if !allowed && w.Code != http.StatusTooManyRequests {
			t.Fatalf("周期拒绝响应被吞掉: %d", w.Code)
		}
	}
}
