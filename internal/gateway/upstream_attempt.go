package gateway

import (
	"context"
	"encoding/json"
	"fmt"
	"time"

	"github.com/sunqirui1987/xhub/internal/config"
	dpcontract "github.com/sunqirui1987/xhub/internal/dataplane/contract"
	dpdiagnostics "github.com/sunqirui1987/xhub/internal/dataplane/diagnostics"
	"github.com/sunqirui1987/xhub/internal/gateway/billing"
	"github.com/sunqirui1987/xhub/internal/usageattempt"
	"github.com/sunqirui1987/xhub/internal/util"
)

var _ dpcontract.AttemptHost = (*Server)(nil)

// trackedAttempt 暂存实际出站对应的只读价格和可继续补充的流尾诊断；结束后只导出安全数值事实。
type trackedAttempt struct {
	record     usageattempt.Record
	diagnostic *dpdiagnostics.UpstreamDiagnostics
}

// BeginUpstreamAttempt 在请求构造成功、即将调用 client.Do 时生成独立尝试并持久化未知结果标记。
// 返回尝试 ID 或存储错误；取消、持久化失败时不发往供应商。重试先冻结上一尝试，绝不记录候选选择或缓存命中。
func (s *Server) BeginUpstreamAttempt(ctx context.Context, callID string, dep config.ModelEntry, protocol, endpoint string) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if s.IAM == nil || callID == "" {
		return "", fmt.Errorf("attempt storage unavailable")
	}
	s.mu.Lock()
	if s.upstreamAttempts == nil {
		s.upstreamAttempts = map[string][]*trackedAttempt{}
	}
	previous := s.upstreamAttempts[callID]
	var old *usageattempt.Record
	if len(previous) > 0 {
		value := snapshotAttempt(previous[len(previous)-1])
		old = &value
	}
	var plan billing.SoftPricePlan
	if budget := s.budgetCalls[callID]; budget != nil {
		plan = budget.SoftPrice
	} else {
		plan = billing.NewSoftPricePlan(dep, time.Now(), billing.SoftTokenOnly(dep, protocol))
	}
	supplier, model := dep.MonitorIdentity()
	now := time.Now().UTC()
	attempt := &trackedAttempt{record: usageattempt.Record{ID: util.CallID(), RequestID: callID, Ordinal: len(previous) + 1, Supplier: supplier, APIBase: dep.LogAPIBase(), Model: model, Protocol: protocol, Endpoint: endpoint, StartedAt: now, SnapshotAt: now, State: "dispatch_started", PriceSource: plan.EvidenceSnapshot()}}
	s.mu.Unlock()
	// 前次响应与本次提交均先独立持久化；故障返回时以前已写的标记仍可供管理员核对。
	if old != nil {
		if err := s.IAM.SaveUpstreamAttempt(ctx, *old); err != nil {
			return "", err
		}
	}
	if err := s.IAM.SaveUpstreamAttempt(ctx, attempt.record); err != nil {
		return "", err
	}
	s.mu.Lock()
	s.upstreamAttempts[callID] = append(s.upstreamAttempts[callID], attempt)
	s.mu.Unlock()
	return attempt.record.ID, nil
}

// observeAttemptLocked 关联本次传输诊断；调用方持有 s.mu，nil 不覆盖，流读取会在同一请求协程补充尾部 usage。
// 只更新当前尝试，下一次出站或最终结算前生成独立快照，避免后续供应商覆盖先前证据。
func (s *Server) observeAttemptLocked(callID string, diagnostic *dpdiagnostics.UpstreamDiagnostics) {
	rows := s.upstreamAttempts[callID]
	if len(rows) > 0 && diagnostic != nil {
		rows[len(rows)-1].diagnostic = diagnostic
	}
}

// snapshotAttempt 将当前观察复制为无秘密快照；SnapshotAt 表示取证时刻，不冒充供应商处理完成时间。
// 未取得响应状态和失败事实时仍为 dispatch_started，未知用量不补零、不推断供应商是否收费。
func snapshotAttempt(a *trackedAttempt) usageattempt.Record {
	out := a.record
	out.SnapshotAt = time.Now().UTC()
	if d := a.diagnostic; d != nil {
		out.StatusCode = d.StatusCode
		if d.StatusCode != 0 {
			out.State = "response_observed"
		} else if d.Failure != nil {
			out.State = "transport_failed"
		}
		if d.Failure != nil {
			out.FailureKind = d.Failure.Kind
		}
		out.NewAPIRequestID = d.Headers.Get("X-Oneapi-Request-Id")
		out.ClientRequestID = d.Headers.Get("X-Client-Request-ID")
		out.UsageReported = d.UsageReported
		out.Usage = usageattempt.SafeUsage(d.Usage)
	}
	return out
}

// takeUpstreamAttempts 冻结全部出站事实，随最终费用通过可靠队列在同一事务保存；随后清理内存。
// 客户实际费用在持久化读侧从最终 usage_events 获取，避免客户端写出失败后的费用变动与提前快照矛盾。
// 本地响应缓存没有任何出站，不生成尝试；独立异步任务生命周期暂保留历史日志能力。
func (s *Server) takeUpstreamAttempts(callID string, usage map[string]any, price string) []usageattempt.Record {
	s.mu.Lock()
	defer s.mu.Unlock()
	rows := s.upstreamAttempts[callID]
	delete(s.upstreamAttempts, callID)
	if len(rows) == 0 {
		return nil
	}
	result := make([]usageattempt.Record, 0, len(rows))
	for i, row := range rows {
		a := snapshotAttempt(row)
		a.Finalized = true
		if i == len(rows)-1 {
			a.BillingUsage = usageattempt.SafeUsage(usage)
			if json.Valid([]byte(price)) {
				a.PriceSnapshot = json.RawMessage(price)
			}
		}
		result = append(result, a)
	}
	return result
}
