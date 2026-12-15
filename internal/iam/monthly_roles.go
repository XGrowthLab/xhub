package iam

import (
	"context"
	"errors"
	"slices"
	"time"

	"xorm.io/xorm"
)

// monthlyRoleAssignment 保存组织角色与用户的绑定；用户离开组织时绑定不会继续授权，读取时实时校验组织关系。
type monthlyRoleAssignment struct {
	ExpiresAt *time.Time `xorm:"'expires_at'"`
	RoleID    string     `xorm:"pk 'role_id'"`
	UserID    string     `xorm:"pk 'user_id'"`
}

// TableName 返回角色成员关联表名；由 xorm 调用，无副作用。
func (monthlyRoleAssignment) TableName() string { return "monthly_role_assignments" }

// monthlyRoleAdmin 要求现有组织/平台管理员管理新业务角色，普通自定义角色不能再委派权限。
// 供全部角色 CRUD 入口复用，返回实时访问快照或权限错误，不写数据库。
func monthlyRoleAdmin(s *xorm.Session, by Actor, orgID string) (*monthlyAccess, error) {
	a, err := monthlyAccessFor(s, by, orgID)
	if err != nil {
		return nil, err
	}
	if !a.Admin {
		return nil, monthlyError("monthly_forbidden", "roles")
	}
	return a, nil
}

// monthlyReadRole 读取指定组织下的角色及绑定；跨组织 ID 按不存在处理，不暴露成员信息。
func monthlyReadRole(s *xorm.Session, orgID, id string) (*MonthlyRole, error) {
	var role MonthlyRole
	ok, err := s.Where("id=? AND organization_id=?", id, orgID).Get(&role)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, monthlyError("monthly_not_found", "role_id")
	}
	role.UserIDs = []string{}
	role.MemberExpiry = map[string]*time.Time{}
	var rows []monthlyRoleAssignment
	if err = s.Where("role_id=?", id).Asc("user_id").Find(&rows); err != nil {
		return nil, err
	}
	for _, r := range rows {
		role.UserIDs = append(role.UserIDs, r.UserID)
		if r.ExpiresAt != nil {
			role.MemberExpiry[r.UserID] = r.ExpiresAt
		}
	}
	return &role, nil
}

// ListMonthlyRoles 列出当前组织角色及绑定；仅组织/平台管理员可调用，失败不返回部分成员信息。
func (db *DB) ListMonthlyRoles(ctx context.Context, by Actor, orgID string) ([]MonthlyRole, error) {
	s := db.session(ctx)
	defer s.Close()
	if _, err := monthlyRoleAdmin(s, by, orgID); err != nil {
		return nil, err
	}
	roles := []MonthlyRole{}
	if err := s.Where("organization_id=?", orgID).Asc("name").Find(&roles); err != nil {
		return nil, err
	}
	for i := range roles {
		r, err := monthlyReadRole(s, orgID, roles[i].ID)
		if err != nil {
			return nil, err
		}
		roles[i] = *r
	}
	return roles, nil
}

// SaveMonthlyRole 创建或按版本完整更新组织角色；roleID 为空创建，非空时同时验证归属和版本。
// 输入仅允许目录内动作及同组织团队，数据库和审计同事务，失败不会部分扩权。
func (db *DB) SaveMonthlyRole(ctx context.Context, by Actor, orgID, roleID string, in MonthlyRoleInput) (*MonthlyRole, error) {
	next, err := validateMonthlyRole(in)
	if err != nil {
		return nil, err
	}
	id := roleID
	if id == "" {
		id = newID()
	}
	next.ID = id
	next.OrganizationID = orgID
	err = db.tx(ctx, func(s *xorm.Session) error {
		if _, err := monthlyRoleAdmin(s, by, orgID); err != nil {
			return err
		}
		for _, g := range next.Grants {
			if err := validateMonthlyTeams(s, orgID, g.TeamIDs); err != nil {
				return err
			}
		}
		action := "monthly.role.create"
		var previous any
		if roleID == "" {
			if in.Revision != 0 {
				return monthlyError("monthly_conflict", "revision")
			}
			next.Revision = 1
			if _, err := s.Insert(next); err != nil {
				return err
			}
		} else {
			cur, err := monthlyReadRole(s, orgID, id)
			if err != nil {
				return err
			}
			if cur.Revision != in.Revision {
				return monthlyError("monthly_conflict", "revision")
			}
			previous = cur
			next.Revision = cur.Revision + 1
			next.CreatedAt = cur.CreatedAt
			action = "monthly.role.update"
			if _, err = s.ID(id).Cols("name", "grants", "expires_at", "revision", "updated_at").Update(next); err != nil {
				return err
			}
		}
		return writeAudit(s, by, Audit{Action: action, ObjectType: "monthly_role", ObjectID: id, Detail: map[string]any{"organization_id": orgID, "before": previous, "after": next}})
	})
	if err != nil {
		if errors.Is(err, ErrConflict) {
			return nil, monthlyError("monthly_conflict", "name")
		}
		return nil, err
	}
	s := db.session(ctx)
	defer s.Close()
	return monthlyReadRole(s, orgID, id)
}

// DeleteMonthlyRole 删除指定版本角色并撤销绑定；仅影响新业务权限，不改变账号、团队角色、预算或账单。
// 删除、关联清理和审计原子提交，旧版本或跨组织目标拒绝。
func (db *DB) DeleteMonthlyRole(ctx context.Context, by Actor, orgID, id string, revision int64) error {
	return db.tx(ctx, func(s *xorm.Session) error {
		if _, err := monthlyRoleAdmin(s, by, orgID); err != nil {
			return err
		}
		cur, err := monthlyReadRole(s, orgID, id)
		if err != nil {
			return err
		}
		if cur.Revision != revision {
			return monthlyError("monthly_conflict", "revision")
		}
		if _, err = s.ID(id).Delete(new(MonthlyRole)); err != nil {
			return err
		}
		return writeAudit(s, by, Audit{Action: "monthly.role.delete", ObjectType: "monthly_role", ObjectID: id, Detail: map[string]any{"organization_id": orgID, "before": cur}})
	})
}

// AssignMonthlyRole 以完整用户列表替换角色绑定并推进版本；空列表撤销全部绑定。
// 只接受当前组织内活跃成员，事务内校验操作者、目标版本和每个用户，避免部分分配与并发覆盖。
func (db *DB) AssignMonthlyRole(ctx context.Context, by Actor, orgID, id string, userIDs []string, revision int64) (*MonthlyRole, error) {
	return db.AssignRoleExpiries(ctx, by, orgID, id, userIDs, revision, nil)
}

// AssignRoleExpiries 写入每位成员的授权失效时间。未传字段沿用旧值，显式 null 可移除单人的期限。过期授权保留作审计。
func (db *DB) AssignRoleExpiries(ctx context.Context, by Actor, orgID, id string, userIDs []string, revision int64, expires map[string]*time.Time) (*MonthlyRole, error) {
	ids, err := monthlyIDs(userIDs, 10000, "user_ids")
	if err != nil {
		return nil, err
	}
	err = db.tx(ctx, func(s *xorm.Session) error {
		if _, err := monthlyRoleAdmin(s, by, orgID); err != nil {
			return err
		}
		cur, err := monthlyReadRole(s, orgID, id)
		if err != nil {
			return err
		}
		if cur.Revision != revision {
			return monthlyError("monthly_conflict", "revision")
		}
		if len(ids) > 0 {
			members, err := monthlyMembers(s, orgID, nil, ids)
			if err != nil {
				return err
			}
			if len(members) != len(ids) {
				return monthlyError("monthly_invalid", "user_ids")
			}
		}
		for user := range expires {
			if !slices.Contains(ids, user) {
				return monthlyError("monthly_invalid", "member_expiry")
			}
		}
		previous := append([]string{}, cur.UserIDs...)
		nextExpiry := map[string]*time.Time{}
		if _, err = s.Where("role_id=?", id).Delete(new(monthlyRoleAssignment)); err != nil {
			return err
		}
		for _, userID := range ids {
			at, ok := expires[userID]
			if !ok {
				at = cur.MemberExpiry[userID]
			}
			nextExpiry[userID] = at
			if _, err = s.Insert(&monthlyRoleAssignment{RoleID: id, UserID: userID, ExpiresAt: at}); err != nil {
				return err
			}
		}
		cur.Revision++
		if _, err = s.ID(id).Cols("revision", "updated_at").Update(cur); err != nil {
			return err
		}
		return writeAudit(s, by, Audit{Action: "monthly.role.assign", ObjectType: "monthly_role", ObjectID: id, Detail: map[string]any{"organization_id": orgID, "before": previous, "after": ids, "before_expiry": cur.MemberExpiry, "expiry": nextExpiry, "revision": cur.Revision}})
	})
	if err != nil {
		return nil, err
	}
	s := db.session(ctx)
	defer s.Close()
	return monthlyReadRole(s, orgID, id)
}
