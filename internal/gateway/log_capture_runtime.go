package gateway

import (
	"context"
	"io"
	"time"
	"unicode/utf8"

	"github.com/sunqirui1987/xhub/internal/auth"
	"github.com/sunqirui1987/xhub/internal/authz"
	"github.com/sunqirui1987/xhub/internal/dataplane/contract"
	"github.com/sunqirui1987/xhub/internal/gateway/requestlog"
	"github.com/sunqirui1987/xhub/internal/iam"
	"github.com/sunqirui1987/xhub/internal/util"
)

// 编译时确保真实网关始终支持数据面的正文策略快照。
var _ contract.CaptureBeginner = (*Server)(nil)

// capturePolicy 是在请求鉴权后冻结的正文策略，不包含正文和凭据。
type capturePolicy struct{ userID, source, status string }

// captureBatch 只在同一网关内合并已经等待连接的请求。输入及字节计数由 Server.mu 保护，
// 取得写名额后冻结，结果由首个请求写入，关闭 done 后其他请求才能读取。
type captureBatch struct {
	started time.Time
	limits  iam.CaptureLimits
	rows    []iam.LogCapture
	bytes   int
	done    chan struct{}
	results []iam.CaptureResult
}

// accepts 在 Server.mu 内判断新正文能否加入仍在排队的 b。limits 为当前策略，size 为正文逻辑字节，
// now 是本次检查的时刻。仅聚合短时间相邻请求，避免新请求加入快到期的批次，不额外等待凑批。
// 单条大正文保留原来的保存限制，它可以独立写入但不会挤入批次。
func (b *captureBatch) accepts(limits iam.CaptureLimits, size int, now time.Time) bool {
	return b != nil && b.limits == limits && now.Sub(b.started) <= 50*time.Millisecond &&
		len(b.rows) < iam.MaxCaptureBatch && size <= (1<<20)-b.bytes
}

// saveLogCapture 供 captureExchange 在鉴权和脱敏后同步保存 c，返回本条状态和错误。
// limits 是当前策略，不合并上限不同的请求。只借用本来就有的排队时间，不开常驻协程或额外等待窗口。
// 整批共用首条正文的一秒超时，避免积压后延长响应；每次事务只借一个连接，预算和授权仍独立执行。
func (s *Server) saveLogCapture(c iam.LogCapture, limits iam.CaptureLimits) (string, error) {
	started := time.Now()
	size := len(c.Request) + len(c.Response)
	s.mu.Lock()
	if s.captureWrite == nil {
		s.captureWrite = make(chan struct{}, 2)
	}
	slot := s.captureWrite
	group := s.capturePending
	if group.accepts(limits, size, time.Now()) {
		index := len(group.rows)
		group.rows = append(group.rows, c)
		group.bytes += size
		s.mu.Unlock()
		<-group.done
		// 即使写入方异常退出也唤醒等待方；缺少逐条结果时不能伪报已保存。
		if index >= len(group.results) {
			return "", io.ErrUnexpectedEOF
		}
		res := group.results[index]
		return res.State, res.Err
	}
	// 只让新请求加入最近一个尚未开始的批次。已满的批次保留自己在名额队列里的位置。
	group = &captureBatch{started: started, limits: limits, rows: []iam.LogCapture{c}, bytes: size, done: make(chan struct{})}
	s.capturePending = group
	s.mu.Unlock()
	defer close(group.done)
	ctx, cancel := context.WithDeadline(context.Background(), started.Add(time.Second))
	defer cancel()
	select {
	case slot <- struct{}{}:
		defer func() { <-slot }()
	case <-ctx.Done():
	}
	s.mu.Lock()
	if s.capturePending == group {
		s.capturePending = nil
	}
	s.mu.Unlock()
	group.results = s.IAM.SaveLogCaptures(ctx, group.rows, limits, time.Now())
	return group.results[0].State, group.results[0].Err
}

// captureSnapshotKey 是仅在网关内部使用的上下文键，客户端不能构造记录策略。
type captureSnapshotKey struct{}

// captureSnapshot 在单次 HTTP 处理栈中保留已鉴权策略，直到外层补写早期错误日志。
// 不保存正文；执行器的 ReleaseCall 仍立即清理共享 map，避免其他调用路径泄漏临时状态。
type captureSnapshot struct {
	callID string
	policy capturePolicy
}

// BeginLogCapture 在身份确认后冻结个人和全局设置；ctx 为请求上下文，callID 标识本次调用。
// 数据面在发往上游前调用；关闭只影响之后的新请求，查询错误按不记录处理并显式标记。
// 临时 map 由 recordSpend 或 ReleaseCall 回收；请求上下文副本供外层错误日志使用，不改变鉴权与账单。
func (s *Server) BeginLogCapture(ctx context.Context, callID string, p *auth.Principal) {
	if s == nil || callID == "" {
		return
	}
	policy := s.selectCapturePolicy(ctx, p)
	if snapshot, ok := ctx.Value(captureSnapshotKey{}).(*captureSnapshot); ok {
		snapshot.callID, snapshot.policy = callID, policy
	}
	s.mu.Lock()
	if s.capturePolicies == nil {
		s.capturePolicies = map[string]capturePolicy{}
	}
	s.capturePolicies[callID] = policy
	s.mu.Unlock()
}

// selectCapturePolicy 在 ctx 下最多花一秒读取管理员及个人设置；p 可以为空，不猜测共享密钥归属。
// 返回来源、用户及失败状态；读取失败不阻断模型请求，也不保存正文。
func (s *Server) selectCapturePolicy(ctx context.Context, p *auth.Principal) capturePolicy {
	policy := capturePolicy{userID: captureUserID(p)}
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	global, err := s.promptsEnabled(ctx)
	if err != nil {
		util.Error("read global capture preference failed: %v", err)
		policy.status = "settings_unavailable"
		return policy
	}
	if global {
		policy.source = "global"
		return policy
	}
	if policy.userID == "" || s.IAM == nil {
		policy.status = "disabled"
		return policy
	}
	enabled, err := s.IAM.PersonalLogCaptureEnabled(ctx, policy.userID)
	if err != nil {
		util.Error("read personal capture preference failed: %v", err)
		policy.status = "settings_unavailable"
		return policy
	}
	if enabled {
		policy.source = "personal"
	} else {
		policy.status = "disabled"
	}
	return policy
}

// captureUserID 仅从已鉴权的会话或个人密钥确定用户；团队共享密钥及匿名请求返回空。
// p 为鉴权结果；供正文选择和容量归属使用，不从客户端正文、请求头或团队推断个人身份。
func captureUserID(p *auth.Principal) string {
	if p == nil || p.UserID == "" {
		return ""
	}
	if p.Kind == authz.KindSession || (p.Kind == authz.KindKey && p.OwnerType == iam.OwnerPersonal) {
		return p.UserID
	}
	return ""
}

// captureExchange 根据已认证身份和管理员全局设置保存一次交换的正文；start 为原始请求时间，streamed 和 failed 标识执行结果。
// 返回可展示状态和到期时间；超限或数据库故障不改变上游响应及账单，正文不进入持久账单队列。
// 控制平面/调用结束时调用；流式捕获到达现有限额时保守标记为不完整，不伪称完整。
func (s *Server) captureExchange(p *auth.Principal, requestID string, ex promptExchange, start time.Time, streamed, failed bool) (string, string) {
	s.mu.Lock()
	policy, frozen := s.capturePolicies[requestID]
	delete(s.capturePolicies, requestID)
	s.mu.Unlock()
	// 已鉴权的参数或路由错误由外层统一落日志，此时执行器的 defer 已经释放共享 map。
	// 只恢复同一 HTTP 请求、同一 callID 的快照，不重新查询个人开关，也不让匿名请求继承他人策略。
	if !frozen && ex.request != nil {
		if snapshot, ok := ex.request.Context().Value(captureSnapshotKey{}).(*captureSnapshot); ok && snapshot.callID == requestID {
			policy, frozen = snapshot.policy, true
		}
	}
	// 入站读取错误等没有冻结个人策略；不能以失败时的新个人设置回溯保存已到达的正文。
	// 管理员全局开启时仍按全局策略保留失败证据，个人开关不覆盖管理员策略。
	if !frozen {
		global, err := s.promptsEnabled(context.Background())
		if err != nil {
			return "settings_unavailable", ""
		}
		if !global {
			return "early_failure", ""
		}
		policy = capturePolicy{userID: captureUserID(p), source: "global"}
	}
	if policy.source == "" {
		return policy.status, ""
	}
	if s.IAM == nil {
		return "storage_failed", ""
	}
	if len(ex.requestBody) == 0 && ex.rawResponse == "" {
		return "empty", ""
	}
	limits, globalDays, configErr := captureConfig()
	if configErr != nil {
		util.Error("invalid request body capture configuration: %v", configErr)
		return "settings_unavailable", ""
	}
	if int64(len(ex.requestBody))+int64(len(ex.rawResponse)) > limits.PerRequest {
		return "too_large", ""
	}
	// 当前日志展示为文本 JSON；拒绝静默改写二进制内容，仍可查看元数据及账单。
	if !utf8.Valid(ex.requestBody) || !utf8.ValidString(ex.rawResponse) {
		return "unsupported", ""
	}
	// 流采集器的 2 MiB 边界可能意味着尾部被截掉，不能把该内容作为完整响应展示。
	if streamed && len(ex.rawResponse) >= 2<<20 {
		return "partial", ""
	}
	_, response, proxy := requestlog.Encode(ex.request, ex.requestBody, []byte(ex.rawResponse))
	if failed {
		// 失败正文必须保留原始字节，包括流内网关终止事件；摘要和账单不携带这份正文。
		response = ex.rawResponse
	}
	days := logCaptureDays
	if policy.source == "global" {
		days = globalDays
	}
	expires := start.UTC().Add(time.Duration(days) * 24 * time.Hour)
	state, err := s.saveLogCapture(iam.LogCapture{RequestID: requestID, UserID: policy.userID, Source: policy.source, CreatedAt: start.UTC(), ExpiresAt: expires, Request: proxy, Response: response}, limits)
	if err != nil {
		util.Error("save request body failed request=%s: %v", requestID, err)
		return "storage_failed", ""
	}
	if state == "duplicate" {
		// 碰撞不能关联到先前的其他正文；保守报存储失败，不猜测两条调用属于同一人。
		return "storage_failed", ""
	}
	if state != "saved" {
		return state, ""
	}
	return state, expires.Format(time.RFC3339Nano)
}

// logCaptureCleanupLoop 周期性分批清理过期正文；ctx 取消时退出，错误留待下轮重试并记录。
// 与网关监听生命周期绑定；清理只影响正文表及占用计数，不触及费用、诊断或续聊历史。
func (s *Server) logCaptureCleanupLoop(ctx context.Context) {
	timer := time.NewTimer(0)
	defer timer.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
			n, err := s.IAM.PurgeExpiredLogCaptures(ctx, time.Now(), 500)
			delay := time.Hour
			if err != nil {
				if ctx.Err() == nil {
					util.Error("expired request body cleanup failed: %v", err)
				}
				delay = time.Minute
			} else if n == 500 {
				delay = time.Second
			}
			timer.Reset(delay)
		}
	}
}

// BypassStreamCaptureEnabled 查询 ctx 中当前 callID 的策略快照，供原生对话出站前决定是否旁路复制 SSE。
// 仅信任入口冻结的来源。缺失、标识不符和读取失败都返回 false，不再查库，也不使用可伪造的请求头。
func (s *Server) BypassStreamCaptureEnabled(ctx context.Context, callID string) bool {
	snapshot, _ := ctx.Value(captureSnapshotKey{}).(*captureSnapshot)
	return snapshot != nil && callID != "" && snapshot.callID == callID && (snapshot.policy.source == "personal" || snapshot.policy.source == "global")
}
