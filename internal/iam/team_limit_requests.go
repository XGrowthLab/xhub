package iam

import (
	"context"
	"slices"
	"strings"
	"time"
	"xorm.io/xorm"
)

// TeamLimitRequest 固定申请时的上限，审批时再验组织和原值，任何个人申请均不会隐式修改上级预算。
type TeamLimitRequest struct {
	ID             string     `xorm:"pk 'id'" json:"id"`
	OrganizationID string     `xorm:"'organization_id'" json:"organization_id"`
	TeamID         string     `xorm:"'team_id'" json:"team_id"`
	Requester      string     `json:"requester"`
	Original       float64    `json:"original"`
	Target         float64    `json:"target"`
	Reason         string     `json:"reason"`
	Status         string     `json:"status"`
	Reviewer       string     `json:"reviewer"`
	Note           string     `json:"note"`
	CreatedAt      time.Time  `json:"created_at"`
	DecidedAt      *time.Time `json:"decided_at"`
}

// TableName 返回独立的团队上限申请表名，供持久层读写，无副作用。
func (TeamLimitRequest) TableName() string { return "team_limit_requests" }

// TeamLimitInput 由团队管理员申请或组织管理员决定；审批时只接受申请编号和结论，不重读客户端金额。
type TeamLimitInput struct {
	OrganizationID string  `json:"organization_id"`
	TeamID         string  `json:"team_id"`
	Action         string  `json:"action"`
	ID             string  `json:"id"`
	Target         float64 `json:"target"`
	Reason         string  `json:"reason"`
}

// LimitTeam 只向该团队或上级管理人员提供本团队预算信息。
type LimitTeam struct {
	ID    string   `xorm:"'id'" json:"id"`
	Name  string   `json:"name"`
	Limit *float64 `xorm:"'max_budget'" json:"limit"`
}

// teamLimitView 为周期概览加载可见团队和申请；普通员工只有自己的首次开放时间，不泄露同事记录。
func teamLimitView(s *xorm.Session, a *monthlyAccess, teams []string, out *BudgetCycleView, now time.Time) error {
	var e budgetCycleEnrollment
	ok, err := s.ID(a.UserID).Get(&e)
	if err != nil {
		return err
	}
	if ok && e.OrganizationID == a.OrganizationID && e.Status == "managed" && now.Before(e.StartsAt) {
		out.StartsAt = &e.StartsAt
	}
	if !a.Admin && len(teams) == 0 {
		return nil
	}
	q := s.Table("teams").Where("organization_id=? AND status=?", a.OrganizationID, StatusActive)
	if !a.Admin {
		q.In("id", teams)
	}
	if err = q.Asc("name").Find(&out.LimitTeams); err != nil {
		return err
	}
	q = s.Where("organization_id=?", a.OrganizationID)
	if !a.Admin {
		q.In("team_id", teams)
	}
	return q.OrderBy("CASE WHEN status='pending' THEN 0 ELSE 1 END, created_at DESC").Limit(1000).Find(&out.LimitRequests)
}

// ChangeTeamLimit 校验会话、实时团队与上级授权。申请与最终审批分离；自审、重复决定或旧上限均不能覆盖新预算。
func (db *DB) ChangeTeamLimit(ctx context.Context, by Actor, in TeamLimitInput) (*TeamLimitRequest, error) {
	in.Reason = strings.TrimSpace(in.Reason)
	if !quotaText(in.Reason, 1000, true) {
		return nil, monthlyError("monthly_invalid", "reason")
	}
	var r TeamLimitRequest
	err := db.tx(ctx, func(s *xorm.Session) error {
		a, teams, err := budgetCycleAccess(s, by, in.OrganizationID)
		if err != nil {
			return err
		}
		now := db.BudgetCycleNow()
		if in.Action == "request" {
			if !slices.Contains(teams, in.TeamID) {
				return monthlyError("monthly_forbidden", "team_id")
			}
			t, err := getTeam(ctx, s, in.TeamID)
			if err != nil {
				return err
			}
			if isMonthlyTeam(t.CycleMode) || t.OrganizationID != in.OrganizationID || t.MaxBudget == nil || !budgetCycleAmount(in.Target) || in.Target <= *t.MaxBudget {
				return monthlyError("monthly_invalid", "target")
			}
			pending, err := s.Where("team_id=? AND status='pending'", t.ID).Exist(&TeamLimitRequest{})
			if err != nil {
				return err
			}
			if pending {
				return monthlyError("monthly_conflict", "team_id")
			}
			r = TeamLimitRequest{ID: newID(), OrganizationID: t.OrganizationID, TeamID: t.ID, Requester: by.ID, Original: *t.MaxBudget, Target: in.Target, Reason: in.Reason, Status: "pending", CreatedAt: now}
			if _, err = s.Insert(&r); err != nil {
				return err
			}
		} else {
			if !a.Admin {
				return monthlyError("monthly_forbidden", "team_id")
			}
			if in.Action != "approve" && in.Action != "reject" {
				return monthlyError("monthly_invalid", "action")
			}
			ok, err := s.ID(in.ID).Get(&r)
			if err != nil {
				return err
			}
			if !ok || r.OrganizationID != in.OrganizationID {
				return monthlyError("monthly_not_found", "id")
			}
			if r.Requester == by.ID {
				return monthlyError("quota_approval_self_review", "id")
			}
			if r.Status != "pending" {
				return monthlyError("monthly_conflict", "status")
			}
			r.Status = "rejected"
			if in.Action == "approve" {
				if err = lockTeam(ctx, s, r.TeamID); err != nil {
					return err
				}
				t, err := getTeam(ctx, s, r.TeamID)
				if err != nil {
					return err
				}
				if isMonthlyTeam(t.CycleMode) || t.OrganizationID != r.OrganizationID || t.Status != StatusActive || t.MaxBudget == nil || *t.MaxBudget != r.Original {
					return monthlyError("monthly_conflict", "team_id")
				}
				var membership TeamMembership
				valid, err := s.Where("team_id=? AND user_id=? AND role=?", r.TeamID, r.Requester, TeamAdmin).Get(&membership)
				if err != nil {
					return err
				}
				if !valid {
					return monthlyError("monthly_conflict", "requester")
				}
				if _, _, err = budgetCycleUserTeam(s, r.Requester, r.OrganizationID); err != nil {
					return err
				}
				if _, err = s.ID(r.TeamID).Cols("max_budget").Update(&Team{MaxBudget: &r.Target}); err != nil {
					return err
				}
				if err = validateQuota(s, "team", r.TeamID); err != nil {
					return err
				}
				r.Status = "approved"
			}
			r.Reviewer = by.ID
			r.Note = in.Reason
			r.DecidedAt = &now
			if _, err = s.ID(r.ID).Cols("status", "reviewer", "note", "decided_at").Update(&r); err != nil {
				return err
			}
		}
		return writeAudit(s, by, Audit{Action: "budget_cycle.team_limit." + in.Action, ObjectType: "team", ObjectID: r.TeamID, TeamID: r.TeamID, Detail: map[string]any{"organization_id": r.OrganizationID, "request": r}})
	})
	if err != nil {
		return nil, err
	}
	return &r, nil
}
