package usagespool

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/sunqirui1987/xhub/internal/iam"
)

// spoolRecord 创建带预占/冻结费率/正文的完整用量夹具，参数id唯一标识；不读取真实用户或外部凭据。
func spoolRecord(id string) iam.UsageRecord {
	return iam.UsageRecord{RequestID: id, BudgetReservationID: "hold-" + id, TS: time.Unix(100, 123).UTC(), EndedAt: time.Unix(101, 123).UTC(), Model: "test", UserID: "test-user", Cost: .0123, PromptTokens: 12, CompletionTokens: 3, RequestBody: `{"input":"Synthetic request"}`, ResponseBody: `{"output":"Synthetic reply"}`, PriceSnapshot: `{"frozen":true}`}
}

// openSpool 创建临时独占队列并注册关闭清理；参数t用于失败定位，config覆盖默认目录/容量，不产生持久外部数据。
func openSpool(t *testing.T, config Config) *Spool {
	t.Helper()
	if config.Dir == "" {
		config.Dir = filepath.Join(t.TempDir(), "spool")
	}
	s, err := Open(config)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

// TestSpoolRestartAndIdempotence 验证完整快照在关闭重开后恢复，重复Put/Replay不重复提交，权限严格0700/0600。
// 前置临时磁盘，检查reservation/价格/时间/正文逐字段相等及确认后清空；测试结束关闭目录并自动删除。
func TestSpoolRestartAndIdempotence(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "spool")
	s := openSpool(t, Config{Dir: dir})
	record := spoolRecord("../not-a-path")
	if err := s.Reserve(record.RequestID); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := s.Put(record); err != nil {
			t.Fatal(err)
		}
	}
	info, err := os.Stat(dir)
	if err != nil || info.Mode().Perm() != 0700 {
		t.Fatal("目录权限不是0700")
	}
	info, err = os.Stat(filepath.Join(dir, basename(record.RequestID)))
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("快照权限不是0600")
	}
	if err = s.Close(); err != nil {
		t.Fatal(err)
	}
	s = openSpool(t, Config{Dir: dir})
	committed := 0
	commit := func(_ context.Context, got iam.UsageRecord) error {
		committed++
		if !reflect.DeepEqual(got, record) {
			t.Fatalf("恢复载荷丢字段: %+v", got)
		}
		return nil
	}
	for range 2 {
		if _, err = s.Replay(t.Context(), 100, commit); err != nil {
			t.Fatal(err)
		}
	}
	status, err := s.Status()
	if err != nil || status.Pending != 0 || committed != 1 {
		t.Fatalf("重复恢复或残留: %+v commits=%d err=%v", status, committed, err)
	}
}

// TestSpoolDeliveryMarkerRecovery 验证在途零费用标记不会被后台提前重放，进程退出后可安全恢复。
// 使用独占临时目录，覆盖终态原子替换和未确认退出；测试结束关闭并删除文件。
func TestSpoolDeliveryMarkerRecovery(t *testing.T) {
	for _, confirmed := range []bool{false, true} {
		t.Run(fmt.Sprintf("confirmed=%v", confirmed), func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "spool")
			s := openSpool(t, Config{Dir: dir})
			final := spoolRecord("delivery")
			final.Status, final.HTTPStatus = "success", 200
			final.DeliveryPending, final.DeliverySpoolOnly = true, true
			marker, err := iam.UnconfirmedDelivery(final)
			if err != nil {
				t.Fatal(err)
			}
			marker.DeliveryUnconfirmed = true
			if err := s.BeginDelivery(marker); err != nil {
				t.Fatal(err)
			}
			if status, err := s.Status(); err != nil || status.Pending != 1 || status.Replayable != 0 {
				t.Fatalf("在途标记应占容量但不触发准入重放: %+v %v", status, err)
			}
			calls := 0
			if _, err := s.Replay(t.Context(), 10, func(context.Context, iam.UsageRecord) error { calls++; return nil }); err != nil || calls != 0 {
				t.Fatalf("在途标记被提前恢复: calls=%d err=%v", calls, err)
			}
			if confirmed {
				wrong := final
				wrong.UserID = "other-user"
				if err := s.CompleteDelivery(wrong); !errors.Is(err, ErrConflict) {
					t.Fatalf("不同归属不应覆盖标记: %v", err)
				}
				invalid := final
				invalid.Status = "error"
				if err := s.CompleteDelivery(invalid); err == nil {
					t.Fatal("失败终态不应带非零费用")
				}
				if err := s.CompleteDelivery(final); err != nil {
					t.Fatal(err)
				}
				if status, err := s.Status(); err != nil || status.Pending != 1 || status.Replayable != 1 {
					t.Fatalf("最终快照应可重放且继续占容量: %+v %v", status, err)
				}
			}
			if err := s.Close(); err != nil {
				t.Fatal(err)
			}
			s = openSpool(t, Config{Dir: dir})
			if status, err := s.Status(); err != nil || status.Replayable != 1 {
				t.Fatalf("重启后未知标记也应可恢复: %+v %v", status, err)
			}
			if _, err := s.Replay(t.Context(), 10, func(_ context.Context, got iam.UsageRecord) error {
				calls++
				if confirmed && (got.Cost != final.Cost || got.DeliveryUnconfirmed) {
					t.Fatalf("已确认快照错误: %+v", got)
				}
				if !confirmed && (got.Cost != 0 || got.Status != "error" || !got.DeliveryUnconfirmed || got.RequestBody != "" || got.ResponseBody != "") {
					t.Fatalf("未知结果快照错误: %+v", got)
				}
				return nil
			}); err != nil || calls != 1 {
				t.Fatalf("重启恢复失败: calls=%d err=%v", calls, err)
			}
		})
	}
}

// TestSpoolDeliveryInterruptedRename 验证确认终态已经完整写盘但尚未替换标记时，重启能恢复已确认终态。
// 前置独占临时目录，通过完整临时文件模拟 rename 前退出；不访问用户目录并自动清理。
func TestSpoolDeliveryInterruptedRename(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "spool")
	s := openSpool(t, Config{Dir: dir})
	final := spoolRecord("delivery-rename")
	final.Status, final.HTTPStatus = "success", 200
	final.DeliveryPending, final.DeliverySpoolOnly = true, true
	marker, err := iam.UnconfirmedDelivery(final)
	if err != nil {
		t.Fatal(err)
	}
	marker.DeliveryUnconfirmed = true
	if err := s.BeginDelivery(marker); err != nil {
		t.Fatal(err)
	}
	raw, err := encode(final)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".pending-interrupted.tmp"), raw, 0600); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = openSpool(t, Config{Dir: dir})
	status, err := s.Status()
	if err != nil || status.Quarantined != 0 {
		t.Fatalf("已确认的临时文件被隔离: status=%+v err=%v", status, err)
	}
	count := 0
	_, err = s.Replay(t.Context(), 10, func(_ context.Context, got iam.UsageRecord) error {
		count++
		if got.Cost != final.Cost || got.DeliveryUnconfirmed {
			t.Fatalf("终态恢复错误: %+v", got)
		}
		return nil
	})
	if err != nil || count != 1 {
		t.Fatalf("未恢复唯一终态: count=%d err=%v", count, err)
	}
}

// TestDiscardUnconfirmedDelivery 验证其他持久队列确认后只能清除同一归属的未确认磁盘标记。
// 使用独占临时目录，覆盖不同归属、重复清理及已有终态，测试结束自动删除目录。
func TestDiscardUnconfirmedDelivery(t *testing.T) {
	s := openSpool(t, Config{})
	final := spoolRecord("delivery-cleanup")
	final.Status, final.HTTPStatus, final.DeliveryPending, final.DeliverySpoolOnly = "success", 200, true, true
	marker, err := iam.UnconfirmedDelivery(final)
	if err != nil {
		t.Fatal(err)
	}
	marker.DeliveryUnconfirmed = true
	if err := s.BeginDelivery(marker); err != nil {
		t.Fatal(err)
	}
	wrong := final
	wrong.UserID = "other"
	if err := s.DiscardUnconfirmedDelivery(wrong); !errors.Is(err, ErrConflict) {
		t.Fatalf("不能清除其他归属: %v", err)
	}
	if err := s.DiscardUnconfirmedDelivery(final); err != nil {
		t.Fatal(err)
	}
	if err := s.DiscardUnconfirmedDelivery(final); err != nil {
		t.Fatal(err)
	}
	if status, err := s.Status(); err != nil || status.Pending != 0 {
		t.Fatalf("标记未清理: %+v %v", status, err)
	}
	final.RequestID = "delivery-cleanup-confirmed"
	marker, err = iam.UnconfirmedDelivery(final)
	if err != nil {
		t.Fatal(err)
	}
	marker.DeliveryUnconfirmed = true
	if err := s.BeginDelivery(marker); err != nil {
		t.Fatal(err)
	}
	if err := s.CompleteDelivery(final); err != nil {
		t.Fatal(err)
	}
	changed := final
	changed.Cost += 1
	if err := s.DiscardUnconfirmedDelivery(changed); !errors.Is(err, ErrConflict) {
		t.Fatal("不同终态不能被确认删除")
	}
	if err := s.DiscardUnconfirmedDelivery(final); err != nil {
		t.Fatal(err)
	}
}

// TestDeliveryReservationPersists 验证未确认响应持续占有账单容量，直到终态落盘才允许其他请求使用。
// 使用有限容量临时队列；模拟执行器释放、并发准入与终态确认，测试后自动清理磁盘。
func TestDeliveryReservationPersists(t *testing.T) {
	s := openSpool(t, Config{MaxEntries: 4, MaxBytes: 8192, MaxRecordBytes: 4096})
	final := spoolRecord("delivery-capacity")
	final.Status, final.HTTPStatus, final.DeliveryPending, final.DeliverySpoolOnly = "success", 200, true, true
	if err := s.Reserve(final.RequestID); err != nil {
		t.Fatal(err)
	}
	marker, err := iam.UnconfirmedDelivery(final)
	if err != nil {
		t.Fatal(err)
	}
	marker.DeliveryUnconfirmed = true
	if err := s.BeginDelivery(marker); err != nil {
		t.Fatal(err)
	}
	// 即使卷权限已改变，同标识重试也必须保留已经开始交付的终态空间。
	defer os.Chmod(s.config.Dir, 0700)
	if err := os.Chmod(s.config.Dir, 0500); err != nil {
		t.Fatal(err)
	}
	if err := s.ReserveForAttempt(final.RequestID); err != nil {
		t.Fatalf("重试破坏了交付中的预留: %v", err)
	}
	if err := os.Chmod(s.config.Dir, 0700); err != nil {
		t.Fatal(err)
	}
	s.Release(final.RequestID)
	status, err := s.Status()
	if err != nil || status.Reserved != 1 {
		t.Fatalf("未确认时提前释放容量: %+v %v", status, err)
	}
	if err := s.Reserve("other"); !errors.Is(err, ErrFull) {
		t.Fatalf("并发占用未受保护: %v", err)
	}
	if err := s.CompleteDelivery(final); err != nil {
		t.Fatal(err)
	}
	status, err = s.Status()
	if err != nil || status.Reserved != 0 {
		t.Fatalf("终态后未释放容量: %+v %v", status, err)
	}
	if err := s.Reserve("other"); err != nil {
		t.Fatalf("释放后仍不能准入: %v", err)
	}
}

// TestSpoolConcurrentAdmission 验证在途请求按最大记录尺寸保守预留，多个并发准入不会超过容量。
// 前置仅容纳两个最大记录的临时队列，32个并发申请只允许两个；释放后可复用，无外部资源。
func TestSpoolConcurrentAdmission(t *testing.T) {
	s := openSpool(t, Config{MaxEntries: 2, MaxBytes: 8192, MaxRecordBytes: 4096})
	var accepted atomic.Int64
	var wg sync.WaitGroup
	for i := range 32 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if s.Reserve(string(rune('a'+i))) == nil {
				accepted.Add(1)
			}
		}()
	}
	wg.Wait()
	if accepted.Load() != 2 {
		t.Fatalf("并发容量失守: %d", accepted.Load())
	}
	s.mu.Lock()
	for id := range s.reserved {
		delete(s.reserved, id)
	}
	s.mu.Unlock()
	if err := s.Reserve("next"); err != nil {
		t.Fatal("释放后不能复用", err)
	}
	if err := s.Reserve("next"); err != nil {
		t.Fatal("重复准入多占容量", err)
	}
	status, _ := s.Status()
	if status.Reserved != 1 || status.ReservedBytes != 4096 {
		t.Fatalf("重复预留: %+v", status)
	}
}

// TestSpoolSafeDirectoryAndLock 验证拒绝共享目录、最终目录符号链接和错误应用目录，不移动/更改用户文件。
// 前置临时文件系统，检查进程锁及数据完整性；全部句柄与路径由测试清理。
func TestSpoolSafeDirectoryAndLock(t *testing.T) {
	s := openSpool(t, Config{})
	if second, err := Open(s.config); err == nil {
		second.Close()
		t.Fatal("两个实例持有同一spool")
	}
	base := t.TempDir()
	target := filepath.Join(base, "real")
	if err := os.Mkdir(target, 0700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(base, "link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if other, err := Open(Config{Dir: link}); err == nil {
		other.Close()
		t.Fatal("接受符号链接目录")
	}
	unrelated := filepath.Join(base, "unrelated")
	os.Mkdir(unrelated, 0755)
	os.WriteFile(filepath.Join(unrelated, "user.txt"), []byte("keep"), 0644)
	if other, err := Open(Config{Dir: unrelated}); err == nil {
		other.Close()
		t.Fatal("接受非专用目录")
	}
	content, err := os.ReadFile(filepath.Join(unrelated, "user.txt"))
	if err != nil || string(content) != "keep" {
		t.Fatal("修改其他目录用户文件")
	}
	info, _ := os.Stat(unrelated)
	if info.Mode().Perm() != 0755 {
		t.Fatal("改变其他目录权限")
	}
}

// TestSpoolRecoveryAndCorruption 验证完整临时记录恢复、坏校验/版本/身份/符号链接隔离，坏证据阻止新付费准入。
// 前置为模拟崩溃遗留文件，任何情况不读取外部链接目标；有效记录仍可恢复，临时目录自动清理。
func TestSpoolRecoveryAndCorruption(t *testing.T) {
	for _, mode := range []string{"temporary", "checksum", "version", "identity", "symlink"} {
		t.Run(mode, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "spool")
			s := openSpool(t, Config{Dir: dir})
			record := spoolRecord("recover")
			raw, _ := encode(record)
			s.Close()
			name := basename(record.RequestID)
			switch mode {
			case "temporary":
				name = ".pending-crashed.tmp"
			case "checksum":
				raw = append(raw[:len(raw)-1], []byte(`,"checksum":"wrong"}`)...)
			case "version":
				var value map[string]any
				json.Unmarshal(raw, &value)
				value["version"] = 99
				raw, _ = json.Marshal(value)
			case "identity":
				name = basename("other")
			}
			if mode == "symlink" {
				outside := filepath.Join(t.TempDir(), "private")
				os.WriteFile(outside, []byte("do not read"), 0600)
				if err := os.Symlink(outside, filepath.Join(dir, name)); err != nil {
					t.Fatal(err)
				}
			} else if err := os.WriteFile(filepath.Join(dir, name), raw, 0600); err != nil {
				t.Fatal(err)
			}
			s = openSpool(t, Config{Dir: dir})
			status, _ := s.Status()
			if mode == "temporary" {
				if status.Pending != 1 || status.Quarantined != 0 {
					t.Fatalf("完整临时记录没有恢复: %+v", status)
				}
			} else {
				if status.Quarantined != 1 {
					t.Fatalf("坏记录未隔离: %+v", status)
				}
				if !errors.Is(s.Reserve("next"), ErrCorrupt) {
					t.Fatal("坏账单证据未阻止准入")
				}
			}
		})
	}
}

// TestSpoolReplayAfterConcurrentRemoval 在第一笔账单提交时处理同一批次的第二笔，稳定复现列目录后的竞争窗口。
// 两种已确认清理都只提交剩余账单，未经确认的文件消失必须报错；每个子用例独占临时目录并自动关闭、清理。
func TestSpoolReplayAfterConcurrentRemoval(t *testing.T) {
	for _, removal := range []string{"acknowledge", "discard-settled-delivery", "unexpected-loss"} {
		t.Run(removal, func(t *testing.T) {
			s := openSpool(t, Config{})
			records := []iam.UsageRecord{spoolRecord("first"), spoolRecord("second")}
			for _, record := range records {
				if err := s.Put(record); err != nil {
					t.Fatal(err)
				}
			}

			calls := 0
			count, err := s.Replay(t.Context(), 2, func(_ context.Context, current iam.UsageRecord) error {
				calls++
				other := records[0]
				if current.RequestID == other.RequestID {
					other = records[1]
				}
				// 不依赖文件系统的枚举顺序。两份文件均已列入本轮，而下一份尚未读取。
				switch removal {
				case "acknowledge":
					return s.Acknowledge(other)
				case "discard-settled-delivery":
					return s.DiscardUnconfirmedDelivery(other)
				default:
					return os.Remove(filepath.Join(s.config.Dir, basename(other.RequestID)))
				}
			})
			if count != 1 || calls != 1 {
				t.Fatalf("已处理的候选不能再次提交: count=%d callbacks=%d", count, calls)
			}
			if removal == "unexpected-loss" {
				if !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("未经确认的文件消失必须返回读取错误: %v", err)
				}
			} else if err != nil {
				t.Fatalf("已确认入账的文件被误报为存储故障: %v", err)
			}
		})
	}
}

// TestSpoolFailureRetentionAndBackoff 验证数据库冲突保留原文且不阻塞其他有效记录，重复Flush不会忙重试同一失败。
// 前置两份快照，提交器模拟一份冲突一份成功；只确认成功记录，测试关闭并删除目录。
func TestSpoolFailureRetentionAndBackoff(t *testing.T) {
	s := openSpool(t, Config{})
	for _, id := range []string{"bad", "good"} {
		if err := s.Put(spoolRecord(id)); err != nil {
			t.Fatal(err)
		}
	}
	attempts := map[string]int{}
	commit := func(_ context.Context, r iam.UsageRecord) error {
		attempts[r.RequestID]++
		if r.RequestID == "bad" {
			return iam.ErrConflict
		}
		return nil
	}
	n, err := s.Replay(t.Context(), 10, commit)
	if n != 1 || err == nil {
		t.Fatalf("失败阻塞其他账单: %d %v", n, err)
	}
	n, err = s.Replay(t.Context(), 10, commit)
	if n != 0 || err != nil || attempts["bad"] != 1 {
		t.Fatalf("失败忙重试: %d %v %+v", n, err, attempts)
	}
	status, _ := s.Status()
	if status.Pending != 1 {
		t.Fatal("失败记录被删除")
	}
}

// TestSpoolLimitsPermissionsAndConflict 验证超大/非法记录拒绝、不安全目录权限拒绝、重复身份不同内容保留冲突证据。
// 前置临时磁盘和合成请求，不截断正文或覆盖先前快照；测试清理全部路径。
func TestSpoolLimitsPermissionsAndConflict(t *testing.T) {
	s := openSpool(t, Config{MaxBytes: 8192, MaxRecordBytes: 4096, MaxEntries: 4})
	record := spoolRecord("same")
	if err := s.Put(record); err != nil {
		t.Fatal(err)
	}
	changed := record
	changed.Cost = .99
	if !errors.Is(s.Put(changed), ErrConflict) {
		t.Fatal("相同身份不同费用被覆盖")
	}
	status, _ := s.Status()
	if status.Pending != 1 || status.Quarantined != 1 {
		t.Fatalf("冲突证据未保留: %+v", status)
	}
	if err := s.Acknowledge(changed); !errors.Is(err, ErrConflict) {
		t.Fatal("错误快照确认删除原账单")
	}
	oversized := spoolRecord("oversized")
	oversized.RequestBody = strings.Repeat("x", 5000)
	if !errors.Is(s.Put(oversized), ErrFull) {
		t.Fatal("超大正文被截断/接受")
	}
	if err := s.Put(iam.UsageRecord{}); err == nil {
		t.Fatal("空记录被接受")
	}
	clean := openSpool(t, Config{})
	os.Chmod(clean.config.Dir, 0500)
	if err := clean.Reserve("denied"); err == nil {
		t.Fatal("只读目录准入未拒绝")
	}
	os.Chmod(clean.config.Dir, 0700)
}

// TestDeliveryMarkerRejectsInvalidAndCorruptTransitions 验证无效终态或损坏标记不会被静默覆盖、清除或重复结算。
// 使用独占临时磁盘队列，依次模拟非法状态、重复在途和文件损坏；修复后严格确认并清理，临时目录自动删除。
func TestDeliveryMarkerRejectsInvalidAndCorruptTransitions(t *testing.T) {
	s := openSpool(t, Config{})
	final := spoolRecord("transition-check")
	final.Status, final.HTTPStatus, final.DeliveryPending, final.DeliverySpoolOnly = "success", 200, true, true
	marker, err := iam.UnconfirmedDelivery(final)
	if err != nil {
		t.Fatal(err)
	}
	marker.DeliveryUnconfirmed = true
	if err := s.CompleteDelivery(final); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("缺少在途标记不能确认: %v", err)
	}
	invalid := marker
	invalid.RequestBody = "private"
	if err := s.BeginDelivery(invalid); err == nil {
		t.Fatal("未确认标记不能包含请求正文")
	}
	if err := s.BeginDelivery(marker); err != nil {
		t.Fatal(err)
	}
	if err := s.BeginDelivery(marker); !errors.Is(err, ErrConflict) {
		t.Fatalf("重复在途标记必须冲突: %v", err)
	}
	invalid = final
	invalid.DeliveryUnconfirmed = true
	if err := s.CompleteDelivery(invalid); err == nil {
		t.Fatal("未确认结果不能作为最终账单")
	}
	name := filepath.Join(s.config.Dir, basename(marker.RequestID))
	raw, err := os.ReadFile(name)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(name, []byte("corrupt"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := s.CompleteDelivery(final); err == nil {
		t.Fatal("损坏的标记不能被终态覆盖")
	}
	if err := s.DiscardUnconfirmedDelivery(final); err == nil {
		t.Fatal("损坏的标记不能被确认删除")
	}
	if err := os.WriteFile(name, raw, 0600); err != nil {
		t.Fatal(err)
	}
	if err := s.CompleteDelivery(final); err != nil {
		t.Fatalf("修复标记后应能确认: %v", err)
	}
	if err := s.DiscardUnconfirmedDelivery(final); err != nil {
		t.Fatalf("正确终态应能清理: %v", err)
	}
	if status, err := s.Status(); err != nil || status.Pending != 0 {
		t.Fatalf("确认后仍有残留: status=%+v err=%v", status, err)
	}
}

// replayWaitContext 让测试获知等待者已经进入 Replay 的可取消等待，无需用睡眠推断调度顺序。
type replayWaitContext struct {
	context.Context
	entered chan struct{}
	steps   chan struct{}
	once    sync.Once
}

// Done 返回原上下文的取消通知；首次监听时通知测试线程，渠道仅用于该测试实例。
func (c *replayWaitContext) Done() <-chan struct{} {
	c.once.Do(func() { close(c.entered) })
	if c.steps != nil {
		c.steps <- struct{}{}
	}
	return c.Context.Done()
}

// TestReplaySharesOnlyCoveredWork 用阻塞提交器模拟前后台同轮恢复，验证每份只提交一次、
// 新发布的文件能被等待者观察，取消不影响持有者，失败原样返回；独占临时目录自动关闭清理。
func TestReplaySharesOnlyCoveredWork(t *testing.T) {
	for _, mode := range []string{"same", "new-record", "bounded-batch", "cancel", "failure", "failure-with-new-record", "panic"} {
		t.Run(mode, func(t *testing.T) {
			s := openSpool(t, Config{})
			if err := s.Put(spoolRecord("one")); err != nil {
				t.Fatal(err)
			}
			if mode == "bounded-batch" {
				if err := s.Put(spoolRecord("two")); err != nil {
					t.Fatal(err)
				}
			}
			started, resume := make(chan struct{}), make(chan struct{})
			persistErr := errors.New("fixture could not commit")
			first := make(chan error, 1)
			go func() {
				if mode == "panic" {
					defer func() {
						if recover() == persistErr {
							first <- persistErr
						}
					}()
				}
				limit := 8
				if mode == "bounded-batch" {
					limit = 1
				}
				_, err := s.Replay(t.Context(), limit, func(context.Context, iam.UsageRecord) error {
					close(started)
					<-resume
					if mode == "panic" {
						panic(persistErr)
					}
					if mode == "failure" || mode == "failure-with-new-record" {
						return persistErr
					}
					return nil
				})
				first <- err
			}()
			<-started
			if mode == "new-record" || mode == "failure-with-new-record" {
				if err := s.Put(spoolRecord("new")); err != nil {
					close(resume)
					t.Fatal(err)
				}
			}
			base, cancel := context.WithCancel(t.Context())
			defer cancel()
			w := &replayWaitContext{Context: base, entered: make(chan struct{})}
			type result struct {
				n   int
				err error
			}
			follower := make(chan result, 1)
			var commits atomic.Int32
			go func() {
				n, err := s.Replay(w, 8, func(context.Context, iam.UsageRecord) error { commits.Add(1); return nil })
				follower <- result{n, err}
			}()
			<-w.entered
			if mode == "cancel" {
				cancel()
				if got := <-follower; got.n != 0 || !errors.Is(got.err, context.Canceled) {
					t.Errorf("取消的等待者未退出: %+v", got)
				}
			}
			close(resume)
			err := <-first
			if mode == "panic" {
				got := <-follower
				if err != persistErr || !errors.Is(got.err, ErrUnavailable) {
					t.Fatalf("提交异常未唤醒等待者: %v %+v", err, got)
				}
				n, err := s.Replay(t.Context(), 1, func(context.Context, iam.UsageRecord) error { return nil })
				if err != nil || n != 1 {
					t.Fatalf("异常后的快照未可重放: %d %v", n, err)
				}
				return
			}
			if mode == "failure" || mode == "failure-with-new-record" {
				got := <-follower
				if !errors.Is(err, persistErr) || !errors.Is(got.err, persistErr) || commits.Load() != 0 {
					t.Fatalf("等待者未共享失败: %v %+v", err, got)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if mode == "cancel" {
				return
			}
			want := 0
			if mode == "new-record" || mode == "bounded-batch" {
				want = 1
			}
			if got := <-follower; got.err != nil || got.n != want || int(commits.Load()) != want {
				t.Fatalf("等待者重复提交或遗漏新工作: %+v 写入=%d 期望=%d", got, commits.Load(), want)
			}
		})
	}
}

// TestReplayWaitDoesNotChaseFutureWrites 固定请求到达时的快照水位，控制两个并行批次的完成顺序，
// 验证后来持续到达的快照不会迫使旧请求等第三个批次或继承其失败；所有文件由临时目录清理。
func TestReplayWaitDoesNotChaseFutureWrites(t *testing.T) {
	s := openSpool(t, Config{})
	if err := s.Put(spoolRecord("admitted")); err != nil {
		t.Fatal(err)
	}
	first := &replayBatch{generation: 0, done: make(chan struct{})}
	second := &replayBatch{generation: s.generation, done: make(chan struct{})}
	third := &replayBatch{done: make(chan struct{}), err: errors.New("later batch failed")}
	s.replaying = first
	ctx := &replayWaitContext{Context: t.Context(), entered: make(chan struct{}), steps: make(chan struct{}, 3)}
	done := make(chan error, 1)
	go func() {
		_, err := s.Replay(ctx, 10, func(context.Context, iam.UsageRecord) error {
			return errors.New("waiter unexpectedly started a new batch")
		})
		done <- err
	}()
	<-ctx.steps
	if err := s.Put(spoolRecord("newer")); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	first.exhausted = true
	s.replaying = second
	close(first.done)
	s.mu.Unlock()
	<-ctx.steps
	s.mu.Lock()
	second.exhausted = true
	s.replaying = third
	close(third.done)
	close(second.done)
	s.mu.Unlock()
	if err := <-done; err != nil {
		t.Fatalf("当前请求误等待后来才发布的账单: %v", err)
	}
}

// awaitAdmissionTickets 等待指定数量的准入调用真实地进入临界区之前的取票阶段；
// 调用方暂持 mu 或阻塞探针。超时报告实际票数，不用固定睡眠猜测调度顺序。
func awaitAdmissionTickets(t *testing.T, s *Spool, want uint64) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for s.admissionTicket.Load() < want {
		if time.Now().After(deadline) {
			t.Fatalf("等待准入取票超时: 已进入 %d，期望 %d", s.admissionTicket.Load(), want)
		}
		runtime.Gosched()
	}
}

// TestSyncProbe 双向阻塞两个同步函数，验证它们同时开始、双方都返回后才结束，且保留每侧错误。
// 使用虚拟时间检查成功、单边失败和双边失败。只创建测试内的 goroutine 和通道，退出前全部收回。
func TestSyncProbe(t *testing.T) {
	fileErr := errors.New("file sync failed")
	dirErr := errors.New("directory sync failed")
	for _, tc := range []struct {
		name      string
		file, dir error
	}{
		{"success", nil, nil}, {"file", fileErr, nil}, {"directory", nil, dirErr}, {"both", fileErr, dirErr},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				fileReady, dirReady := make(chan struct{}), make(chan struct{})
				fileReturn, dirReturn := make(chan struct{}), make(chan struct{})
				result := make(chan error, 1)
				go func() {
					result <- syncProbe(
						func() error { close(fileReady); <-fileReturn; return tc.file },
						func() error { close(dirReady); <-dirReturn; return tc.dir },
					)
				}()
				synctest.Wait()
				select {
				case <-fileReady:
				default:
					t.Error("目录同步等待时，文件同步没有开始")
				}
				select {
				case <-dirReady:
				default:
					t.Error("文件同步等待时，目录同步没有开始")
				}
				// 分别让文件或目录先返回，防止第一项成功或失败就提前放行。
				first, second := fileReturn, dirReturn
				if tc.dir != nil {
					first, second = dirReturn, fileReturn
				}
				close(first)
				synctest.Wait()
				if len(result) != 0 {
					t.Error("另一项同步尚未结束时准入已返回")
				}
				close(second)
				err := <-result
				if (err == nil) != (tc.file == nil && tc.dir == nil) || errors.Is(err, fileErr) != (tc.file != nil) || errors.Is(err, dirErr) != (tc.dir != nil) {
					t.Fatalf("返回的探针错误与真实同步结果不符: %v", err)
				}
			})
		})
	}
}

// TestReserveForAttempt 用单槽临时队列验证首次准入先取票、普通重试重新核验磁盘，
// 以及重试失败后槽位可复用。夹具负责关闭队列、清理文件，并在失败时恢复目录权限。
func TestReserveForAttempt(t *testing.T) {
	s := openSpool(t, Config{MaxEntries: 1, MaxBytes: 4096, MaxRecordBytes: 4096})
	if err := s.ReserveForAttempt(""); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("空请求标识准入结果不符: %v", err)
	}
	result := make(chan error, 1)
	func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		go func() { result <- s.ReserveForAttempt("retry") }()
		awaitAdmissionTickets(t, s, 1)
	}()
	if err := <-result; err != nil {
		t.Fatalf("首次请求无法预留: %v", err)
	}
	if err := s.ReserveForAttempt("retry"); err != nil {
		t.Fatalf("单槽队列无法更新原请求的预留: %v", err)
	}
	if err := s.ReserveForAttempt("other"); !errors.Is(err, ErrFull) {
		t.Fatalf("已满队列仍允许另一个请求进入: %v", err)
	}
	defer os.Chmod(s.config.Dir, 0700)
	if err := os.Chmod(s.config.Dir, 0500); err != nil {
		t.Fatal(err)
	}
	if err := s.ReserveForAttempt("retry"); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("旧预留绕过了当前磁盘权限: %v", err)
	}
	if err := os.Chmod(s.config.Dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := s.ReserveForAttempt("other"); err != nil {
		t.Fatalf("重试失败仍占用唯一的预留槽: %v", err)
	}
}

// TestReserveOnlySharesOverlappingProbes 用真实磁盘探针及已取票的并发请求检查复用次数。
// 每笔仍独立检查字节、条数、权限、隔离区；失败探针后必须重试。临时目录、权限和预留由夹具回收。
func TestReserveOnlySharesOverlappingProbes(t *testing.T) {
	for _, tc := range []struct {
		name                    string
		config                  Config
		wantProbes, wantAllowed int
		wantErr                 error
	}{
		{"overlap", Config{}, 1, 4, nil},
		{"probe-failure", Config{}, 2, 3, ErrUnavailable},
		{"entry-cap", Config{MaxEntries: 2}, 1, 2, ErrFull},
		{"byte-cap", Config{MaxBytes: 8192, MaxRecordBytes: 4096}, 1, 2, ErrFull},
		{"directory-permissions", Config{}, 1, 1, ErrUnavailable},
		{"quarantine", Config{}, 1, 1, ErrCorrupt},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := openSpool(t, tc.config)
			defer os.Chmod(s.config.Dir, 0700)
			probes := 0
			probe := func(name string) error {
				probes++ // 探针由同一把目录锁串行执行。
				if tc.name == "probe-failure" && probes == 1 {
					return ErrUnavailable
				}
				if err := s.probeFile(name); err != nil {
					return err
				}
				if probes == 1 {
					switch tc.name {
					case "directory-permissions":
						return os.Chmod(s.config.Dir, 0500)
					case "quarantine":
						return os.WriteFile(filepath.Join(s.config.Dir, "quarantine", "corrupt"), []byte("fixture"), 0600)
					}
				}
				return nil
			}
			results := make(chan error, 4)
			func() {
				s.mu.Lock()
				defer s.mu.Unlock()
				for i := range 4 {
					go func() { results <- s.reserve(fmt.Sprintf("overlap-%d", i), false, probe, nil) }()
				}
				awaitAdmissionTickets(t, s, 4)
			}()
			allowed := 0
			for range 4 {
				err := <-results
				if err == nil {
					allowed++
					continue
				}
				if !errors.Is(err, tc.wantErr) {
					t.Errorf("准入拒绝类型错误: got=%v want=%v", err, tc.wantErr)
				}
			}
			if probes != tc.wantProbes || allowed != tc.wantAllowed || len(s.reserved) != allowed {
				t.Fatalf("探针或预留数量错误: probes=%d allowed=%d reserved=%d", probes, allowed, len(s.reserved))
			}
		})
	}
}

// TestReserveRequiresProbeStartedAfterArrival 让新请求在前一个探针已经开始、尚未完成时取票，
// 验证它要获得下一次真实探针；之后单独调用也要实测。独立队列自动关闭并清理。
func TestReserveRequiresProbeStartedAfterArrival(t *testing.T) {
	s := openSpool(t, Config{})
	started, allow := make(chan struct{}), make(chan struct{})
	var probes atomic.Int32
	first := make(chan error, 1)
	go func() {
		first <- s.reserve("earlier", false, func(name string) error {
			probes.Add(1)
			close(started)
			<-allow
			return s.probeFile(name)
		}, nil)
	}()
	<-started
	second := make(chan error, 1)
	probe := func(name string) error { probes.Add(1); return s.probeFile(name) }
	go func() { second <- s.reserve("during-probe", false, probe, nil) }()
	func() {
		defer close(allow)
		awaitAdmissionTickets(t, s, 2)
	}()
	if a, b := <-first, <-second; a != nil || b != nil || probes.Load() != 2 {
		t.Fatalf("探针开始后进入的请求复用了旧探针: first=%v second=%v probes=%d", a, b, probes.Load())
	}
	if err := s.reserve("later", false, probe, nil); err != nil || probes.Load() != 3 {
		t.Fatalf("空闲后单次调用未重新探测: err=%v probes=%d", err, probes.Load())
	}
}

// TestReserveForAttemptWithBacklog 验证准入看到的旧账与实际发布顺序一致，且在途交付标记不会当成可重放账单。
// 独占临时队列依次经历无旧账、已有账单、在途重试和结清四种状况；容量不足须拒绝且不能挪用已有预留。
// 本例的文件与在途预留均在结束时随队列关闭及临时目录删除。
func TestReserveForAttemptWithBacklog(t *testing.T) {
	s := openSpool(t, Config{MaxEntries: 4})
	active := spoolRecord("delivering")
	active.Status, active.HTTPStatus, active.DeliveryPending, active.DeliverySpoolOnly = "success", 200, true, true
	marker, err := iam.UnconfirmedDelivery(active)
	if err != nil {
		t.Fatal(err)
	}
	marker.DeliveryUnconfirmed = true
	if n, err := s.ReserveForAttemptWithBacklog(active.RequestID); err != nil || n != 0 {
		t.Fatalf("空队列准入: backlog=%d err=%v", n, err)
	}
	if err := s.BeginDelivery(marker); err != nil {
		t.Fatal(err)
	}
	owed := spoolRecord("owed")
	if err := s.Put(owed); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{active.RequestID, "next"} {
		if n, err := s.ReserveForAttemptWithBacklog(id); n != 1 || err != nil {
			t.Fatalf("预留 %s 时未准确区分旧账与交付标记: backlog=%d err=%v", id, n, err)
		}
	}
	if _, err := s.ReserveForAttemptWithBacklog("over-capacity"); !errors.Is(err, ErrFull) {
		t.Fatalf("读取待结数量的请求越过了容量门槛: %v", err)
	}
	if err := s.Acknowledge(owed); err != nil {
		t.Fatal(err)
	}
	if n, err := s.ReserveForAttemptWithBacklog("reopened"); err != nil || n != 0 {
		t.Fatalf("已结算旧账仍出现在新的准入快照中: backlog=%d err=%v", n, err)
	}
}

// TestQuietAttemptUsesSingleProbe 让独立请求进入尚未形成结算批次的队列，核对它只做一次锁内真实探针。
// 参数使用默认批大小和独占临时盘；后续有一笔普通在途请求时也走同一路径，预留和目录在测试结束时回收。
func TestQuietAttemptUsesSingleProbe(t *testing.T) {
	s := openSpool(t, Config{})
	for _, id := range []string{"first", "second"} {
		var names []string
		if err := s.reserve(id, true, func(name string) error {
			names = append(names, name)
			return s.probeFile(name)
		}, nil); err != nil {
			t.Fatalf("轻载请求 %s 的真实可写性检查失败: %v", id, err)
		}
		if len(names) != 1 || names[0] != "" {
			t.Fatalf("轻载请求 %s 多做了探针或切换了目录锁: %q", id, names)
		}
	}
}

// TestAttemptProbeAllowsConcurrentSettlement 在无初始锁争用时暂停新请求的实写探针，让旧账先完成确认。
// 每个子例随后改变容量、权限、隔离证据或账单状态，验证准入重新检查现场且故障后的探针不能复用。
// 测试仅使用独占临时目录，通过通道唤醒所有工作者，最后关闭队列并恢复目录权限。
func TestAttemptProbeAllowsConcurrentSettlement(t *testing.T) {
	for _, tc := range []struct {
		name string
		want error
	}{
		{"settled", nil}, {"late-bill", nil}, {"capacity", ErrFull}, {"permissions", ErrUnavailable},
		{"quarantine", ErrCorrupt}, {"intervening-fault", nil}, {"probe-failure", ErrUnavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := openSpool(t, Config{MaxEntries: 2, GroupSize: 1})
			t.Cleanup(func() { _ = os.Chmod(s.config.Dir, 0700) })
			old := spoolRecord("settling")
			if err := s.Put(old); err != nil {
				t.Fatalf("无法准备待确认账单: %v", err)
			}
			entered, release := make(chan struct{}), make(chan struct{})
			releaseProbe := sync.OnceFunc(func() { close(release) })
			defer releaseProbe()
			done := make(chan error, 1)
			var fallback atomic.Int32
			var scan reservationScan
			go func() {
				done <- s.reserve("incoming", true, func(name string) error {
					if name == s.probePath {
						close(entered)
						<-release
						if tc.name == "probe-failure" {
							return ErrUnavailable
						}
					} else {
						fallback.Add(1)
					}
					return s.probeFile(name)
				}, &scan)
			}()
			select {
			case <-entered:
			case <-time.After(3 * time.Second):
				t.Fatal("已达一批待结量的准入没有使用可与结算并行的探针")
			}
			settled := make(chan error, 1)
			go func() { settled <- s.Acknowledge(old) }()
			select {
			case err := <-settled:
				if err != nil {
					t.Fatalf("探针未结束时旧账确认失败: %v", err)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("新请求的磁盘同步阻塞了无关旧账确认")
			}
			switch tc.name {
			case "late-bill":
				if err := s.Put(spoolRecord("published-during-probe")); err != nil {
					t.Fatalf("无法在新请求探针期间发布真实旧账: %v", err)
				}
			case "capacity":
				for _, id := range []string{"other-1", "other-2"} {
					if err := s.Reserve(id); err != nil {
						t.Fatalf("无法在探针进行时占用剩余空间: %v", err)
					}
				}
			case "permissions":
				if err := os.Chmod(s.config.Dir, 0500); err != nil {
					t.Fatal(err)
				}
			case "quarantine":
				if err := os.WriteFile(filepath.Join(s.config.Dir, "quarantine", "evidence"), []byte("fixture"), 0600); err != nil {
					t.Fatal(err)
				}
			case "intervening-fault":
				if err := s.Put(old); err != nil {
					t.Fatal(err)
				}
				mismatch := old
				mismatch.Cost++
				if err := s.Acknowledge(mismatch); !errors.Is(err, ErrConflict) {
					t.Fatalf("冲突账单未使进行中的探针失效: %v", err)
				}
			}
			releaseProbe()
			err := <-done
			pending := scan.pending
			// 只读目录既可在真实写盘时返回 EACCES，也可在重新校验权限时返回队列错误。
			if !(tc.name == "permissions" && errors.Is(err, os.ErrPermission)) && !errors.Is(err, tc.want) {
				t.Fatalf("现场变化后的准入结果错误: got=%v want=%v", err, tc.want)
			}
			if got := s.reserved["incoming"]; got != (tc.want == nil) {
				t.Fatalf("准入结果与实际槽位不符: reserved=%v err=%v", got, err)
			}
			if tc.want == nil {
				wantPending := 0
				if tc.name == "late-bill" || tc.name == "intervening-fault" {
					wantPending = 1
				}
				if pending != wantPending {
					t.Fatalf("准入沿用了放锁前的待结账单数: got=%d want=%d", pending, wantPending)
				}
			}
			if tc.name == "intervening-fault" && fallback.Load() != 1 {
				t.Fatalf("中途故障之后必须重新验证可写性，补验次数=%d", fallback.Load())
			}
		})
	}
}

// TestSpoolErrorInvalidatesSharedProbe 在成功探针后制造一次真实确认冲突，再正常持久化一份新快照。
// 验证成功的其他写入无法清除故障后必须重新探针的要求；隔离文件及记录随临时目录回收。
func TestSpoolErrorInvalidatesSharedProbe(t *testing.T) {
	s := openSpool(t, Config{})
	original := spoolRecord("original")
	if err := s.Put(original); err != nil {
		t.Fatal(err)
	}
	if err := s.Reserve("earlier"); err != nil || s.probedThrough == 0 {
		t.Fatalf("缺少成功的实际探针: %v", err)
	}
	different := original
	different.Cost++
	if err := s.Acknowledge(different); !errors.Is(err, ErrConflict) {
		t.Fatalf("错误确认未被拒绝: %v", err)
	}
	if err := s.Put(spoolRecord("another")); err != nil {
		t.Fatal(err)
	}
	if s.probedThrough != 0 {
		t.Fatal("中途确认失败后仍可复用早先探针")
	}
	if err := s.Reserve("after-recovery"); err != nil || s.probedThrough == 0 {
		t.Fatalf("独立探针未能恢复: %v", err)
	}
}

// TestReplayFreezesOnlyEligibleSnapshots 在批处理内同时观察一份可重放账单与一份在途同步标记，
// 验证后来确认的终态只归下轮、损坏的在途文件仍被第一遍检查隔离；独占临时目录自动回收。
func TestReplayFreezesOnlyEligibleSnapshots(t *testing.T) {
	for _, mode := range []string{"publish-final", "still-unconfirmed", "corrupt-active"} {
		t.Run(mode, func(t *testing.T) {
			s := openSpool(t, Config{})
			ready := spoolRecord("ready")
			active := spoolRecord("active")
			active.Status, active.HTTPStatus = "success", 200
			active.DeliveryPending, active.DeliverySpoolOnly = true, true
			marker, err := iam.UnconfirmedDelivery(active)
			if err != nil {
				t.Fatal(err)
			}
			marker.DeliveryUnconfirmed = true
			if err := s.Put(ready); err != nil {
				t.Fatal(err)
			}
			if err := s.BeginDelivery(marker); err != nil {
				t.Fatal(err)
			}
			if mode == "corrupt-active" {
				if err := os.WriteFile(filepath.Join(s.config.Dir, basename(active.RequestID)), []byte("invalid"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			n, err := s.Replay(t.Context(), 10, func(_ context.Context, r iam.UsageRecord) error {
				if r.RequestID != ready.RequestID {
					return fmt.Errorf("初始批次错误接管 %s", r.RequestID)
				}
				s.mu.Lock()
				registered := s.replaying.pending[basename(active.RequestID)]
				s.mu.Unlock()
				if registered {
					return errors.New("在途请求被错误登记为本批终态")
				}
				if mode == "publish-final" {
					return s.CompleteDelivery(active)
				}
				return nil
			})
			if err != nil || n != 1 {
				t.Fatalf("原批次处理数或回放结果错误: %d %v", n, err)
			}
			status, err := s.Status()
			if err != nil {
				t.Fatal(err)
			}
			switch mode {
			case "publish-final":
				if status.Replayable != 1 {
					t.Fatalf("新终态未保留给下轮: %+v", status)
				}
				n, err = s.Replay(t.Context(), 10, func(_ context.Context, r iam.UsageRecord) error {
					if r.RequestID != active.RequestID || r.DeliveryUnconfirmed {
						return errors.New("未取得已发布的终态")
					}
					return nil
				})
				if n != 1 || err != nil {
					t.Fatalf("下一轮未恢复终态: %d %v", n, err)
				}
			case "still-unconfirmed":
				if status.Pending != 1 || status.Replayable != 0 {
					t.Fatalf("在途快照被提前清理或结算: %+v", status)
				}
			case "corrupt-active":
				if status.Quarantined != 1 || !errors.Is(s.Reserve("next"), ErrCorrupt) {
					t.Fatalf("损坏在途证据未隔离或准入未阻止: %+v", status)
				}
			}
		})
	}
}

// TestReplayDeadlineRequiresDurableAcknowledgement 在第一个回调内过期上下文并改变第二笔的状态，
// 验证完全确认的批次可结束，有存储失败、未结算、外部丢失或隔离时不能伪造成功。临时证据随测试清理。
func TestReplayDeadlineRequiresDurableAcknowledgement(t *testing.T) {
	for _, mode := range []string{"all-acknowledged", "pending", "commit-failure", "externally-removed", "quarantined"} {
		t.Run(mode, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := openSpool(t, Config{})
				a, b := spoolRecord("a"), spoolRecord("b")
				for _, r := range []iam.UsageRecord{a, b} {
					if err := s.Put(r); err != nil {
						t.Fatal(err)
					}
				}
				ctx, cancel := context.WithTimeout(t.Context(), time.Hour)
				defer cancel()
				calls := 0
				persistErr := errors.New("fixture storage commit failed")
				n, err := s.Replay(ctx, 10, func(_ context.Context, r iam.UsageRecord) error {
					calls++
					other := a
					if r.RequestID == a.RequestID {
						other = b
					}
					switch mode {
					case "all-acknowledged", "commit-failure":
						if err := s.Acknowledge(other); err != nil {
							return err
						}
					case "externally-removed":
						if err := os.Remove(filepath.Join(s.config.Dir, basename(other.RequestID))); err != nil {
							return err
						}
					case "quarantined":
						s.mu.Lock()
						err := s.quarantineLocked(basename(other.RequestID))
						s.mu.Unlock()
						if err != nil {
							return err
						}
					}
					<-ctx.Done()
					if mode == "commit-failure" {
						return persistErr
					}
					return nil
				})
				if calls != 1 {
					t.Fatalf("过期后仍然进行了额外回放: %d", calls)
				}
				switch mode {
				case "all-acknowledged":
					if n != 1 || err != nil {
						t.Fatalf("两笔均确认后错误报告超时: %d %v", n, err)
					}
				case "commit-failure":
					if n != 0 || !errors.Is(err, persistErr) {
						t.Fatalf("自身入账失败被忽略: %d %v", n, err)
					}
				default:
					if n != 1 || !errors.Is(err, context.DeadlineExceeded) {
						t.Fatalf("未确认、隔离或丢失的文件被当作已入账: %d %v", n, err)
					}
				}
			})
		})
	}
}

// TestReplayAdmissionAfterLeaderCancellation 使用虚拟时钟及同步通道固定领先回放的超时点。
// 只有完全属于该调用的超时可由等待者立即重做；混合持久化冲突须保留证据和退避。临时文件由夹具清理。
func TestReplayAdmissionAfterLeaderCancellation(t *testing.T) {
	for _, mixed := range []bool{false, true} {
		t.Run(fmt.Sprintf("conflict=%v", mixed), func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := openSpool(t, Config{})
				if err := s.Put(spoolRecord("leader")); err != nil {
					t.Fatal(err)
				}
				started, release := make(chan struct{}), make(chan struct{})
				ctx, cancel := context.WithTimeout(t.Context(), time.Minute)
				defer cancel()
				leader := make(chan error, 1)
				go func() {
					_, err := s.Replay(ctx, 5, func(context.Context, iam.UsageRecord) error {
						close(started)
						<-release
						cause := fmt.Errorf("fixture: %w", ctx.Err())
						if mixed {
							return errors.Join(cause, iam.ErrConflict)
						}
						return errors.Join(cause, ctx.Err())
					})
					leader <- err
				}()
				<-started
				waiter := &replayWaitContext{Context: t.Context(), entered: make(chan struct{})}
				follower := make(chan error, 1)
				var commits atomic.Int32
				commit := func(context.Context, iam.UsageRecord) error { commits.Add(1); return nil }
				go func() { _, err := s.ReplayForAdmission(waiter, 5, commit); follower <- err }()
				<-waiter.entered
				<-ctx.Done()
				close(release)
				if err := <-leader; !errors.Is(err, context.DeadlineExceeded) || errors.Is(err, iam.ErrConflict) != mixed {
					t.Fatalf("领先回放丢失原故障: %v", err)
				}
				err := <-follower
				if !mixed {
					if err != nil || commits.Load() != 1 {
						t.Fatalf("超时污染健康后继: 结算=%d err=%v", commits.Load(), err)
					}
					return
				}
				if !errors.Is(err, iam.ErrConflict) || commits.Load() != 0 {
					t.Fatalf("跟随准入越过真实冲突: 结算=%d err=%v", commits.Load(), err)
				}

				// 后台可以跳过失败项并提交新账单；同时等待它的准入调用不能把后台成功当作全部结清。
				if err := s.Put(spoolRecord("good")); err != nil {
					t.Fatal(err)
				}
				started, release = make(chan struct{}), make(chan struct{})
				go func() {
					_, err := s.Replay(t.Context(), 5, func(_ context.Context, r iam.UsageRecord) error {
						if r.RequestID != "good" {
							return errors.New("退避期内重试了失败文件")
						}
						close(started)
						<-release
						return nil
					})
					leader <- err
				}()
				<-started
				waiter = &replayWaitContext{Context: t.Context(), entered: make(chan struct{})}
				go func() { _, err := s.ReplayForAdmission(waiter, 5, commit); follower <- err }()
				<-waiter.entered
				close(release)
				if err := <-leader; err != nil {
					t.Fatalf("后台未能恢复其余账单: %v", err)
				}
				if err := <-follower; !errors.Is(err, iam.ErrConflict) {
					t.Fatalf("后台退避导致同时准入放行: %v", err)
				}
				if n, err := s.ReplayForAdmission(t.Context(), 5, commit); n != 0 || !errors.Is(err, iam.ErrConflict) || commits.Load() != 0 {
					t.Fatalf("独立新准入越过退避证据: n=%d 结算=%d err=%v", n, commits.Load(), err)
				}
				time.Sleep(31 * time.Second)
				if n, err := s.ReplayForAdmission(t.Context(), 5, commit); n != 1 || err != nil || commits.Load() != 1 {
					t.Fatalf("退避结束后未能恢复: n=%d 结算=%d err=%v", n, commits.Load(), err)
				}
				if state, err := s.Status(); err != nil || state.Pending != 0 {
					t.Fatalf("已核销账单未删除: %+v %v", state, err)
				}
			})
		})
	}
}

// TestReplayAdmissionMustCoverSnapshot 验证一次限量回放与扫描时才发现损坏的文件都不能导致过早准入。
// 前置两笔真实临时快照，检查下一轮正常恢复或保留隔离证据；所有磁盘文件均由测试清理。
func TestReplayAdmissionMustCoverSnapshot(t *testing.T) {
	for _, corrupt := range []bool{false, true} {
		t.Run(fmt.Sprintf("corrupt=%v", corrupt), func(t *testing.T) {
			s := openSpool(t, Config{})
			for _, id := range []string{"a", "b"} {
				if err := s.Put(spoolRecord(id)); err != nil {
					t.Fatal(err)
				}
			}
			if corrupt {
				if err := os.WriteFile(filepath.Join(s.config.Dir, basename("b")), []byte("bad envelope"), 0600); err != nil {
					t.Fatal(err)
				}
			}
			commit := func(context.Context, iam.UsageRecord) error { return nil }
			want := ErrPending
			if corrupt {
				want = ErrCorrupt
			}
			if n, err := s.ReplayForAdmission(t.Context(), 1, commit); n != 1 || !errors.Is(err, want) {
				t.Fatalf("未结或隔离证据被当作成功: n=%d err=%v", n, err)
			}
			n, err := s.ReplayForAdmission(t.Context(), 1, commit)
			if corrupt {
				if n != 0 || !errors.Is(err, ErrCorrupt) {
					t.Fatalf("已知隔离证据未阻止新准入: n=%d err=%v", n, err)
				}
			} else if n != 1 || err != nil {
				t.Fatalf("第二批全部核销后未恢复: n=%d err=%v", n, err)
			}
		})
	}
}

// TestContendedAdmissionProof 用受控探针制造争用，同时在目录锁中扫描、注入错误或发放新票。
// 验证活动探针不参与重放及容量计算，仅有效期间已取票的请求可共享成功证明；夹具回收队列和目录。
func TestContendedAdmissionProof(t *testing.T) {
	for _, mode := range []string{"success", "intervening-fault", "probe-failure"} {
		t.Run(mode, func(t *testing.T) {
			s := openSpool(t, Config{})
			s.admissionTicket.Add(1)
			started, resume := make(chan struct{}), make(chan struct{})
			result := make(chan error, 1)
			s.mu.Lock()
			go func() {
				err := s.lockForAttempt(func(name string) error {
					close(started)
					<-resume
					if mode == "probe-failure" {
						return ErrUnavailable
					}
					return s.probeFile(name)
				})
				s.mu.Unlock()
				result <- err
			}()
			<-started
			s.admissionTicket.Add(1)
			if mode == "intervening-fault" {
				s.invalidateProbeLocked()
			}
			// 精确复现另一个重放者在创建探针与删除探针之间观察目录的窗口。
			path := filepath.Join(s.config.Dir, s.probePath)
			if err := os.WriteFile(path, []byte("probe"), 0600); err != nil {
				t.Error(err)
			}
			if err := s.scanLocked(true); err != nil {
				t.Error(err)
			}
			if state, err := s.statusLocked(); err != nil || state.Pending != 0 || state.Bytes != 0 {
				t.Errorf("活动探针进入了账单容量: %+v %v", state, err)
			}
			if err := os.Remove(path); err != nil {
				t.Errorf("重放误删了仍活动的探针: %v", err)
			}
			close(resume)
			s.mu.Unlock()
			err := <-result
			want := uint64(0)
			if mode == "success" {
				want = 1
			}
			if (mode == "probe-failure" && !errors.Is(err, ErrUnavailable)) || (mode != "probe-failure" && err != nil) || s.probedThrough != want {
				t.Fatalf("争用探针错误结果或取票边界: err=%v through=%d want=%d", err, s.probedThrough, want)
			}
		})
	}
}

// TestContendedProbeClose 在一个锁外探针仍使用根目录时并发关闭队列，验证 Close 等待探针结束，
// 且旧进程残留的同名格式文件在重新取得独占锁后清理。临时卷由测试框架回收。
func TestContendedProbeClose(t *testing.T) {
	s := openSpool(t, Config{})
	started, resume := make(chan struct{}), make(chan struct{})
	s.mu.Lock()
	probed := make(chan error, 1)
	go func() {
		err := s.lockForAttempt(func(name string) error {
			close(started)
			<-resume
			return s.probeFile(name)
		})
		s.mu.Unlock()
		probed <- err
	}()
	<-started
	s.mu.Unlock()
	closed := make(chan error, 1)
	go func() { closed <- s.Close() }()
	close(resume)
	if err := <-probed; err != nil {
		t.Fatalf("关闭破坏了正在使用根目录的探针: %v", err)
	}
	if err := <-closed; err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(s.config.Dir, s.probePath)
	if err := os.WriteFile(path, []byte("orphan"), 0600); err != nil {
		t.Fatal(err)
	}
	reopened := openSpool(t, s.config)
	if _, err := os.Stat(path); !os.IsNotExist(err) || reopened.probePath == s.probePath {
		t.Fatalf("重启后未清理前一实例的探针: %v", err)
	}
}

// TestSettleJoinsForeground 在真实私有卷上暂停前台事务，同时发起要求结清的重放。
// 验证成功只提交一次、失败可恢复、取消不影响前台，文件意外丢失不能伪造持久确认。队列与卷自动清理。
func TestSettleJoinsForeground(t *testing.T) {
	for _, mode := range []string{"success", "retry", "cancel", "missing"} {
		t.Run(mode, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				s := openSpool(t, Config{})
				record := spoolRecord("joined")
				started, resume := make(chan struct{}), make(chan struct{})
				foreground := make(chan error, 1)
				go func() {
					durable, err := s.Settle(record, func() error {
						close(started)
						<-resume
						if mode == "retry" {
							return ErrUnavailable
						}
						return nil
					})
					if !durable {
						t.Error("数据库确认前完整快照必须可靠落盘")
					}
					foreground <- err
				}()
				<-started
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				replayed := make(chan error, 1)
				var commits int
				go func() {
					_, err := s.ReplayForAdmission(ctx, 1, func(_ context.Context, got iam.UsageRecord) error {
						commits++
						if got.RequestID != record.RequestID || got.Cost != record.Cost {
							return ErrConflict
						}
						return nil
					})
					replayed <- err
				}()
				synctest.Wait()
				if len(replayed) != 0 || commits != 0 {
					t.Error("前台仍在结算时出现重复提交或提前准入")
				}
				if mode == "cancel" {
					cancel()
					synctest.Wait()
				}
				if mode == "missing" {
					if err := os.Remove(filepath.Join(s.config.Dir, basename(record.RequestID))); err != nil {
						t.Error(err)
					}
				}
				close(resume)
				fgErr, replayErr := <-foreground, <-replayed
				if (mode == "retry") != errors.Is(fgErr, ErrUnavailable) {
					t.Errorf("前台提交结果错误: %v", fgErr)
				}
				switch mode {
				case "success", "retry":
					if replayErr != nil || commits != boolInt(mode == "retry") {
						t.Fatalf("重放未按已确认状态接管: commits=%d err=%v", commits, replayErr)
					}
				case "cancel":
					if !errors.Is(replayErr, context.Canceled) || commits != 0 {
						t.Fatalf("取消等待影响账单: commits=%d err=%v", commits, replayErr)
					}
				case "missing":
					if !errors.Is(replayErr, os.ErrNotExist) || commits != 0 {
						t.Fatalf("外部丢失文件被当作成功确认: commits=%d err=%v", commits, replayErr)
					}
				}
				if _, ok := s.settling.Load(basename(record.RequestID)); ok {
					t.Error("前台结束后仍保留旧请求的结算标记")
				}
			})
		})
	}
}

// TestSettleRejectsUnavailable 用单槽私有队列验证缺少结算器和容量耗尽均在提交前拒绝，
// 返回的 durable 必须为假，以便网关选择其他可靠介质；预留和目录由测试回收。
func TestSettleRejectsUnavailable(t *testing.T) {
	s := openSpool(t, Config{MaxEntries: 1})
	record := spoolRecord("full")
	if ok, err := s.Settle(record, nil); ok || !errors.Is(err, ErrUnavailable) {
		t.Fatalf("空结算器结果错误: durable=%v err=%v", ok, err)
	}
	if err := s.Reserve("occupy"); err != nil {
		t.Fatal(err)
	}
	if ok, err := s.Settle(record, func() error { t.Error("没有可靠快照却执行了提交"); return nil }); ok || !errors.Is(err, ErrFull) {
		t.Fatalf("队列已满时结果错误: durable=%v err=%v", ok, err)
	}
}
