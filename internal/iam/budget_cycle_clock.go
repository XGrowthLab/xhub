package iam

import "time"

// BudgetCycleNow 返回组织额度周期和请求受理共同使用的UTC时刻；生产默认真实时钟。
// 网关准入、管理接口和后台扫描调用；测试可在实例构造时注入时钟，不改变JWT、会话或恢复租约。
func (db *DB) BudgetCycleNow() time.Time {
	return db.BudgetCycleTime(time.Now())
}

// BudgetCycleTime 将已有受理时刻映射到注入的领域时钟；生产未注入时原样保留该时刻。
// 网关在鉴权后冻结一次，重试与结算复用；调用方保留原始单调时钟计算耗时，避免虚拟跨月导致耗时溢出。
func (db *DB) BudgetCycleTime(wall time.Time) time.Time {
	if db == nil {
		return wall.UTC()
	}
	db.budgetCycleClockMu.RLock()
	clock := db.budgetCycleClock
	db.budgetCycleClockMu.RUnlock()
	if clock != nil {
		return clock().UTC()
	}
	return wall.UTC()
}

// SetBudgetCycleClock 设置组织额度领域时钟；clock=nil恢复真实UTC时钟，无HTTP配置入口。
// 仅隔离测试构造实例时调用；回调必须并发安全，读取与配置不涉及数据库或修改历史账单。
func (db *DB) SetBudgetCycleClock(clock func() time.Time) {
	db.budgetCycleClockMu.Lock()
	db.budgetCycleClock = clock
	db.budgetCycleClockMu.Unlock()
}
