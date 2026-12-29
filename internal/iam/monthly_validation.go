package iam

import (
	"math"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

var monthlyActions = []string{"form.read", "form.write", "form.publish", "entry.read", "entry.supplement", "entry.export", "usage.export", "quota.request", "quota.review", "quota.configure", "quota.delegate", "quota.reassign", "cycle.confirm", "cycle.read", "pool.allocate", "entry.verify", "pool.request", "pool.read", "workflow.manage", "model.read"}
var monthlyOptionID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`)

// monthlyError 创建可由 HTTP 层按 code/field 翻译的领域错误；不把用户输入拼入错误文本。
func monthlyError(code, field string) error { return &MonthlyError{Code: code, Field: field} }

// monthlyIDs 规范化范围 ID，拒绝空白、重复、过长及超限值；用于草稿和角色输入，不修改调用方切片。
func monthlyIDs(ids []string, limit int, field string) ([]string, error) {
	out := make([]string, 0, len(ids))
	seen := map[string]bool{}
	if len(ids) > limit {
		return nil, monthlyError("monthly_invalid", field)
	}
	for _, id := range ids {
		if strings.TrimSpace(id) != id || id == "" || len(id) > 128 || seen[id] {
			return nil, monthlyError("monthly_invalid", field)
		}
		seen[id] = true
		out = append(out, id)
	}
	return out, nil
}

// validateMonthlyForm 校验并复制草稿配置；由新建/编辑入口调用，时间使用绝对时刻，不按服务器本地时区解释。
// 返回规范化表单或字段错误；允许历史周期，发布后不能修改，本函数不写库。
func validateMonthlyForm(in MonthlyFormInput) (*MonthlyForm, error) {
	if in.Studio && (in.Linked || in.Timezone != "Asia/Shanghai") {
		return nil, monthlyError("monthly_invalid", "timezone")
	}
	if strings.TrimSpace(in.Title) == "" || utf8.RuneCountInString(in.Title) > 200 {
		return nil, monthlyError("monthly_invalid", "title")
	}
	if utf8.RuneCountInString(in.Description) > 4000 {
		return nil, monthlyError("monthly_invalid", "description")
	}
	loc, err := time.LoadLocation(in.Timezone)
	if err != nil || in.Timezone == "" || in.Timezone == "Local" {
		return nil, monthlyError("monthly_invalid", "timezone")
	}
	month, err := time.Parse("2006-01", in.Month)
	if err != nil || month.Format("2006-01") != in.Month {
		return nil, monthlyError("monthly_invalid", "month")
	}
	if in.OpensAt.IsZero() || in.ClosesAt.IsZero() || !in.OpensAt.Before(in.ClosesAt) {
		return nil, monthlyError("monthly_invalid", "closes_at")
	}
	if in.PeriodStart.IsZero() || in.PeriodEnd.IsZero() || !in.PeriodStart.Before(in.PeriodEnd) || in.ClosesAt.After(in.PeriodStart) || (!in.CustomWindow && in.PeriodEnd.Sub(in.PeriodStart) > 62*24*time.Hour) || in.PeriodStart.In(loc).Format("2006-01") != in.Month {
		return nil, monthlyError("monthly_invalid", "period_start")
	}
	if len(in.Options) < 1 || len(in.Options) > 20 {
		return nil, monthlyError("monthly_invalid", "options")
	}
	seen := map[string]bool{}
	opts := make([]MonthlyOption, 0, len(in.Options))
	for _, o := range in.Options {
		if !monthlyOptionID.MatchString(o.ID) || seen[o.ID] || strings.TrimSpace(o.Label) == "" || utf8.RuneCountInString(o.Label) > 200 {
			return nil, monthlyError("monthly_invalid", "options")
		}
		seen[o.ID] = true
		if !quotaText(o.Note, 500, false) || !quotaText(o.ReimbursementText, 300, false) || (o.PoolUSD != nil && !budgetCycleAmount(*o.PoolUSD)) {
			return nil, monthlyError("monthly_invalid", "options")
		}
		if in.Linked && o.AmountUSD == nil {
			return nil, monthlyError("monthly_invalid", "amount_usd")
		}
		if o.Reimbursement != nil {
			value := *o.Reimbursement
			if !budgetCycleAmount(value) {
				return nil, monthlyError("monthly_invalid", "reimbursement_usd")
			}
			o.Reimbursement = &value
		}
		if o.AmountUSD != nil {
			v := *o.AmountUSD
			if v < 0 || math.IsNaN(v) || math.IsInf(v, 0) || v > 1e12 {
				return nil, monthlyError("monthly_invalid", "amount_usd")
			}
			o.AmountUSD = &v
		}
		opts = append(opts, o)
	}
	if !seen[in.DefaultOptionID] && !(in.Studio && in.DefaultOptionID == "") {
		return nil, monthlyError("monthly_invalid", "default_option_id")
	}
	teams, err := monthlyIDs(in.TeamIDs, 10000, "team_ids")
	if err != nil {
		return nil, err
	}
	users, err := monthlyIDs(in.UserIDs, 10000, "user_ids")
	if err != nil {
		return nil, err
	}
	return &MonthlyForm{Studio: in.Studio, Linked: in.Linked, Title: in.Title, Description: in.Description, Month: in.Month, Timezone: in.Timezone, OpensAt: in.OpensAt, ClosesAt: in.ClosesAt, PeriodStart: in.PeriodStart, PeriodEnd: in.PeriodEnd, Options: opts, DefaultOptionID: in.DefaultOptionID, TeamIDs: teams, UserIDs: users}, nil
}

// validateMonthlyRole 校验自定义角色的名称及动作范围；返回独立副本，未知权限绝不降级为更宽范围。
// 角色保存入口调用，无数据库副作用；同一动作可以有多个独立授权范围。
func validateMonthlyRole(in MonthlyRoleInput) (*MonthlyRole, error) {
	if strings.TrimSpace(in.Name) == "" || utf8.RuneCountInString(in.Name) > 100 {
		return nil, monthlyError("monthly_invalid", "name")
	}
	if len(in.Grants) < 1 || len(in.Grants) > 50 {
		return nil, monthlyError("monthly_invalid", "grants")
	}
	grants := make([]MonthlyGrant, 0, len(in.Grants))
	for _, g := range in.Grants {
		if !slices.Contains(monthlyActions, g.Action) || (g.Action == "workflow.manage" && len(g.TeamIDs) > 0) {
			return nil, monthlyError("monthly_invalid", "action")
		}
		ids, err := monthlyIDs(g.TeamIDs, 10000, "team_ids")
		if err != nil {
			return nil, err
		}
		grants = append(grants, MonthlyGrant{Action: g.Action, TeamIDs: ids})
	}
	if in.ExpiresAt != nil && !in.ExpiresAt.After(time.Now()) {
		return nil, monthlyError("monthly_invalid", "expires_at")
	}
	return &MonthlyRole{ExpiresAt: in.ExpiresAt, Name: in.Name, Grants: grants}, nil
}

// monthlyFormState 根据服务端当前时刻派生状态；截止点采用半开区间，避免定时任务延迟放行。
func monthlyFormState(f *MonthlyForm, now time.Time) string {
	if f.Voided {
		return "voided"
	}
	if f.Status != "published" {
		return "draft"
	}
	if now.Before(f.OpensAt) {
		return "upcoming"
	}
	if !now.Before(f.ClosesAt) {
		return "closed"
	}
	return "open"
}

// monthlyEffectiveEntry 为未填写行填充默认选项展示，不修改存储的原始答案或填写状态。
func monthlyEffectiveEntry(f *MonthlyForm, e *MonthlyEntry) {
	e.EffectiveOptionID = e.OptionID
	if e.EffectiveOptionID == "" {
		e.EffectiveOptionID = f.DefaultOptionID
	}
	for _, o := range f.Options {
		if o.ID == e.EffectiveOptionID {
			e.OptionLabel = o.Label
			e.AmountUSD = o.AmountUSD
			return
		}
	}
}
