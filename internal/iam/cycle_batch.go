package iam

import (
	"time"
	"xorm.io/xorm"
)

// batchChecks 对一笔事务内可用的审批结论建立索引。仅保存行指纹，不把其他团队申请人或金额返回浏览器。
type batchChecks struct {
	scopes  map[string]bool
	records map[string]string
}

// batchProof 计算待发放的不可变内容。跨越生效日仍有效，但表单、方案版本、个人选择、部门变化必须重新审批。
func batchProof(f *MonthlyForm, user, team string, revision int64) string {
	return quotaFingerprint("batch", f.ID, []any{f.Revision, f.TemplateID, user, team, revision})
}

// loadBatchChecks 读取组织当前启用的批次规则和有效审批；流程切换只影响新单，旧单仍按提交时的规则处理。
func loadBatchChecks(s *xorm.Session, org string, now time.Time) (batchChecks, error) {
	checks := batchChecks{scopes: map[string]bool{}, records: map[string]string{}}
	var links []CycleLink
	if err := s.Where("org=? AND trigger_name='batch'", org).Find(&links); err != nil {
		return checks, err
	}
	if len(links) == 0 {
		return checks, nil
	}
	for _, l := range links {
		checks.scopes[l.Scope] = true
	}
	var tickets []CycleTicket
	if err := s.Where("org=? AND kind='batch' AND end_at>? AND state IN ('pending','approved','failed')", org, now).Find(&tickets); err != nil {
		return checks, err
	}
	for _, t := range tickets {
		for _, key := range t.Payload.Rows {
			checks.records[key] = t.State
		}
	}
	return checks, nil
}

// state 仅配置了批次审批的范围需要审批。未签、驳回和已变动的行不会沿用旧票。
func (c batchChecks) state(form, team, proof string) string {
	if !(c.scopes["org"] || c.scopes["form:"+form] || c.scopes["team:"+team]) {
		return ""
	}
	if v := c.records[proof]; v != "" {
		return v
	}
	return "required"
}
