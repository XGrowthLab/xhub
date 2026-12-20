package iam

import (
	"errors"
	"time"

	"xorm.io/xorm"
)

// automaticPart 保存一个实际参与发放的表单选项，与个人合并上限分开，便于按表追溯及重试。
type automaticPart struct {
	award   monthlyAward
	amount  float64
	source  string
	problem string
}

// automaticChoice 在到期事务内解析最终答卷或默认项，核对发布者当前权限及成员归属。
// 传入冻结表单、答卷、当前个人周期及业务时钟，返回单表明细。无法匹配时只保留失败原因，绝不回退到固定额度。
func automaticChoice(f *MonthlyForm, e MonthlyEntry, p BudgetCyclePeriod, access *monthlyAccess, now time.Time) automaticPart {
	monthlyEffectiveEntry(f, &e)
	item := automaticPart{award: monthlyAward{FormID: f.ID, UserID: e.UserID, EntryRevision: e.Revision, OptionID: e.EffectiveOptionID, Revision: 1, Decision: "automatic", PolicyRevision: p.PolicyRevision, AppliedAt: &now}, source: e.Source}
	if e.OptionID == "" {
		item.source = "default"
	}
	if e.AmountUSD != nil {
		item.amount = *e.AmountUSD
	}
	switch {
	case !f.PeriodStart.Equal(p.StartAt) || !f.PeriodEnd.Equal(p.EndAt) || now.Before(f.ClosesAt) || now.Before(p.StartAt) || !now.Before(p.EndAt):
		item.problem = "monthly_cycle_mismatch"
	case access == nil || !access.allows("cycle.confirm", e.TeamID) || !access.allows("form.publish", e.TeamID):
		item.problem = "monthly_forbidden"
	case e.TeamID == "" || e.TeamID != p.TeamID:
		item.problem = "monthly_cycle_member"
	case e.AmountUSD == nil || !budgetCycleAmount(item.amount):
		item.problem = "monthly_invalid"
	}
	return item
}

// automaticGroups 对本次待发个人周期批量读取同一期已发布表单，按用户归组。仅发布时明确登记的表单参与，
// 库错误交由调度器重试，发布人失权保留业务阻断。普通问卷、已撤销和迁移前的表沿用各自流程。
func automaticGroups(s *xorm.Session, periods []BudgetCyclePeriod, now time.Time) (map[string][]automaticPart, error) {
	out := map[string][]automaticPart{}
	if len(periods) == 0 {
		return out, nil
	}
	first := periods[0]
	var forms []MonthlyForm
	if err := s.Where("organization_id=? AND period_start=? AND period_end=? AND status='published' AND studio AND linked AND NOT voided AND auto_publisher<>''", first.OrganizationID, first.StartAt, first.EndAt).Asc("id").Find(&forms); err != nil {
		return nil, err
	}
	people := map[string]*BudgetCyclePeriod{}
	for i := range periods {
		people[periods[i].UserID] = &periods[i]
	}
	publishers := map[string]*monthlyAccess{}
	for i := range forms {
		f := &forms[i]
		// 同月同秒发布的方案按来源单独结算，旧合并台账只接收未指定自然月的原表。
		if formCreditRef(*f) != first.CreditRef {
			continue
		}
		if _, ok := publishers[f.AutoPublisher]; !ok {
			a, err := monthlyAccessFor(s, Actor{Kind: "session", ID: f.AutoPublisher}, first.OrganizationID)
			var reason *MonthlyError
			if err != nil && !errors.As(err, &reason) {
				return nil, err
			}
			publishers[f.AutoPublisher] = a
		}
		var entries []MonthlyEntry
		if err := s.Where("form_id=?", f.ID).Find(&entries); err != nil {
			return nil, err
		}
		for _, e := range entries {
			if p, ok := people[e.UserID]; ok {
				// 到点无团队或已转组时按发布时的归属冻结待发台账；投影前另核实当前唯一团队。
				// 恢复原团队后重试可以继续，绝不把原团队的额度下发给新团队。
				if len(out[e.UserID]) == 0 && p.Status == "blocked" && p.TeamID != e.TeamID {
					p.TeamID, p.TeamName = e.TeamID, e.TeamName
					if _, err := s.ID(p.ID).Cols("team_id", "team_name").Update(p); err != nil {
						return nil, err
					}
				}
				out[e.UserID] = append(out[e.UserID], automaticChoice(f, e, *p, publishers[f.AutoPublisher], now))
			}
		}
	}
	return out, nil
}

// combinedAutomatic 将一人的同周期多份权益相加。返回个人基础额度及首个阻断原因，一份失效即暂停该人全部发放，禁止只发一半。
func combinedAutomatic(parts []automaticPart) (float64, string) {
	if len(parts) == 0 {
		return 0, "monthly_invalid"
	}
	total := 0.0
	for _, part := range parts {
		if part.problem != "" {
			return 0, part.problem
		}
		total += part.amount
		if !budgetCycleAmount(total) {
			return 0, "budget_cycle_allocation"
		}
	}
	return total, ""
}

// issueAutomatic 在组织写锁内将自动表逐人合并后一次校验预算树，写入个人额度、各表权益和回执。
// 只处理本轮仍待发的周期。业务阻断由已有退避调度自动复查，已生效周期不再入队。写入异常回滚整笔事务。
func issueAutomatic(s *xorm.Session, periods []BudgetCyclePeriod, groups map[string][]automaticPart, now time.Time) error {
	if len(groups) == 0 {
		return nil
	}
	var ready []BudgetCyclePeriod
	awards := map[string][]monthlyAward{}
	indexes := map[string]int{}
	for i := range periods {
		p := &periods[i]
		parts, ok := groups[p.UserID]
		if !ok || p.Status != "blocked" {
			continue
		}
		indexes[p.ID] = i
		total, reason := combinedAutomatic(parts)
		if reason != "" {
			p.Reason = reason
			if _, err := s.ID(p.ID).Cols("reason").Update(p); err != nil {
				return err
			}
			continue
		}
		p.BaseBudget = total
		ready = append(ready, *p)
		for _, part := range parts {
			awards[p.ID] = append(awards[p.ID], part.award)
		}
	}
	if len(ready) > 0 {
		if err := projectPeriodAwards(s, ready, awards); err != nil {
			return err
		}
		for i := range ready {
			// 总量受阻时按人隔离故障，不能让其他团队随一名无效成员停发。单人的多份表仍在同一保存点。
			if len(ready) > 1 && ready[i].Status == "blocked" {
				if err := projectPeriodAwards(s, ready[i:i+1], awards); err != nil {
					return err
				}
			}
			periods[indexes[ready[i].ID]] = ready[i]
		}
	}
	for _, p := range periods {
		if _, ok := indexes[p.ID]; !ok {
			continue
		}
		state := "failed"
		if p.Status == "active" {
			state = "applied"
			for _, aw := range awards[p.ID] {
				if err := creditPlanIssue(s, p, aw, now); err != nil {
					return err
				}
			}
		}
		for _, part := range groups[p.UserID] {
			// 同一张表共用稳定批次。保留第一次失败时间，状态变化另记审计，轮询不会不断追加失败记录。
			batch := quotaFingerprint("auto", part.award.FormID, p.StartAt.UTC())
			result, err := s.Exec(`INSERT INTO cycle_dispatches(batch,form_id,user_id,actor,reason,amount,state,detail,created_at,updated_at)
     VALUES (?,?,?,'system',?,?,?,?,?,?)
     ON CONFLICT(batch,form_id,user_id) DO UPDATE SET state=excluded.state,detail=excluded.detail,updated_at=excluded.updated_at,
       reason=excluded.reason,amount=excluded.amount
     WHERE cycle_dispatches.state='failed' AND (cycle_dispatches.detail<>excluded.detail OR cycle_dispatches.state<>excluded.state)`,
				batch, part.award.FormID, p.UserID, part.source, part.amount, state, p.Reason, now, now)
			if err != nil {
				return err
			}
			n, err := result.RowsAffected()
			if err != nil {
				return err
			}
			if n > 0 && state == "failed" {
				if err = writeAudit(s, Actor{Kind: "system"}, Audit{Action: "monthly.benefit.blocked", ObjectType: "monthly_entry", ObjectID: part.award.FormID + ":" + p.UserID, TeamID: p.TeamID, Detail: map[string]any{"organization_id": p.OrganizationID, "period_id": p.ID, "reason": p.Reason, "batch": batch}}); err != nil {
					return err
				}
			}
		}
	}
	return nil
}
