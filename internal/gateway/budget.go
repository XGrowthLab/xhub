package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/sunqirui1987/xhub/internal/auth"
	"github.com/sunqirui1987/xhub/internal/authz"
	"github.com/sunqirui1987/xhub/internal/catalog"
	"github.com/sunqirui1987/xhub/internal/config"
	dpcontract "github.com/sunqirui1987/xhub/internal/dataplane/contract"
	"github.com/sunqirui1987/xhub/internal/gateway/billing"
	"github.com/sunqirui1987/xhub/internal/gateway/usagespool"
	"github.com/sunqirui1987/xhub/internal/iam"
	llmusage "github.com/sunqirui1987/xhub/internal/llm/usage"
	"github.com/sunqirui1987/xhub/internal/util"
)

var _ dpcontract.BudgetHost = (*Server)(nil)

// budgetAttempt 保存本次出站冻结的计价源；软预算不创建持久预占或跟踪冻结状态。
type budgetAttempt struct {
	SoftPrice     billing.SoftPricePlan
	TokenOnly     bool
	SearchBilling bool
}

// billingPendingCause 将准入恢复错误转为可聚合的安全类别或数据库 SQLSTATE，
// 仅供内部日志定位失败；不记录原始 SQL、请求正文、账号或连接详情。
func billingPendingCause(err error) string {
	var pg interface{ SQLState() string }
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "deadline"
	case errors.Is(err, context.Canceled):
		return "canceled"
	case errors.Is(err, iam.ErrConflict), errors.Is(err, usagespool.ErrConflict):
		return "snapshot_conflict"
	case errors.Is(err, usagespool.ErrCorrupt):
		return "corrupt_spool"
	case errors.Is(err, usagespool.ErrFull):
		return "full_spool"
	case errors.Is(err, usagespool.ErrUnavailable):
		return "unavailable_spool"
	case errors.As(err, &pg):
		return "postgres_" + pg.SQLState()
	default:
		return "other"
	}
}

// PrepareBudgetAttempt 为所有模型协议执行软预算准入，不再按输入窗口预占或改写输出上限。
// 参数为已鉴权身份、最终出站正文及部署；返回原始正文和是否放行，余额耗尽返回403，存储不可读返回503。
// 每次重试重新核对余额并冻结最终请求的标准非音频事实；放行后按实际token结算，并发调用可能使余额变负。
// 同步对话首次出站前还会持久化不含正文的交付标记；标记不可用时以 503 阻断上游调用。
func (s *Server) PrepareBudgetAttempt(w http.ResponseWriter, r *http.Request, p *auth.Principal, callID string, dep config.ModelEntry, protocol string, body []byte, start time.Time) ([]byte, bool) {
	// 请求受理映射只在入口冻结一次；计价和交付快照复用它，路由耗时继续使用执行器原单调时钟。
	start, _ = s.budgetCycleTimes(callID, start, start)
	// 每次重新冻结价格。首次尝试直接进入磁盘准入，旧尝试的普通槽由队列在同一次加锁时处理。
	s.clearBudgetPrice(callID)
	pendingBills, admitted := s.admitUsageSpool(w, r, callID)
	if !admitted {
		return nil, false
	}
	for _, name := range []string{"X-XHub-Budget-State", "X-XHub-Billing-Scope", "X-XHub-Budget-Guarantee", "X-XHub-Tool-Costs", "X-XHub-Max-Output-Tokens", "X-XHub-Max-Tool-Calls", "X-XHub-Budget-Input-Bound", "X-XHub-Budget-Reserved", "X-XHub-Budget-Reservation-Id"} {
		w.Header().Del(name)
	}
	// 尚未持久化的账单不能被当成余额；沿用磁盘队列故障保护，不影响已经放行的调用。
	// 预留槽位时已在目录锁下观察可重放的账单。只要看到证据，仍须等待该批结清才能查询余额。
	if pendingBills > 0 {
		if err := s.flushLocalUsage(r.Context(), true); err != nil {
			util.Error("billing admission pending stage=spool_replay cause=%s", billingPendingCause(err))
			util.WriteTypedError(w, r.URL.Path, 503, "billing_storage_pending", "pending token charges must settle before another request")
			return nil, false
		}
	}
	// 直接读取最多 100 条有序原始快照；即便另一个恢复者同时删除行，本次准入也要完成自己已观察的证据。
	// 空集合只需这一次 PG 读取；新出现的在途交付由随后准入按同样规则处理。
	if err := s.IAM.FlushPendingUsage(r.Context(), 100); err != nil {
		util.Error("billing admission pending stage=pg_pending_replay cause=%s", billingPendingCause(err))
		util.WriteTypedError(w, r.URL.Path, 503, "billing_storage_pending", "pending token charges must settle before another request")
		return nil, false
	}
	// 周期准入已经在两类真实HTTP入口冻结；跨边界重试沿原受理周期结算，不能因旧期关闭而改归新期。
	// 每次出站仍执行下方原有软余额校验，权限与路由复核也保持在执行器的既有位置。
	kind, id := "user", p.UserID
	if p.Key != nil {
		kind, id = "key", p.KeyID
	}
	if err := s.IAM.CheckSoftBudgetBalance(r.Context(), kind, id, s.hotSpendRef); err != nil {
		if errors.Is(err, iam.ErrBudgetUnavailable) {
			util.WriteTypedError(w, r.URL.Path, http.StatusForbidden, "budget_exceeded", "available budget has been exhausted")
		} else {
			budgetRefusal(w, r.URL.Path, iam.ErrQuotaUnavailable)
		}
		return nil, false
	}
	// 价格复制及最终正文解析只使用当前尝试的输入，放在全局锁外，避免大请求阻塞其他调用的账务状态更新。
	tokenOnly := billing.SoftTokenOnly(dep, protocol)
	plan := billing.NewSoftPricePlan(dep, start, tokenOnly).WithRequestContext(protocol, body).WithSearchRequest(billing.WebSearchRequested(protocol, body))
	searchBilling := tokenOnly && plan.IncludesSearch()
	s.mu.Lock()
	if s.budgetCalls == nil {
		s.budgetCalls = map[string]*budgetAttempt{}
	}
	s.budgetCalls[callID] = &budgetAttempt{SoftPrice: plan, TokenOnly: tokenOnly, SearchBilling: searchBilling}
	s.mu.Unlock()
	w.Header().Set("X-XHub-Budget-State", "token_only")
	w.Header().Set("X-XHub-Billing-Scope", "tokens_only")
	w.Header().Set("X-XHub-Budget-Guarantee", "soft")
	w.Header().Set("X-XHub-Tool-Costs", "excluded")
	if !tokenOnly {
		w.Header().Set("X-XHub-Budget-State", "soft")
		w.Header().Set("X-XHub-Billing-Scope", "model_usage")
		w.Header().Del("X-XHub-Tool-Costs")
	} else if searchBilling {
		w.Header().Set("X-XHub-Budget-State", "soft")
		w.Header().Set("X-XHub-Billing-Scope", "tokens_and_search")
		w.Header().Set("X-XHub-Tool-Costs", "search_metered")
	}
	if pending := deliveryBuffer(w); pending != nil && pending.preparedID == "" {
		// 在实际调用上游前持久化零费用标记，避免供应商处理期间网关退出后没有恢复证据。
		// 执行器用裁剪后的别名路由和记账，标记必须使用同一模型名才能确认账单。
		record := iam.UsageRecord{RequestID: callID, TS: start, KeyID: p.KeyID, UserID: p.UserID, OwnerType: p.OwnerType, Model: strings.TrimSpace(w.Header().Get("x-litellm-model-name"))}
		if p.Key != nil {
			record.TeamID, record.OrganizationID, record.ProjectID = p.BillingTeamID, p.BillingOrgID, deref(p.Key.ProjectID)
			if p.Key.UserID != nil {
				record.UserID = *p.Key.UserID
			}
		} else if p.Kind == authz.KindSession && p.UserID != "" {
			record.OwnerType, record.TeamID, record.OrganizationID = iam.OwnerSession, p.BillingTeamID, p.BillingOrgID
		}
		if s.usageSpoolEnabled {
			record.DeliveryPending, record.DeliverySpoolOnly, record.DeliveryUnconfirmed = true, true, true
		}
		// 磁盘终态保存也可能失败并回退 Redis，重启后仍必须核对该确认来源。
		record.DeliveryRedisGuard = s.Live != nil
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		err := s.IAM.PrepareDelivery(ctx, record, time.Now().Add(24*time.Hour))
		cancel()
		if err == nil && s.usageSpoolEnabled {
			marker, markerErr := iam.UnconfirmedDelivery(record)
			if markerErr == nil && s.usageSpool != nil {
				markerErr = s.usageSpool.BeginDelivery(marker)
			} else if markerErr == nil {
				markerErr = fmt.Errorf("delivery spool unavailable")
			}
			err = markerErr
		}
		if err != nil {
			s.finishBudgetCall(callID)
			util.WriteTypedError(w, r.URL.Path, http.StatusServiceUnavailable, "billing_storage_unavailable", "response delivery tracking is unavailable")
			return nil, false
		}
		pending.preparedID = callID
		pending.preparedAt = start
		// 失败兜底使用已鉴权归属快照；后续预算变化不能抹去原团队/组织归属。
		principal := *p
		if p.Key != nil {
			key := *p.Key
			principal.Key = &key
		}
		pending.principal = &principal
	}
	return body, true
}

// searchBudget 读取冻结尝试是否计量搜索；callID 为请求标识，返回布尔值，不修改费用或额度。
// 供账单摘要使用，与出站响应头使用同一冻结策略，访问共享状态时持锁。
func (s *Server) searchBudget(callID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	attempt := s.budgetCalls[callID]
	return attempt != nil && attempt.SearchBilling
}

// MarkBudgetAttemptSubmitted 在实际发送前检查取消；参数为请求及兼容执行器的调用ID，返回是否继续。
// 软预算不写预占状态，取消返回499；不能因为移除预占而放行已取消请求。
func (s *Server) MarkBudgetAttemptSubmitted(w http.ResponseWriter, r *http.Request, callID string) bool {
	if r.Context().Err() != nil {
		util.WriteTypedError(w, r.URL.Path, 499, "request_cancelled", "request cancelled before upstream submission")
		return false
	}
	return true
}

// finishBudgetCall 删除本次尝试价格快照并释放磁盘队列准入槽；参数为调用ID，可重复调用，无账单退款副作用。
func (s *Server) finishBudgetCall(callID string) {
	if s == nil || callID == "" {
		return
	}
	if s.usageSpool != nil {
		s.usageSpool.Release(callID)
	}
	s.clearBudgetPrice(callID)
}

// clearBudgetPrice 清除 callID 上一次冻结的价格，无返回值。开始新尝试和结束请求时调用，未知 ID 无副作用。
func (s *Server) clearBudgetPrice(callID string) {
	s.mu.Lock()
	delete(s.budgetCalls, callID)
	s.mu.Unlock()
}

// budgetPriceSnapshot 把预算计费观测附加到现有价格 JSON；参数是计价快照与可空预算元数据。
// 返回兼容现有日志查看器的 JSON，无外部副作用；原快照不可解析时保留预算元数据，避免隐去未定价状态。
func budgetPriceSnapshot(snapshot string, budget map[string]any) string {
	if budget == nil {
		return snapshot
	}
	fields := map[string]any{}
	_ = json.Unmarshal([]byte(snapshot), &fields)
	if fields == nil {
		fields = map[string]any{}
	}
	fields["budget"] = budget
	raw, _ := json.Marshal(fields)
	return string(raw)
}

// tokenOnlyBudget 读取当前尝试的软预算标志；参数为请求ID，返回是否仅计 token，供结算使用，受互斥锁保护。
func (s *Server) tokenOnlyBudget(callID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	attempt := s.budgetCalls[callID]
	return attempt != nil && attempt.TokenOnly
}

// softBudgetCharge 使用出站时冻结价格计算费用；参数为请求ID和实测usage，返回账单、尝试存在性、有效性和安全原因码。
// 供recordSpend调用；失败保留未定价原因，不编造费用或冻结额度，亦不公开内部配置/原始错误。
func (s *Server) softBudgetCharge(callID string, usage map[string]any) (catalog.Charge, bool, bool, string) {
	s.mu.Lock()
	attempt := s.budgetCalls[callID]
	s.mu.Unlock()
	if attempt == nil {
		return catalog.Charge{}, false, false, ""
	}
	charge, err := attempt.SoftPrice.Charge(usage)
	return charge, true, err == nil, pricingFailureCode(err)
}

// pricingFailureCode 将本地结算错误转换成稳定日志原因码；参数err可为空，返回空串或有限枚举。
// 仅供费用观察使用，不改变结算结果；未知错误不直接输出，避免把内部值带入日志接口。
func pricingFailureCode(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, llmusage.ErrSearchUsageInvalid) || errors.Is(err, llmusage.ErrSearchUsageConflict) {
		return "search_usage_invalid"
	}
	switch err.Error() {
	case "measured cache reads have no reserved price":
		return "cache_read_price_missing"
	case "measured cache writes have no reserved price":
		return "cache_write_price_missing"
	case "measured search usage is missing":
		return "search_usage_missing"
	case "measured searches have no confirmed price":
		return "search_price_missing"
	default:
		return "pricing_unavailable"
	}
}
