package usagespool

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"testing/synctest"

	"github.com/sunqirui1987/xhub/internal/iam"
)

// TestAdmissionWaitsForDurableSettlement 在临时磁盘暂停前台结算，以确定性调度验证等待、取消、提交失败、文件丢失和后到写入。
// 只允许已确认的本批通过。失败必须归还普通槽且不妨碍恢复，结束时关闭队列并清理测试卷。
func TestAdmissionWaitsForDurableSettlement(t *testing.T) {
	for _, mode := range []string{"confirmed", "failed", "missing", "canceled", "later"} {
		t.Run(mode, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := openSpool(t, Config{})
				limit, _, _ := s.Limits()
				record := spoolRecord("foreground")
				started, resume := make(chan struct{}), make(chan struct{})
				foreground := make(chan error, 1)
				go func() {
					_, err := s.Settle(record, func() error {
						close(started)
						<-resume
						if mode == "failed" {
							return ErrUnavailable
						}
						return nil
					})
					foreground <- err
				}()
				<-started
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				admitted := make(chan error, 1)
				go func() {
					count, err := s.ReserveForAdmission(ctx, "incoming", limit)
					if count != 0 {
						t.Errorf("完整前台批次被交给重放，待结数=%d", count)
					}
					admitted <- err
				}()
				synctest.Wait()
				if len(admitted) != 0 || s.replaying != nil {
					t.Error("确认前提前准入或启动了重复扫描")
				}
				switch mode {
				case "missing":
					if err := os.Remove(filepath.Join(s.config.Dir, basename(record.RequestID))); err != nil {
						t.Error(err)
					}
				case "canceled":
					cancel()
					synctest.Wait()
					if len(admitted) != 1 {
						t.Error("取消后还在等其他请求结算")
					}
				case "later":
					if err := s.Put(spoolRecord("later")); err != nil {
						t.Error(err)
					}
				}
				close(resume)
				result := <-admitted
				err := <-foreground
				if mode == "failed" {
					if !errors.Is(err, ErrUnavailable) {
						t.Errorf("前台未返回数据库错误: %v", err)
					}
				} else if err != nil {
					t.Fatalf("前台确认出错: %v", err)
				}
				success := mode == "confirmed" || mode == "later"
				if success && result != nil {
					t.Errorf("已完成耐久确认的准入失败: %v", result)
				}
				if !success && (!errors.Is(result, ErrPending) || !errors.Is(result, ErrBacklogRead)) {
					t.Errorf("未确认或取消时准入未拒绝: %v", result)
				}
				if mode == "canceled" && !errors.Is(result, context.Canceled) {
					t.Errorf("取消原因未保留: %v", result)
				}
				if s.reserved["incoming"] != success {
					t.Errorf("普通预留与准入结果不一致，预留=%v", s.reserved)
				}
				s.Release("incoming")
				var recovered []string
				_, err = s.ReplayForAdmission(t.Context(), 10, func(_ context.Context, r iam.UsageRecord) error {
					recovered = append(recovered, r.RequestID)
					return nil
				})
				if err != nil {
					t.Fatal(err)
				}
				want := "[]"
				if mode == "failed" {
					want = "[foreground]"
				}
				if mode == "later" {
					want = "[later]"
				}
				if fmt.Sprint(recovered) != want {
					t.Fatalf("剩余证据被误删或重复提交: 得到 %v，期望 %s", recovered, want)
				}
			})
		})
	}
}

// TestAdmissionScanFallback 在私有卷混合前台与历史账单，并模拟同名确认和批次边界。
// 验证任意不能直接确认的证据都要求完整重放，零容量禁止预留。临时文件和句柄由用例回收。
func TestAdmissionScanFallback(t *testing.T) {
	s := openSpool(t, Config{})
	limit, _, _ := s.Limits()
	if _, err := s.ReserveForAdmission(t.Context(), "denied", 0); !errors.Is(err, ErrFull) {
		t.Fatalf("零上限被忽略: %v", err)
	}
	if n, err := s.ReserveForAdmission(t.Context(), "empty", limit); n != 0 || err != nil {
		t.Fatalf("空目录准入异常: n=%d err=%v", n, err)
	}
	s.Release("empty")
	r := spoolRecord("first")
	if err := s.Put(r); err != nil {
		t.Fatal(err)
	}
	owner := &foregroundSettlement{done: make(chan struct{})}
	name := basename(r.RequestID)
	s.settling.Store(name, owner)
	defer s.settling.Delete(name)
	requireReplay := func(want int) {
		t.Helper()
		ctx, cancel := context.WithCancel(t.Context())
		cancel()
		n, err := s.ReserveForAdmission(ctx, "incoming", limit)
		if n != want || err != nil {
			t.Fatalf("无法逐笔确认时应完整重放: n=%d want=%d err=%v", n, want, err)
		}
		s.Release("incoming")
	}
	owner.confirmed.Store(true)
	requireReplay(1)
	owner.confirmed.Store(false)
	s.replaying = &replayBatch{}
	requireReplay(1)
	s.replaying = nil
	s.retry[name] = replayFailure{cause: ErrUnavailable}
	requireReplay(1)
	delete(s.retry, name)
	if err := s.Put(spoolRecord("unowned")); err != nil {
		t.Fatal(err)
	}
	requireReplay(2)
	info, err := s.root.Stat(name)
	if err != nil {
		t.Fatal(err)
	}
	var scan reservationScan
	for i := 1; i <= MaxGroupSize+1; i++ {
		s.observeSettlementLocked(&scan, i, info)
	}
	if len(scan.owners) != MaxGroupSize {
		t.Errorf("等待句柄超过上限或提前放弃: %d", len(scan.owners))
	}
}
