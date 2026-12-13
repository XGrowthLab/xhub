package iam

import (
	"context"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"xorm.io/xorm"
)

// checkLinkedPeriod 在发布时用服务器周期核对表单和真实受众；预览错位或名单未托管均不能生效，不修改配置。
func checkLinkedPeriod(s *xorm.Session, f *MonthlyForm, members []MonthlyMember, now time.Time) error {
	var p BudgetCyclePolicy
	ok, err := s.ID(f.OrganizationID).Get(&p)
	if err != nil {
		return err
	}
	if !ok || !p.Enabled || !p.NextRunAt.After(now) || !p.NextRunAt.Equal(f.PeriodStart) {
		return monthlyError("monthly_cycle_mismatch", "period_start")
	}
	end, err := budgetCycleNext(p.NextRunAt, p.Schedule)
	if err != nil {
		return err
	}
	if !end.Equal(f.PeriodEnd) {
		return monthlyError("monthly_cycle_mismatch", "period_end")
	}
	for _, m := range members {
		if m.TeamID == "" || !slices.Contains(p.UserIDs, m.ID) {
			return monthlyError("monthly_cycle_member", "user_ids")
		}
	}
	return nil
}

// MonthlyLifecycleInput 为发布者提交的单次状态变更；原因仅写入审计，版本号避免旧页面误操作。
type MonthlyLifecycleInput struct {
	Action   string `json:"action"`
	Revision int64  `json:"revision"`
	Reason   string `json:"reason"`
}

// lifecycleAllowed 根据已读表单、操作与服务器时刻判断是否可变更；截止边界不可重复关闭，作废不得覆盖已生效的联动。
func lifecycleAllowed(f *MonthlyForm, action string, now time.Time) bool {
	if f.Voided || f.Status != "published" {
		return false
	}
	switch action {
	case "withdraw":
		return now.Before(f.OpensAt)
	case "close":
		return now.After(f.OpensAt) && now.Before(f.ClosesAt)
	case "void":
		return !f.Linked || now.Before(f.PeriodStart)
	}
	return false
}

// ChangeMonthlyLifecycle 供已发布表单的管理入口调用，按表单标识、版本及原因撤回、提前截止或作废。
// 只有覆盖全部成员的发布者可处理；已有答卷不得撤回，作废留存快照，绝不改已生效额度或账单。
func (db *DB) ChangeMonthlyLifecycle(ctx context.Context, by Actor, id string, in MonthlyLifecycleInput) (*MonthlyForm, error) {
	in.Reason = strings.TrimSpace(in.Reason)
	if in.Reason == "" || utf8.RuneCountInString(in.Reason) > 1000 {
		return nil, monthlyError("monthly_invalid", "reason")
	}
	err := db.tx(ctx, func(s *xorm.Session) error {
		f, a, err := monthlyReadForm(s, by, id)
		if err != nil {
			return err
		}
		if (f.Linked && !a.Admin) || !a.covers("form.publish", f) {
			return monthlyError("monthly_forbidden", "form.publish")
		}
		now := time.Now().UTC().Truncate(time.Microsecond)
		if f.Revision != in.Revision || !lifecycleAllowed(f, in.Action, now) {
			return monthlyError("monthly_conflict", "status")
		}
		cols := []string{"revision", "updated_at"}
		previous := f.ClosesAt
		switch in.Action {
		case "withdraw":
			var count int64
			if _, err = s.SQL("SELECT count(*) FROM monthly_entries WHERE form_id=? AND (revision<>0 OR source<>'unfilled')", id).Get(&count); err != nil {
				return err
			}
			if count > 0 {
				return monthlyError("monthly_conflict", "entries")
			}
			if _, err = s.Exec("DELETE FROM monthly_entries WHERE form_id=?", id); err != nil {
				return err
			}
			f.Status = "draft"
			f.PublishedAt = nil
			cols = append(cols, "status", "published_at")
		case "close":
			f.ClosesAt = now
			cols = append(cols, "closes_at")
		case "void":
			f.Voided = true
			cols = append(cols, "voided")
		}
		f.Revision++
		if _, err = s.ID(id).Cols(cols...).Update(f); err != nil {
			return err
		}
		return writeAudit(s, by, Audit{Action: "monthly.form." + in.Action, ObjectType: "monthly_form", ObjectID: id, Detail: map[string]any{"organization_id": f.OrganizationID, "previous_deadline": previous, "reason": in.Reason, "revision": f.Revision}})
	})
	if err != nil {
		return nil, err
	}
	return db.GetMonthlyForm(ctx, by, id)
}
