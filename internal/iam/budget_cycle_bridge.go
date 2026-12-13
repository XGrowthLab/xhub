package iam

import (
	"context"
	"math"
	"slices"
	"sort"
	"strings"
	"time"

	"xorm.io/xorm"
)

// CycleCapacity 将额度树父级剩余额与下级保留并列，未设固定上限时由上一级约束。
type CycleCapacity struct {
	ID        string   `json:"id"`
	Team      string   `json:"team,omitempty"`
	Limit     *float64 `json:"limit"`
	Available *float64 `json:"available"`
	Reserved  float64  `json:"reserved"`
	Gap       float64  `json:"gap"`
}

// cycleCapacity 按组织、团队名排序汇总投影；只展示目标组织，固定团队未用部分仍由组织保留。
func cycleCapacity(nodes map[string]*quotaNode, org string, teams map[string]string) []CycleCapacity {
	ids := []string{}
	for id := range teams {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	slices.SortStableFunc(ids, func(x, y string) int { return strings.Compare(teams[x], teams[y]) })
	var out []CycleCapacity
	for _, id := range append([]string{org}, ids...) {
		n := nodes["team:"+id]
		if id == org {
			n = nodes["org:"+org]
		} else if n != nil && n.Parent != "org:"+org {
			continue
		}
		if n == nil {
			continue
		}
		row := CycleCapacity{ID: id, Team: teams[id], Limit: n.Limit}
		for _, c := range n.Children {
			row.Reserved += quotaReserved(c)
		}
		if n.Limit != nil {
			remaining := math.Max(0, *n.Limit-n.Spend)
			row.Available = &remaining
			row.Gap = math.Max(0, row.Reserved-remaining)
		}
		out = append(out, row)
	}
	return out
}

// BridgeInput 为已保存规则的过渡预览及确认请求，令牌绑定成员、消费、上限和窗口。
type BridgeInput struct {
	OrganizationID string   `json:"organization_id"`
	UserIDs        []string `json:"user_ids"`
	Revision       int64    `json:"revision"`
	Token          string   `json:"token,omitempty"`
	Reason         string   `json:"reason,omitempty"`
}

// BridgeView 返回可提前启用的首个短期，窗口结束后直接沿用已保存排期。
type BridgeView struct {
	Periods  []BudgetCyclePeriod `json:"periods"`
	Capacity []CycleCapacity     `json:"capacity"`
	Token    string              `json:"token"`
	Applied  bool                `json:"applied"`
}

// bridgeMember 只允许首次托管尚未生效的成员。不能覆盖旧周期、在途请求或已使用的个人额度。
// 返回临时行，不生成长期预算；只有相同快照再次确认后才写入。
func bridgeMember(s *xorm.Session, p BudgetCyclePolicy, id string, start, timeNow time.Time) (BudgetCyclePeriod, error) {
	var row BudgetCyclePeriod
	u, t, err := budgetCycleUserTeam(s, id, p.OrganizationID)
	if err != nil {
		return row, err
	}
	var e budgetCycleEnrollment
	ok, err := s.ID(id).Get(&e)
	if err != nil {
		return row, err
	}
	if !ok || e.OrganizationID != p.OrganizationID || !e.StartsAt.Equal(p.NextRunAt) || e.Status != "managed" || !slices.Contains(p.UserIDs, id) || u.BudgetResetDay != 0 {
		return row, monthlyError("budget_cycle_conflict", "user_ids")
	}
	conflict, err := s.Where("user_id=? AND end_at>?", id, start).Exist(&BudgetCyclePeriod{})
	if err != nil {
		return row, err
	}
	hold, err := s.Where("user_id=?", id).Exist(&BudgetReservation{})
	if err != nil {
		return row, err
	}
	if conflict || hold || u.Spend > 1e-9 || !timeNow.Before(e.StartsAt) {
		return row, monthlyError("monthly_bridge_busy", "user_ids")
	}
	return BudgetCyclePeriod{OrganizationID: p.OrganizationID, UserID: id, Name: u.Name, Email: u.Email, TeamID: t.ID, TeamName: t.Name, StartAt: start, EndAt: p.NextRunAt, Timezone: p.Schedule.Timezone, BaseBudget: budgetCycleBase(budgetCycleInput(&p), id), PolicyRevision: p.Revision, Status: "blocked", Revision: 1}, nil
}

// BridgeBudgetCycle 在管理写锁内对选定首次托管成员预览或确认过渡期。只给无消费及预留的账号发放完整基础额，
// 保留组织和其他成员排期，校验失败时台账、用户投影和审计一起回滚。
func (db *DB) BridgeBudgetCycle(ctx context.Context, by Actor, in BridgeInput) (*BridgeView, error) {
	ids, err := monthlyIDs(in.UserIDs, 10000, "user_ids")
	if err != nil || len(ids) == 0 {
		return nil, monthlyError("monthly_invalid", "user_ids")
	}
	sort.Strings(ids)
	var out BridgeView
	err = db.tx(ctx, func(s *xorm.Session) error {
		a, _, err := budgetCycleAccess(s, by, in.OrganizationID)
		if err != nil {
			return err
		}
		if !a.Admin {
			return monthlyError("monthly_forbidden", "budget_cycle")
		}
		var p BudgetCyclePolicy
		found, err := s.ID(in.OrganizationID).Get(&p)
		if err != nil {
			return err
		}
		now := db.BudgetCycleNow()
		if !found || !p.Enabled || !p.NextRunAt.After(now) || p.Revision != in.Revision {
			return monthlyError("budget_cycle_conflict", "revision")
		}
		// 过渡从本次预览的整分钟开始，跨分钟确认使用预览凭据中的起点，不倒推到整月覆盖旧用量。
		start := now.UTC().Truncate(time.Minute)
		if in.Token != "" {
			seconds, _, ok := strings.Cut(in.Token, "/")
			parsed, parseErr := time.Parse(time.RFC3339, seconds)
			if !ok || parseErr != nil || parsed.After(start) || start.Sub(parsed) > 15*time.Minute {
				return monthlyError("budget_cycle_conflict", "token")
			}
			start = parsed
		}
		nodes, err := quotaTree(s)
		if err != nil {
			return err
		}
		teams := map[string]string{}
		for _, id := range ids {
			row, err := bridgeMember(s, p, id, start, now)
			if err != nil {
				return err
			}
			out.Periods = append(out.Periods, row)
			teams[row.TeamID] = row.TeamName
			n := nodes["user:"+id]
			if n == nil {
				return monthlyError("monthly_cycle_member", "user_ids")
			}
			n.Limit = &row.BaseBudget
		}
		if err = applyBudgetHolds(s, nodes); err != nil {
			return err
		}
		out.Capacity = cycleCapacity(nodes, p.OrganizationID, teams)
		out.Token = start.Format(time.RFC3339) + "/" + quotaFingerprint("bridge", by.ID, []any{out.Periods, out.Capacity})
		if in.Token == "" {
			return nil
		}
		if in.Token != out.Token || !quotaText(in.Reason, 1000, true) {
			return monthlyError("budget_cycle_conflict", "token")
		}
		if err = validateBulkUserBudgetTree(nodes, ids); err != nil {
			return err
		}
		for j := range out.Periods {
			row := &out.Periods[j]
			row.ID = newID()
			if _, err = s.Insert(row); err != nil {
				return err
			}
			if _, err = s.ID(row.UserID).Cols("starts_at").Update(&budgetCycleEnrollment{StartsAt: row.StartAt}); err != nil {
				return err
			}
		}
		if err = budgetCycleApplyPeriods(s, out.Periods); err != nil {
			return err
		}
		for _, row := range out.Periods {
			if row.Status != "active" || row.Spend > 1e-9 {
				return monthlyError("monthly_bridge_busy", "user_ids")
			}
		}
		out.Applied = true
		return writeAudit(s, by, Audit{Action: "budget_cycle.bridge", ObjectType: "organization", ObjectID: p.OrganizationID, Detail: map[string]any{"users": ids, "start_at": start, "end_at": p.NextRunAt, "reason": in.Reason, "revision": p.Revision}})
	})
	if err != nil {
		return nil, err
	}
	return &out, nil
}
