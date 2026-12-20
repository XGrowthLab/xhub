package iam

import (
	"slices"
	"time"

	"xorm.io/xorm"
)

// acceptsNewMember 判断给定团队成员此刻能否加入方案，供入组事务和边界测试调用，不写库。
// 收集截止后不再延长问卷。整团队的自动发放方案可追加到额度结束前；指定人员、旧人工发放和作废方案始终排除。
func acceptsNewMember(f *MonthlyForm, team string, wall, now time.Time) bool {
	if team == "" || !f.Studio || f.Status != "published" || f.Voided || len(f.UserIDs) != 0 ||
		(len(f.TeamIDs) != 0 && !slices.Contains(f.TeamIDs, team)) {
		return false
	}
	if !f.Linked {
		return wall.Before(f.ClosesAt)
	}
	return f.AutoPublisher != "" && now.Before(f.PeriodEnd)
}

// enrollTeamMember 在用户创建、手工入组和目录同步的现有事务中按团队追加新成员。空标识表示没有入组。
// 只追加首次出现的有效成员，保留员工原答卷和已发额度。数据库错误、范围冲突会回滚本次入组。
// 已生效方案沿用原发放执行器，由它复核发布人、限额和团队，按默认项全额发放，预算不足仍记录阻断。
func (db *DB) enrollTeamMember(s *xorm.Session, teamID, userID string) error {
	if teamID == "" || userID == "" {
		return nil
	}
	wall := time.Now()
	now := db.BudgetCycleTime(wall)
	var destination Team
	if _, err := s.ID(teamID).Get(&destination); err != nil {
		return err
	}
	if destination.CycleMode == "monthly" {
		if err := migrateCreditOwner(s, destination.OrganizationID, userID, now); err != nil {
			return err
		}
		if err := moveUnissuedEntries(s, destination, userID, now); err != nil {
			return err
		}
		if err := scheduleCredits(s, destination.OrganizationID, now); err != nil {
			return err
		}
	}
	var forms []MonthlyForm
	// 与发布、发放使用相同的事务锁。先按租户过滤，已在名单内的成员离开再加入不能重复获发。
	if err := s.Where(`organization_id IN (SELECT organization_id FROM teams WHERE id=? AND status='active')
		AND studio AND status='published' AND NOT voided
		AND ((linked AND auto_publisher<>'' AND period_end>?) OR (NOT linked AND closes_at>?))
		AND NOT EXISTS (SELECT 1 FROM monthly_entries e WHERE e.form_id=monthly_forms.id AND e.user_id=?)`,
		teamID, now, wall, userID).Asc("period_start", "id").Find(&forms); err != nil || len(forms) == 0 {
		return err
	}
	org := forms[0].OrganizationID
	members, err := monthlyMembers(s, org, []string{teamID}, []string{userID})
	if err != nil || len(members) != 1 {
		return err
	}
	member := members[0]
	var team Team
	if ok, err := s.ID(teamID).Get(&team); err != nil || !ok {
		return err
	}
	due := false
	for i := range forms {
		f := &forms[i]
		if !acceptsNewMember(f, teamID, wall, now) {
			continue
		}
		eligible, err := eligibleMonthMembers(s, f, members, now)
		if err != nil {
			return err
		}
		if len(eligible) == 0 {
			continue
		}
		n, err := s.Where("form_id=?", f.ID).Count(new(MonthlyEntry))
		if err != nil {
			return err
		}
		if n >= 10000 {
			return monthlyError("monthly_participant_limit", "members")
		}
		if f.Linked {
			if err := registerCycleAudience(s, f, members, true); err != nil {
				return err
			}
			due = due || !now.Before(f.PeriodStart)
		}
		// 未填写与本人提交分开，默认选项由截止统计和发放时计算，不能伪造答卷或将新人算成已填。
		entry := MonthlyEntry{FormID: f.ID, UserID: userID, Name: member.Name, Email: member.Email, TeamID: teamID, TeamName: team.Name, Source: "unfilled"}
		if _, err := s.Insert(&entry); err != nil {
			return err
		}
		if err := writeAudit(s, Actor{Kind: "system"}, Audit{Action: "monthly.form.enroll", ObjectType: "monthly_entry", ObjectID: f.ID + ":" + userID, TeamID: teamID, Detail: map[string]any{"organization_id": org, "form_id": f.ID, "user_id": userID}}); err != nil {
			return err
		}
	}
	if !due {
		return nil
	}
	var policy BudgetCyclePolicy
	if ok, err := s.ID(org).Get(&policy); err != nil {
		return err
	} else if !ok || policy.ManualEnd == nil {
		return monthlyError("monthly_cycle_mismatch", "schedule")
	}
	// 同一次入组命中的所有方案先登记完毕，再统一发放，避免同起止时间的第二个方案被去重。
	policy.LastAttemptAt = nil
	return reconcileManualWindows(s, &policy, now)
}
