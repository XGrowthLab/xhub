package gateway

import (
	"context"
	"net"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sunqirui1987/xhub/internal/iam"
)

// TestBudgetCycleEarlyFailureCleanup 通过真实鉴权及推理路由发送非法正文，验证已冻结的周期快照在解析失败后释放。
// 私有PG创建普通用户和个人密钥；不需要模型或外部供应商，schema/磁盘资源由夹具清理。
func TestBudgetCycleEarlyFailureCleanup(t *testing.T) {
	cfg, st, db := testGatewayStores(t)
	u, err := db.CreateUser(t.Context(), iam.Actor{}, iam.UserInput{Email: "cycle-invalid@example.invalid", Password: "isolated-password"})
	if err != nil {
		t.Fatal(err)
	}
	_, key, err := db.CreateKey(t.Context(), iam.Actor{}, iam.KeyInput{UserID: u.ID, OwnerType: iam.OwnerPersonal, Name: "cycle-invalid"})
	if err != nil {
		t.Fatal(err)
	}
	db.SetBudgetCycleClock(func() time.Time { return time.Date(2027, 2, 15, 0, 0, 0, 0, time.UTC) })
	s := New(cfg, st, db)
	defer s.CloseUsageSpool()
	r := httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(`{"model":`))
	r.Header.Set("Authorization", "Bearer "+key)
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	if w.Code != 400 {
		t.Fatalf("非法正文未从真实解析器返回400: %d %s", w.Code, w.Body.String())
	}
	s.mu.Lock()
	count := len(s.budgetCycleRequests)
	s.mu.Unlock()
	if count != 0 {
		t.Fatalf("解析失败后遗留%d个周期快照", count)
	}
}

// TestBudgetCycleTimingLifecycle 验证冻结受理时刻与真实耗时分开，异步原请求不误改且结束可重复清理。
// 使用纯内存map模拟成功、缓存、解析失败及取消共用的ReleaseCall路径；无存储或外部调用。
func TestBudgetCycleTimingLifecycle(t *testing.T) {
	wall := time.Now()
	accepted := time.Date(2027, 2, 15, 0, 0, 0, 0, time.UTC)
	for _, reason := range []string{"success", "cached", "invalid", "canceled"} {
		s := &Server{budgetCycleRequests: map[string]budgetCycleRequest{reason: {wall: wall, accepted: accepted}}}
		start, end := s.budgetCycleTimes(reason, wall, wall.Add(150*time.Millisecond))
		if !start.Equal(accepted) || end.Sub(start) != 150*time.Millisecond {
			t.Fatalf("%s把月度时钟当成耗时: start=%s duration=%s", reason, start, end.Sub(start))
		}
		old := wall.Add(-time.Hour)
		start, end = s.budgetCycleTimes(reason, old, wall)
		if !start.Equal(old) || !end.Equal(wall) {
			t.Fatalf("%s改写了其他任务的历史受理时刻", reason)
		}
		s.ReleaseCall(reason)
		s.ReleaseCall(reason)
		if len(s.budgetCycleRequests) != 0 {
			t.Fatalf("%s结束后泄漏受理快照", reason)
		}
		start, end = s.budgetCycleTimes(reason, wall, wall.Add(time.Second))
		if !start.Equal(wall) || end.Sub(start) != time.Second {
			t.Fatal("无快照时修改真实时间")
		}
	}
}

// TestBudgetCycleMaintenanceWithoutRedis 使用真实服务后台循环验证无请求、无Redis也会创建到期周期。
// 配置尚未到期时不发放；推进领域时钟后仅直接查询PG观察台账，避免读取API的惰性补执行掩盖故障。
// 私有schema自动回收，关闭监听并等待后台退出，不连接真实供应商或企业登录。
func TestBudgetCycleMaintenanceWithoutRedis(t *testing.T) {
	cfg, st, db := testGatewayStores(t)
	cfg.GeneralSettings.RedisURL = ""
	cfg.GeneralSettings.SpendLogFlushIntervalSeconds = 1
	ctx := context.Background()
	initial := time.Date(2027, 1, 20, 0, 0, 0, 0, time.UTC)
	var clock atomic.Int64
	clock.Store(initial.UnixNano())
	db.SetBudgetCycleClock(func() time.Time { return time.Unix(0, clock.Load()).UTC() })
	if _, err := db.EnsureAdmin(ctx, "cycle-maintenance@example.invalid", "Cycle administrator", "isolated-password"); err != nil {
		t.Fatal(err)
	}
	admin, err := db.UserByEmail(ctx, "cycle-maintenance@example.invalid")
	if err != nil {
		t.Fatal(err)
	}
	by := iam.Actor{ID: admin.ID, Kind: "session"}
	org, err := db.CreateOrg(ctx, by, "idle-cycle", nil)
	if err != nil {
		t.Fatal(err)
	}
	team, err := db.CreateTeam(ctx, by, iam.TeamInput{OrganizationID: org.ID, Name: "idle-cycle-team"})
	if err != nil {
		t.Fatal(err)
	}
	user, err := db.CreateUser(ctx, by, iam.UserInput{Email: "idle-cycle@example.invalid", Password: "isolated-password", TeamID: team.ID})
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.SaveBudgetCycle(ctx, by, org.ID, iam.BudgetCycleInput{Schedule: iam.BudgetCycleSchedule{Day: 15, Timezone: "UTC"}, DefaultBudget: 100, UserIDs: []string{user.ID}, Enabled: true}, initial)
	if err != nil {
		t.Fatal(err)
	}
	s := New(cfg, st, db)
	t.Cleanup(func() { _ = s.CloseUsageSpool() })
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	exited := make(chan error, 1)
	go func() { exited <- s.serveListener(ln) }()
	t.Cleanup(func() {
		_ = ln.Close()
		select {
		case <-exited:
		case <-time.After(3 * time.Second):
			t.Error("周期后台未停止")
		}
	})
	clock.Store(time.Date(2027, 2, 15, 0, 0, 0, 0, time.UTC).UnixNano())
	deadline := time.Now().Add(5 * time.Second)
	for {
		count, err := db.Engine.Where("user_id=?", user.ID).Count(new(iam.BudgetCyclePeriod))
		if err != nil {
			t.Fatal(err)
		}
		if count == 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("没有请求的到期成员未自动生成周期: count=%d", count)
		}
		time.Sleep(20 * time.Millisecond)
	}
	var got iam.User
	_, err = db.Engine.ID(user.ID).Get(&got)
	if err != nil || got.MaxBudget == nil || *got.MaxBudget != 100 || got.Spend != 0 {
		t.Fatalf("后台周期未落实额度: %+v %v", got, err)
	}
}
