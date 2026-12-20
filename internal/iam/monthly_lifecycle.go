package iam

import (
	"context"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"xorm.io/xorm"
)

// checkLinkedPeriod 在发布时用服务器周期核对表单和真实受众；旧表仍检查固定名单，新表按发布快照登记，不修改配置。
func checkLinkedPeriod(s *xorm.Session, f *MonthlyForm, members []MonthlyMember, now time.Time) error {
	p, err := policyForStart(s, f.OrganizationID, f.PeriodStart, now, f.PeriodEnd)
	if err != nil {
		return err
	}
	end, err := plannedCycleEnd(p)
	if err != nil {
		return err
	}
	if !end.Equal(f.PeriodEnd) {
		return monthlyError("monthly_cycle_mismatch", "period_end")
	}
	for _, m := range members {
		if m.TeamID == "" || (!f.Studio && !slices.Contains(p.UserIDs, m.ID)) {
			return monthlyError("monthly_cycle_member", "user_ids")
		}
	}
	return nil
}

// MonthlyLifecycleInput 为发布者提交的单次状态变更；原因仅写入审计，版本号避免旧页面误操作。
type MonthlyLifecycleInput struct {
	Action          string `json:"action"`
	Revision        int64  `json:"revision"`
	Reason          string `json:"reason"`
	DefaultOptionID string `json:"default_option_id,omitempty"`
}

// lifecycleAllowed 根据已读表单、操作与服务器时刻判断是否可变更；截止边界不可重复关闭，作废不得覆盖已生效的联动。
func lifecycleAllowed(f *MonthlyForm, action string, now time.Time) bool {
	if f.Voided || f.Status != "published" {
		return false
	}
	switch action {
	case "set_default":
		// 只为没有默认项、尚未截止的纯问卷补设一次。已发额度与历史统计不会被重新解释。
		return f.Studio && !f.Linked && f.DefaultOptionID == "" && now.Before(f.ClosesAt)
	case "withdraw":
		return now.Before(f.OpensAt)
	case "close":
		return now.After(f.OpensAt) && now.Before(f.ClosesAt)
	case "void":
		return !f.Linked || now.Before(f.PeriodStart)
	}
	return false
}

// ChangeMonthlyLifecycle 供已发布表单的管理入口调用，按表单标识、版本及原因撤回、提前截止、作废或为旧问卷补设默认项。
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
		if in.Action == "set_default" && !a.covers("form.write", f) {
			return monthlyError("monthly_forbidden", "form.write")
		}
		if in.Action != "set_default" && in.DefaultOptionID != "" {
			return monthlyError("monthly_invalid", "default_option_id")
		}
		now := time.Now().UTC().Truncate(time.Microsecond)
		if f.Revision != in.Revision || !lifecycleAllowed(f, in.Action, now) {
			return monthlyError("monthly_conflict", "status")
		}
		// 仅释放本表创建、从未执行且不属于旧固定名单的门禁，避免取消表单影响其他已生效成员。
		if f.Studio && f.Linked && in.Action != "close" && now.Before(f.PeriodStart) {
			if _, err = s.Exec(`DELETE FROM budget_cycle_enrollments b USING budget_cycle_policies p
 WHERE b.organization_id=? AND b.starts_at=? AND p.organization_id=b.organization_id AND NOT jsonb_exists(p.user_ids,b.user_id)
 AND b.user_id IN (SELECT user_id FROM monthly_entries WHERE form_id=?)
 AND NOT EXISTS(SELECT 1 FROM budget_cycle_periods c WHERE c.user_id=b.user_id)
 AND NOT EXISTS(SELECT 1 FROM monthly_forms m JOIN monthly_entries e ON e.form_id=m.id WHERE m.id<>? AND m.linked AND m.status='published' AND NOT m.voided AND e.user_id=b.user_id AND m.period_end>?)`, f.OrganizationID, f.PeriodStart, id, id, now); err != nil {
				return err
			}
		}
		cols := []string{"revision", "updated_at"}
		previous := f.ClosesAt
		switch in.Action {
		case "set_default":
			// 只更新题目上的兜底项，已填、未填的原始答卷、修改人、时间和版本均不变。
			if in.DefaultOptionID == "" || !slices.ContainsFunc(f.Options, func(o MonthlyOption) bool { return o.ID == in.DefaultOptionID }) {
				return monthlyError("monthly_invalid", "default_option_id")
			}
			f.DefaultOptionID = in.DefaultOptionID
			cols = append(cols, "default_option_id")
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
			f.AutoPublisher = ""
			cols = append(cols, "status", "published_at", "auto_publisher")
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
		detail := map[string]any{"organization_id": f.OrganizationID, "previous_deadline": previous, "reason": in.Reason, "revision": f.Revision}
		if in.Action == "set_default" {
			detail["default_option_id"] = f.DefaultOptionID
		}
		return writeAudit(s, by, Audit{Action: "monthly.form." + in.Action, ObjectType: "monthly_form", ObjectID: id, Detail: detail})
	})
	if err != nil {
		return nil, err
	}
	return db.GetMonthlyForm(ctx, by, id)
}
