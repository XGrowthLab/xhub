package execution

import (
	"net/http"
	"time"

	"github.com/sunqirui1987/xhub/internal/auth"
)

// admitBudgetCycle 在读取正文、缓存或出站之前核对受理时所属周期；宿主缺少该能力时保持既有契约。
// 参数为宿主、HTTP请求、已鉴权主体和冻结时刻；false表示宿主已写明确拒绝，失败不调用供应商。
func admitBudgetCycle(h any, w http.ResponseWriter, r *http.Request, p *auth.Principal, start time.Time) bool {
	if gate, ok := h.(interface {
		BeginBudgetCycle(http.ResponseWriter, *http.Request, *auth.Principal, time.Time) bool
	}); ok {
		return gate.BeginBudgetCycle(w, r, p, start)
	}
	return true
}
