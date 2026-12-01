package reconciliation

import (
	"context"
	"github.com/sunqirui1987/xhub/internal/iam"
)

// audit 在调用方的绑定事务里追加受控元数据；任何失败统一为存储错误，不能先返回业务成功。
// 后台任务没有会话时使用 system 身份；请求处理器每次克隆 Service 注入当前管理员，避免身份串用。
func (s *Service) audit(ctx context.Context, action, kind, key string, detail map[string]any) error {
	if err := s.Store.AppendAudit(ctx, iam.Actor{ID: s.Actor.ID, Kind: s.Actor.Kind}, iam.Audit{Action: "reconciliation." + action, ObjectType: kind, ObjectID: key, Detail: detail}); err != nil {
		return failure("storage", 500)
	}
	return nil
}

// sourceAuditDetail 白名单保存范围和可读名称；永不复制来源密文、访问/刷新令牌或地址路径。
func sourceAuditDetail(src Source) map[string]any {
	return map[string]any{"object_name": src.Name, "platform": src.Platform, "account_id": src.AccountID, "supplier_ids": src.SupplierIDs, "supplier_names": src.SupplierNames, "upstream_key_ids": src.UpstreamKeyIDs, "timezone": src.Timezone, "source_revision": SourceScopeRevision(src), "has_credential": src.HasCredential, "has_refresh_token": src.HasRefreshToken}
}

// ExportRun 在输出证据前持久化导出审计；审计失败返回错误，调用方不能发送附件响应。
// 原批次保持不可变，人工处理历史使用独立接口读取，避免改写历史文件哈希。
func (s *Service) ExportRun(ctx context.Context, key string) (Run, error) {
	run, err := s.GetRun(key)
	if err != nil {
		return Run{}, err
	}
	if err = s.audit(ctx, "run.export", "reconciliation_run", key, map[string]any{"source_id": run.SourceID, "record_count": run.RecordCount}); err != nil {
		return Run{}, err
	}
	return run, nil
}

// AuditVerification 记录一次已完成的连接能力读取；网络发生在锁外，审计成功后才对外报告验证成功。
func (s *Service) AuditVerification(ctx context.Context, key string, capability Capability) error {
	return s.audit(ctx, "source.verify", "reconciliation_source", key, map[string]any{"level": capability.Level, "sample_count": capability.SampleCount})
}
