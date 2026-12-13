package usagespool

import (
	"context"
	"errors"
	"os"
	"sync/atomic"
	"time"
)

// foregroundSettlement 只在一次 Settle 调用期间按文件名登记。done 表示调用已返回，
// confirmed 只由持锁核对快照、删除文件并同步目录成功的路径设置。两者不能互相替代。
type foregroundSettlement struct {
	done      <-chan struct{}
	confirmed atomic.Bool
}

// reservationScan 由一个准入请求独占。limit 为空时沿用启动容量，join 仅供付费出站前使用，
// pending 和 owners 记录同一次目录扫描，不持有正文，也不把等待者注册到全局队列。
type reservationScan struct {
	limit   *int64
	join    bool
	pending int
	owners  []*foregroundSettlement
}

// observeSettlementLocked 在预留的目录锁内按顺序观察第 n 份待结文件 info，向 scan 追加可验证的前台句柄。
// 任一条不满足时停止收集，本批整体走原有重放。限制到一批的最大条数，避免积压时为每个请求复制整份目录。
func (s *Spool) observeSettlementLocked(scan *reservationScan, n int, info os.FileInfo) {
	if n > MaxGroupSize || len(scan.owners) != n-1 || s.replaying != nil {
		return
	}
	if !info.Mode().IsRegular() || info.Mode().Perm() != 0600 || info.Size() <= 0 || info.Size() > s.config.MaxRecordBytes {
		return
	}
	name := info.Name()
	if _, retrying := s.retry[name]; retrying {
		return
	}
	if v, ok := s.settling.Load(name); ok {
		// 同名的新文件不能借用前一笔在 Settle 返回前短暂保留的确认信号。
		owner := v.(*foregroundSettlement)
		if !owner.confirmed.Load() {
			scan.owners = append(scan.owners, owner)
		}
	}
}

// ReserveForAdmission 在网关查询余额前按 limit 为 callID 预留容量，返回仍需重放的数量或准入错误。
// 仅在本次分配时观察的所有账单都有前台结算者时，才在目录锁外按 ctx 等待这批耐久确认。
// 未确认、取消或超时时拒绝当前出站并归还普通槽位，不取消结算者。后续请求仍可从磁盘恢复。
func (s *Spool) ReserveForAdmission(ctx context.Context, callID string, limit int64) (int, error) {
	scan := reservationScan{limit: &limit, join: true}
	if err := s.reserve(callID, true, s.probeFile, &scan); err != nil {
		return 0, err
	}
	if scan.pending == 0 || len(scan.owners) != scan.pending {
		return scan.pending, nil
	}
	// 与 ReplayForAdmission 的十秒上限一致，空目录或需要走常规重放时不创建计时器。
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	for _, owner := range scan.owners {
		select {
		case <-owner.done:
			if owner.confirmed.Load() && ctx.Err() == nil {
				continue
			}
		case <-ctx.Done():
		}
		// 不能用重扫后目录为空代替确认，外部删除、同步失败也会导致目录项消失。
		s.Release(callID)
		return 0, errors.Join(ErrBacklogRead, ErrPending, ctx.Err())
	}
	return 0, nil
}
