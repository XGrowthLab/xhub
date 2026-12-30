package iam

import (
	"encoding/json"
	"fmt"

	"xorm.io/xorm"
)

// monthlyNotice 随发布、到账或审批事务批量写入站内信。参数依次为事务、组织、事件、落点、去重标识和收件人。
// 只保存站内定位所需编号，标题、金额和审批意见必须在目标页重新鉴权。空名单不写入，异常交给调用方回滚。
func monthlyNotice(s *xorm.Session, org, event, target, key string, recipients ...string) error {
	if len(recipients) == 0 {
		return nil
	}
	ids, err := json.Marshal(recipients)
	if err != nil {
		return err
	}
	_, err = s.Exec(`INSERT INTO user_notifications(id,user_id,type,event_key,data)
 SELECT ?::text || ':' || u.id,u.id,'monthly',?,
 jsonb_build_object('organization_id',?::text,'event',?::text,'target',?::text)
 FROM jsonb_array_elements_text(?::jsonb) AS u(id)
 WHERE u.id<>''
 ON CONFLICT(user_id,event_key) DO NOTHING`, newID(), "monthly:"+event+":"+key, org, event, target, string(ids))
	return err
}

// ticketNotice 根据命令执行后的真实状态投递待办或结果。接收同一事务和已保存单据，返回写入错误。
// 多人节点只在首次进入或改派时通知当前席位，按节点与收件人去重。撤回、终止和空路径不产生虚假到账通知。
func ticketNotice(s *xorm.Session, t *CycleTicket) error {
	switch t.State {
	case "pending":
		b := t.Payload
		if b.Index < 0 || b.Index >= len(b.Steps) {
			return nil
		}
		return monthlyNotice(s, t.Org, "review", t.ID, fmt.Sprintf("%s:%d", t.ID, b.Index), b.Steps[b.Index].Reviewers...)
	case "applied", "approved", "rejected", "failed":
		return monthlyNotice(s, t.Org, t.State, t.ID, t.ID, t.Requester)
	}
	return nil
}

// directCreditNotice 在即时或预约直发成功后通知个人。参数为写入事务和最终流水，返回投递错误。
// 团队入账、预约未生效和审批提额不重复提醒，直发没有表单落点时打开本人钱包。
func directCreditNotice(s *xorm.Session, issue *creditIssue) error {
	if issue.Kind != "direct" || issue.Member == "" || issue.State != "applied" || issue.Personal <= 0 {
		return nil
	}
	return monthlyNotice(s, issue.Org, "direct", "", issue.ID, issue.Member)
}
