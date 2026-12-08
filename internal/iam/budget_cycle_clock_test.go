package iam

import (
	"sync"
	"testing"
	"time"
)

// TestBudgetCycleClock 验证默认真实时钟、明确注入及UTC归一化和恢复；纯内存，不改认证时钟，无需清理。
func TestBudgetCycleClock(t *testing.T) {
	db := &DB{}
	before := time.Now()
	for _, source := range []*DB{nil, db} {
		got := source.BudgetCycleNow()
		if got.Before(before) || got.After(time.Now()) || got.Location() != time.UTC {
			t.Fatalf("默认时钟不是当前UTC时刻: %s", got)
		}
	}
	fixed := time.Date(2027, 1, 1, 0, 0, 0, 0, time.FixedZone("fixture", 8*3600))
	if got := db.BudgetCycleTime(fixed); !got.Equal(fixed) {
		t.Fatalf("未注入时钟不能改写已受理时刻: %s", got)
	}
	db.SetBudgetCycleClock(func() time.Time { return fixed })
	if got := db.BudgetCycleNow(); !got.Equal(fixed) || got.Location() != time.UTC {
		t.Fatalf("注入的周期时刻未保留绝对时间: %s", got)
	}
	var concurrent sync.WaitGroup
	for range 8 {
		concurrent.Add(1)
		go func() { defer concurrent.Done(); _ = db.BudgetCycleNow() }()
	}
	db.SetBudgetCycleClock(nil)
	concurrent.Wait()
	if got := db.BudgetCycleNow(); got.Before(before) || got.After(time.Now()) {
		t.Fatalf("恢复默认时钟失败: %s", got)
	}
}
