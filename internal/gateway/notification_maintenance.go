package gateway

import (
	"context"
	"time"

	"github.com/sunqirui1987/xhub/internal/util"
)

// notificationMaintenanceLoop 在独立后台任务中投递审批提醒、扫描已记账预算并分批清理 90 天前消息。
// ctx 在服务器退出时取消；每分钟一次，扫描和清理各最多 20 秒，失败只记录错误并重试，不阻塞计费。
func (s *Server) notificationMaintenanceLoop(ctx context.Context) {
	run := func() {
		approvals, cancelApprovals := context.WithTimeout(ctx, 10*time.Second)
		if err := s.IAM.ScanQuotaApprovalNotifications(approvals); err != nil {
			// 不记录底层 SQL 或员工标识；outbox 保留失败事实，下一轮继续投递。
			util.Error("quota approval notification scan deferred")
		}
		cancelApprovals()
		scan, cancelScan := context.WithTimeout(ctx, 20*time.Second)
		if err := s.IAM.ScanBudgetNotifications(scan); err != nil {
			util.Error("notification budget scan failed: %v", err)
		}
		cancelScan()
		if s.Store != nil {
			market, cancelMarket := context.WithTimeout(ctx, 20*time.Second)
			if err := s.IAM.ScanMarketNotifications(market); err != nil {
				util.Error("market notification scan failed: %v", err)
			}
			cancelMarket()
		}
		cleanup, cancelCleanup := context.WithTimeout(ctx, 20*time.Second)
		defer cancelCleanup()
		if err := s.IAM.CleanExpiredNotifications(cleanup, time.Now().UTC().AddDate(0, 0, -90), 1000); err != nil {
			util.Error("notification cleanup failed: %v", err)
		}
	}
	run()
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			run()
		}
	}
}
