-- 审批默认关闭；规则、申请及审批日志不级联删除，保留财务追溯事实。
CREATE TABLE IF NOT EXISTS quota_approval_policies (
 organization_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE, enabled BOOLEAN NOT NULL,
 notifications_enabled BOOLEAN NOT NULL, revision BIGINT NOT NULL CHECK(revision>0),
 steps JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL
);
CREATE TABLE IF NOT EXISTS quota_approval_delegations (
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, principal_id TEXT NOT NULL, delegate_id TEXT NOT NULL,
 team_ids JSONB NOT NULL, starts_at TIMESTAMPTZ NOT NULL, ends_at TIMESTAMPTZ NOT NULL CHECK(ends_at>starts_at),
 enabled BOOLEAN NOT NULL, revision BIGINT NOT NULL, updated_at TIMESTAMPTZ NOT NULL,
 CHECK(principal_id<>delegate_id)
);
CREATE INDEX IF NOT EXISTS quota_approval_delegations_principal ON quota_approval_delegations(organization_id,principal_id,delegate_id);
CREATE TABLE IF NOT EXISTS quota_approval_requests (
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, period_id TEXT NOT NULL, user_id TEXT NOT NULL,
 name TEXT NOT NULL, email TEXT NOT NULL, team_id TEXT NOT NULL, team_name TEXT NOT NULL,
 period_start TIMESTAMPTZ NOT NULL, period_end TIMESTAMPTZ NOT NULL,
 original_budget NUMERIC NOT NULL, target_budget NUMERIC NOT NULL CHECK(target_budget>original_budget), reason TEXT NOT NULL,
 policy_revision BIGINT NOT NULL, policy_snapshot JSONB NOT NULL, period_revision BIGINT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('pending','execution_failed','applied','rejected','withdrawn','expired')),
 revision BIGINT NOT NULL, current_step INTEGER NOT NULL, steps JSONB NOT NULL, history JSONB NOT NULL,
 failure_code TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS quota_approval_requests_org ON quota_approval_requests(organization_id,created_at DESC);
CREATE INDEX IF NOT EXISTS quota_approval_requests_owner ON quota_approval_requests(organization_id,user_id,period_id);
CREATE TABLE IF NOT EXISTS quota_approval_commands (
 organization_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, actor_id TEXT NOT NULL, request_id TEXT NOT NULL,
 fingerprint TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL,
 PRIMARY KEY(organization_id,idempotency_key)
);
-- 通知投递在业务事务之外重试；唯一事件键防重复，失败退避不改变审批结论。
CREATE TABLE IF NOT EXISTS quota_approval_outbox (
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, request_id TEXT NOT NULL, recipient_id TEXT NOT NULL,
 event_key TEXT NOT NULL UNIQUE, data JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL,
 attempts INTEGER NOT NULL DEFAULT 0, retry_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS quota_approval_outbox_retry ON quota_approval_outbox(retry_at,created_at);
