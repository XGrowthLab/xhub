package iam

import (
	"context"
	"time"

	"xorm.io/xorm"
)

// DeleteMonthlyDraft 由表单生命周期接口调用，按真实会话 by、表单 id 和确认时的 revision 删除未发布草稿。
// 仅组织或平台管理员可执行。业务依赖、状态或版本发生变化时返回错误，回滚整个事务，保留历史审计。
func (db *DB) DeleteMonthlyDraft(ctx context.Context, by Actor, id string, revision int64) error {
	return db.tx(ctx, func(s *xorm.Session) error {
		f, a, err := monthlyReadForm(s, by, id)
		if err != nil {
			return err
		}
		if !a.Admin {
			return monthlyError("monthly_forbidden", "form_id")
		}
		if f.Status != "draft" || f.Voided || f.PublishedAt != nil || f.Revision != revision {
			return monthlyError("monthly_conflict", "status")
		}
		// 答卷和导出对表单有级联删除约束。即便有异常遗留的草稿，也不能让这次删除清掉历史业务数据。
		result, err := s.Exec(`DELETE FROM monthly_forms f WHERE f.id=? AND f.organization_id=? AND f.status='draft'
   AND f.revision=? AND NOT f.voided AND f.published_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM monthly_entries WHERE form_id=f.id)
   AND NOT EXISTS (SELECT 1 FROM monthly_exports WHERE form_id=f.id)
   AND NOT EXISTS (SELECT 1 FROM cycle_tickets WHERE form_id=f.id)
   AND NOT EXISTS (SELECT 1 FROM monthly_credit_issues WHERE form_id=f.id)`, id, f.OrganizationID, revision)
		if err != nil {
			return err
		}
		if n, err := result.RowsAffected(); err != nil {
			return err
		} else if n != 1 {
			return monthlyError("monthly_conflict", "entries")
		}
		if _, err = s.Exec("DELETE FROM cycle_links WHERE org=? AND scope=?", f.OrganizationID, "form:"+id); err != nil {
			return err
		}
		if f.Linked && f.Studio {
			if err = releaseDraftWindow(s, f, db.BudgetCycleNow()); err != nil {
				return err
			}
		}
		return writeAudit(s, by, Audit{Action: "monthly.form.delete_draft", ObjectType: "monthly_form", ObjectID: id, Detail: map[string]any{"organization_id": f.OrganizationID, "revision": revision, "linked": f.Linked}})
	})
}

// releaseDraftWindow 仅在删除草稿 f 的事务 s 中释放不再使用的执行区间。now 是调度时钟。
// 共享区间、日期模板、已生效流水均保留。只重算尚未到期的手工唤醒，避免跳过其他方案待执行的任务。错误由上层回滚。
func releaseDraftWindow(s *xorm.Session, f *MonthlyForm, now time.Time) error {
	result, err := s.Exec(`DELETE FROM budget_cycle_windows w WHERE organization_id=? AND start_at=? AND end_at=? AND NOT is_preset
 AND NOT EXISTS (SELECT 1 FROM monthly_forms m WHERE m.organization_id=w.organization_id AND m.linked AND m.period_start=w.start_at AND m.period_end=w.end_at)
 AND NOT EXISTS (SELECT 1 FROM budget_cycle_periods p WHERE p.organization_id=w.organization_id AND p.start_at=w.start_at AND p.end_at=w.end_at)
 AND NOT EXISTS (SELECT 1 FROM monthly_credit_issues i WHERE i.org=w.organization_id AND i.starts=w.start_at AND i.ends=w.end_at)`, f.OrganizationID, f.PeriodStart, f.PeriodEnd)
	if err != nil {
		return err
	}
	if n, err := result.RowsAffected(); err != nil || n == 0 {
		return err
	}
	var p BudgetCyclePolicy
	if ok, err := s.ID(f.OrganizationID).Get(&p); err != nil || !ok {
		return err
	}
	if p.Enabled && p.ManualEnd != nil && p.StopAfter == nil && len(p.UserIDs) == 0 && p.NextRunAt.After(now) && p.EffectiveAt.Equal(f.PeriodStart) && p.ManualEnd.Equal(f.PeriodEnd) {
		return scheduleCredits(s, f.OrganizationID, now)
	}
	return nil
}
