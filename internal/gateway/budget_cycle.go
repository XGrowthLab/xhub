package gateway

import (
	"net/http"
	"time"

	"github.com/sunqirui1987/xhub/internal/auth"
	"github.com/sunqirui1987/xhub/internal/gateway/identity"
	"github.com/sunqirui1987/xhub/internal/iam"
)

// BudgetCycleNow 为数据面受理和额度管理提供同一UTC时刻；真实环境沿用IAM默认墙钟。
// 请求执行器和隔离测试调用；IAM缺失时仍能生成请求时间，后续鉴权按原规则拒绝。
func (s *Server) BudgetCycleNow() time.Time { return s.IAM.BudgetCycleNow() }

// budgetCycleRequest 保存测试领域时钟的受理映射，不写账单指纹；只由Begin建立并由ReleaseCall销毁。
type budgetCycleRequest struct{ wall, accepted time.Time }

// BeginBudgetCycle 在鉴权后、正文解析和缓存之前冻结周期时刻，并立即进行准入核对。
// wall为执行器单调时钟起点；生产无偏移不分配映射，拒绝/缓存/取消/失败均由执行器defer清理callID。
func (s *Server) BeginBudgetCycle(w http.ResponseWriter, r *http.Request, p *auth.Principal, wall time.Time) bool {
	accepted := s.IAM.BudgetCycleTime(wall)
	callID := w.Header().Get("x-litellm-call-id")
	if callID != "" && !accepted.Equal(wall) {
		s.mu.Lock()
		if s.budgetCycleRequests == nil {
			s.budgetCycleRequests = map[string]budgetCycleRequest{}
		}
		s.budgetCycleRequests[callID] = budgetCycleRequest{wall: wall, accepted: accepted}
		s.mu.Unlock()
	}
	return s.CheckBudgetCycleReady(w, r, p, accepted)
}

// budgetCycleTimes 将本次请求账单时间整体平移到冻结周期时刻，保留真实耗时；不重新读取已推进的时钟。
// callID与起点均匹配才映射，异步任务沿用创建时快照；真实环境或无映射返回原值，无持久副作用。
func (s *Server) budgetCycleTimes(callID string, start, end time.Time) (time.Time, time.Time) {
	s.mu.Lock()
	snapshot, ok := s.budgetCycleRequests[callID]
	s.mu.Unlock()
	if !ok || !snapshot.wall.Equal(start) {
		return start, end
	}
	return snapshot.accepted, snapshot.accepted.Add(end.Sub(start))
}

// CheckBudgetCycleReady 在出站或缓存复用之前补执行到期周期，并拒绝仍未就绪的受管理成员。
// 参数start是请求入口冻结的时刻，此方法每次新受理仅调用一次；失败用双语稳定错误码说明原因，不泄露存储详情。
// 仅影响新调用准入，账单恢复和迟到结算不经过本方法；未开启周期的账户保持既有软预算规则。
func (s *Server) CheckBudgetCycleReady(w http.ResponseWriter, r *http.Request, p *auth.Principal, start time.Time) bool {
	if s.IAM == nil || p == nil {
		identity.WriteBudgetCycleError(w, r, iam.ErrQuotaUnavailable)
		return false
	}
	userID := p.UserID
	if p.Key != nil && p.Key.UserID != nil {
		userID = *p.Key.UserID
	}
	if err := s.IAM.CheckBudgetCycleReady(r.Context(), userID, start); err != nil {
		identity.WriteBudgetCycleError(w, r, err)
		return false
	}
	return true
}
