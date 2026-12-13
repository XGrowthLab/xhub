// server.go holds the Server value and New. Login is session.go, the HTTP
// front door is engine.go, route mounting is routes.go and ingress.go, spend
// is spend.go, and the Host adapters are wire.go.

package gateway

import (
	"context"
	"errors"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sunqirui1987/xhub/internal/authz"
	"github.com/sunqirui1987/xhub/internal/catalog"
	"github.com/sunqirui1987/xhub/internal/config"
	dpcontract "github.com/sunqirui1987/xhub/internal/dataplane/contract"
	"github.com/sunqirui1987/xhub/internal/gateway/affinity"
	"github.com/sunqirui1987/xhub/internal/gateway/family"
	"github.com/sunqirui1987/xhub/internal/gateway/models"
	"github.com/sunqirui1987/xhub/internal/gateway/usagespool"
	"github.com/sunqirui1987/xhub/internal/iam"
	"github.com/sunqirui1987/xhub/internal/live"
	_ "github.com/sunqirui1987/xhub/internal/provider/all"
	"github.com/sunqirui1987/xhub/internal/store"
	"github.com/sunqirui1987/xhub/internal/util"
)

const Version = family.ProxyVersion

// Server is one gateway process. Fields are grouped by who writes them.
// Request-scoped maps below are keyed by call id and deleted when the spend
// row is written, so a handler must AnnotateCall and RememberExchange before
// RecordSpend.
type Server struct {
	// probeAttempts 在当前进程记住已发出的自动探测，持久化故障不会触发循环付费重试；由 mu 保护。
	probeAttempts map[string]string
	// usageSpool 保存独立磁盘账单；启用但初始化失败时拒绝付费准入，不能退化成仅内存日志。
	usageSpool        *usagespool.Spool
	usageSpoolEnabled bool
	usageSpoolErr     error
	Cfg               *config.Config
	Store             *store.Store
	// IAM is users, teams, organizations, projects, keys, and the audit log.
	// Authz is the only authorization check over that store.
	IAM   *iam.DB
	Authz *authz.Authorizer
	// Client is the upstream HTTP client. Its timeout is the router timeout.
	Client *http.Client
	// enterpriseClient 仅供隔离协议测试注入 TLS 身份服务；生产 nil 时强制公网安全客户端。
	enterpriseClient *http.Client
	// engine is the Gin mux. registered remembers "METHOD pattern" so a catalog
	// route cannot replace a module route that was mounted first.
	engine     *gin.Engine
	registered map[string]struct{}
	Cache      *util.DualCache
	// Busy counts in-flight calls per deployment id inside this process.
	Busy map[string]int
	// Live is Redis. Nil means spend is written to PostgreSQL inside the request
	// and affinity pins stay in the map below.
	Live *live.Client
	// rpmHits and tpmHits are the in-process rate windows used when Redis is off.
	rpmHits map[string][]time.Time
	tpmHits map[string][]tokHit
	// catalog is the routes.json table mounted after the modules.
	catalog []catalog.Route
	// sessions is the console login state. idem is the authenticated
	// Idempotency-Key replay and in-flight table.
	sessions map[string]sessionRec
	idem     map[string]*idemRec
	idemTTL  time.Duration
	now      func() time.Time
	// OfficialPriceClock 为嵌入式宿主的核验时钟依赖；生产 nil 使用真实时间，隔离测试可冻结参考快照日期。不可通过 API 或配置设置。
	OfficialPriceClock func() time.Time
	mu                 sync.Mutex
	// yamlStoreModelInDB is the startup flag. A database override can change
	// the same behavior later through prefs.
	yamlStoreModelInDB bool
	modules            []util.Module
	modulesReady       bool
	// exchanges 暂存请求及响应，直到记账时按设置独立保存或丢弃正文。
	// callNotes 暂存供应商、首字节耗时、会话和部署；guardrailNotes 暂存触发的护栏规则。
	exchanges       map[string]promptExchange
	capturePolicies map[string]capturePolicy
	// captureWrite 限制同时借用连接的正文事务数，capturePending 仅指向最新的等待批次，均由 mu 保护。
	captureWrite   chan struct{}
	capturePending *captureBatch
	callNotes      map[string]dpcontract.CallNote
	guardrailNotes map[string]string
	// budgetCalls 仅保存活跃请求最新尝试；冻结价格只用于实际计费，不预占额度。
	budgetCalls map[string]*budgetAttempt
	// 只有显式领域时钟偏移时保存受理映射；与callID生命周期一致，真实耗时仍用单调时钟。
	budgetCycleRequests map[string]budgetCycleRequest
	// upstreamAttempts 仅在真实发送边界追加，保存同一次调用的全部重试而非最后供应商。
	upstreamAttempts map[string][]*trackedAttempt
	// State 独立管理会话与任务归属；通过组合提供数据面需要的路由接口。
	affinity.State
}

type idemRec struct {
	RequestHash [32]byte
	ExpiresAt   time.Time
	Done        chan struct{}
	Code        int
	CT          string
	Body        []byte
	Hdr         map[string]string
	// Synthetic 表示本次请求生成的拒绝响应，需要单独记零费用错误日志。
	Synthetic bool
}

const defaultIdempotencyTTL = 24 * time.Hour

type tokHit struct {
	t time.Time
	n int
}

// ValidateKeyRelations is gone with the old store: a key's ownership is
// resolved from the database by the authorization layer on every request, so
// there is no separate validation step that could disagree with it.

var logTraceOnceServer sync.Once

// New assembles the gateway. It loads the catalog and registers dedicated routes plus the remaining catalog routes. The identity store is required: a gateway without one could not tell who is calling.
// 调用：authz/authz.go、authz/decide.go、cache/util.go、dataplane/execution/serve.go
// 测试：activity_http_test.go、authz_test.go、builtin_providers_test.go
// 参数 cfg（*config.Config）：进程配置，含模型表和路由策略；st（*store.Store）：此刻的冷却、延迟、用量和并发，用来排序；db（*iam.DB）：身份和用量库。
// 返回 *Server（*Server）：装好模块和目录路由的网关进程。
func New(cfg *config.Config, st *store.Store, db *iam.DB) *Server {
	logTraceOnceServer.Do(func() { util.Trace("enter gateway.New") })

	s := &Server{
		Cfg:                cfg,
		Store:              st,
		IAM:                db,
		Authz:              authz.New(db),
		Client:             &http.Client{},
		engine:             newEngine(),
		registered:         map[string]struct{}{},
		Cache:              util.NewCache(),
		Busy:               map[string]int{},
		rpmHits:            map[string][]time.Time{},
		tpmHits:            map[string][]tokHit{},
		catalog:            catalog.Load(),
		sessions:           map[string]sessionRec{},
		idem:               map[string]*idemRec{},
		idemTTL:            defaultIdempotencyTTL,
		now:                time.Now,
		yamlStoreModelInDB: cfg.GeneralSettings.StoreModelInDB,
	}
	s.initializeUsageSpool()
	if cfg.GeneralSettings.RedisURL != "" {
		if client, err := live.Open(cfg.GeneralSettings.RedisURL); err == nil {
			s.Live = client
		}
	}
	// 会话归属和续聊历史持久化，避免 Redis 到期或网关重启中断客户端历史。
	if s.Live != nil {
		s.State = *affinity.NewDurable(s.Live, st)
	} else {
		s.State = *affinity.NewDurable(nil, st)
	}
	models.LoadStored(s)
	// Hand-entered price rows and suppliers are laid over the embedded price
	// catalog before any request is served.
	models.LoadPriceOverrides(s)
	// An armed reload plan keeps the market prices current without a restart.
	models.StartScheduledReload(s)
	s.seedAdmin()
	s.installModules()
	// 对账单独挂载管理模块，不改变推理模块和模型广场的职责。
	if err := s.Use(reconciliationModule(s)); err != nil {
		panic(err)
	}
	if err := s.Use(reconciliationJobsModule(s)); err != nil {
		panic(err)
	}
	if err := s.Use(runtimeSettingsModule(s)); err != nil {
		panic(err)
	}
	s.mountModules()
	// mountCatalog registers each catalog route on Gin by itself. Unregistered paths are not swallowed by a "/" handler that would hide 404s.
	s.mountCatalog()
	// 启动时重放独立磁盘快照；失败保留证据并由周期任务继续，不影响管理面排障。
	if s.usageSpoolEnabled {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		if err := s.FlushLocalUsage(ctx); err != nil {
			util.Error("usage spool startup recovery failed: %v", err)
		}
		cancel()
	}
	return s
}

// Run 绑定 addr 并启动 HTTP 服务及依赖身份库的维护任务，供进程入口调用。
// 参数 addr 为监听地址，空串按 net.Listen 的默认规则处理；返回监听或服务退出错误。
// 监听失败不启动后台任务；服务退出取消维护，PostgreSQL-only 部署同样维护预算周期。
// 测试：organization_maintenance_test.go 验证成功监听后的空闲组织维护与退出清理。
func (s *Server) Run(addr string) error {
	return s.RunContext(context.Background(), addr)
}

// RunContext 监听地址并提供完整网关；ctx 取消后停止接收请求，最多等待一分钟收尾。
// 进程入口调用；等待结束后再停维护和账单刷写任务，监听失败原样返回。
func (s *Server) RunContext(ctx context.Context, addr string) error {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return err
	}
	return s.serveListenerContext(ctx, ln)
}

// serveListener 在成功监听后启动维护任务并提供 HTTP 服务；ln 为 Run 或隔离测试创建的监听器。
// 返回服务退出错误；退出取消预算、归档、SSO 刷新和正文清理任务，IAM 存在时即启动维护，不以 Redis 可用性为条件。
func (s *Server) serveListener(ln net.Listener) error {
	return s.serveListenerContext(context.Background(), ln)
}

// serveListenerContext 负责监听期维护生命周期。shutdown 控制 HTTP 退出；维护在在途请求收尾之后停止。
func (s *Server) serveListenerContext(shutdown context.Context, ln net.Listener) error {
	ctx, cancel := context.WithCancel(context.Background())
	var flush sync.WaitGroup
	// 先停止并等待刷写，再释放独占目录锁，避免旧实例仍提交时新实例抢先重放。
	defer func() { cancel(); flush.Wait(); _ = s.CloseUsageSpool() }()
	// 监听成功且有身份库时启动预算维护及可选 Redis 刷写；纯 PostgreSQL 也必须重置空闲组织预算。
	// 服务退出时取消，避免启动失败留下后台任务。
	if s.IAM != nil {
		flush.Add(1)
		go func() { defer flush.Done(); s.flushLoop(ctx) }()
		flush.Add(1)
		go func() { defer flush.Done(); s.samlRefreshLoop(ctx) }()
		flush.Add(1)
		go func() { defer flush.Done(); s.idempotencyCleanupLoop(ctx) }()
		flush.Add(1)
		go func() { defer flush.Done(); s.logCaptureCleanupLoop(ctx) }()
		flush.Add(1)
		go func() { defer flush.Done(); s.notificationMaintenanceLoop(ctx) }()
		// 对账采集与推理处理隔离；随监听停止取消并等待状态落盘，不留下任务进程。
		flush.Add(1)
		go func() { defer flush.Done(); s.reconciliationCollector().Run(ctx) }()
	}
	flush.Add(1)
	go func() { defer flush.Done(); s.protocolProbeLoop(ctx) }()
	go s.archiveLoop(ctx)
	return serveHTTPWithShutdown(shutdown, &http.Server{Handler: s.Handler()}, ln, time.Minute)
}

// serveHTTPWithShutdown 在停机时关闭监听、等待在途 HTTP（包括 SSE）并限制最长等待。
// listener 一直可用时返回 Serve 的原错误；取消时返回停机结果，超时才关闭剩余连接。
func serveHTTPWithShutdown(ctx context.Context, server *http.Server, listener net.Listener, grace time.Duration) error {
	served := make(chan error, 1)
	go func() { served <- server.Serve(listener) }()
	select {
	case err := <-served:
		return err
	case <-ctx.Done():
		wait, cancel := context.WithTimeout(context.Background(), grace)
		defer cancel()
		err := server.Shutdown(wait)
		if err != nil {
			_ = server.Close()
		}
		if serveErr := <-served; !errors.Is(serveErr, http.ErrServerClosed) {
			return serveErr
		}
		return err
	}
}

// OfficialPriceTime 为模型价格模块提供快照核验时刻，不影响账单或认证时间。
// 生产默认真实 UTC 时钟；构造宿主的隔离测试可注入固定时间，不暴露给 HTTP 调用方。
func (s *Server) OfficialPriceTime() time.Time {
	if s.OfficialPriceClock != nil {
		return s.OfficialPriceClock().UTC()
	}
	return time.Now().UTC()
}
