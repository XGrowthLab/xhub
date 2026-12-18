-- 周期规则只控制显式成员的个人额度；组织、团队、项目和密钥继续使用原有预算模式。
CREATE TABLE IF NOT EXISTS budget_cycle_policies (
 organization_id TEXT PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
 schedule JSONB NOT NULL, default_budget NUMERIC NOT NULL CHECK(default_budget>=0),
 user_ids JSONB NOT NULL, overrides JSONB NOT NULL,
 revision BIGINT NOT NULL CHECK(revision>0), enabled BOOLEAN NOT NULL,
 effective_at TIMESTAMPTZ NOT NULL, next_run_at TIMESTAMPTZ NOT NULL, updated_at TIMESTAMPTZ NOT NULL,
 last_attempt_at TIMESTAMPTZ
);
-- 兼容已创建周期表的实例；退避只保护未生效失败批次，不构成授权或余额缓存。
ALTER TABLE budget_cycle_policies ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ;
CREATE TABLE IF NOT EXISTS budget_cycle_enrollments (
 user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
 organization_id TEXT NOT NULL,
 starts_at TIMESTAMPTZ NOT NULL, status TEXT NOT NULL CHECK(status IN ('managed','stopped'))
);
CREATE INDEX IF NOT EXISTS budget_cycle_enrollments_org ON budget_cycle_enrollments(organization_id);
-- 人员快照不外键级联至用户/团队，账号和部门删除后仍保留财务历史。
CREATE TABLE IF NOT EXISTS budget_cycle_periods (
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, user_id TEXT NOT NULL,
 name TEXT NOT NULL, email TEXT NOT NULL, team_id TEXT NOT NULL, team_name TEXT NOT NULL, timezone TEXT NOT NULL,
 start_at TIMESTAMPTZ NOT NULL, end_at TIMESTAMPTZ NOT NULL CHECK(end_at>start_at),
 base_budget NUMERIC NOT NULL CHECK(base_budget>=0), adjustment NUMERIC NOT NULL DEFAULT 0,
 policy_revision BIGINT NOT NULL, revision BIGINT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('active','blocked','closed','stopped')), reason TEXT NOT NULL DEFAULT '',
 UNIQUE(organization_id,user_id,start_at)
);
CREATE INDEX IF NOT EXISTS budget_cycle_periods_org_time ON budget_cycle_periods(organization_id,start_at DESC,user_id);
CREATE TABLE IF NOT EXISTS budget_cycle_adjustments (
 id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, period_id TEXT NOT NULL REFERENCES budget_cycle_periods(id),
 idempotency_key TEXT NOT NULL, amount NUMERIC NOT NULL, reason TEXT NOT NULL, actor_id TEXT NOT NULL,
 expected_revision BIGINT NOT NULL, created_at TIMESTAMPTZ NOT NULL,
 UNIQUE(organization_id,idempotency_key)
);

-- 导出是不可变财务快照，不随配置、成员或组织删除。
CREATE TABLE IF NOT EXISTS budget_cycle_exports (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, version BIGINT NOT NULL, actor_id TEXT NOT NULL, snapshot TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL, UNIQUE(organization_id,version));

-- 已发布期执行后停止，旧规则保持空值。
ALTER TABLE budget_cycle_policies ADD COLUMN IF NOT EXISTS stop_after TIMESTAMPTZ;

-- 团队只能有一个实际准入上限。未选择周期模式时保留现有累计预算，不回填或推测历史值。
ALTER TABLE teams ADD COLUMN IF NOT EXISTS cycle_mode TEXT NOT NULL DEFAULT '';
ALTER TABLE teams ADD COLUMN IF NOT EXISTS cycle_fixed NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE teams ADD COLUMN IF NOT EXISTS cycle_version BIGINT NOT NULL DEFAULT 0;
ALTER TABLE teams ADD COLUMN IF NOT EXISTS cycle_original NUMERIC;
ALTER TABLE teams ADD COLUMN IF NOT EXISTS budget_period_start TIMESTAMPTZ;
ALTER TABLE teams ADD COLUMN IF NOT EXISTS cycle_carried NUMERIC NOT NULL DEFAULT 0;
CREATE TABLE IF NOT EXISTS cycle_pool_history (
 org TEXT NOT NULL, team TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
 observed TIMESTAMPTZ NOT NULL, starts TIMESTAMPTZ NOT NULL,
 ceiling NUMERIC, assigned NUMERIC NOT NULL, mode TEXT NOT NULL,
 PRIMARY KEY (org,team,observed)
);

-- 旧组织保留已保存的日历。显式切换后，一次性周期到期只关账，不生成下一期。
ALTER TABLE budget_cycle_policies ADD COLUMN IF NOT EXISTS manual_end TIMESTAMPTZ;

-- 手动期次按组织和开始时间寻址。独立版本用于确认与执行，组织策略仅保留最近一次唤醒时间。
CREATE TABLE IF NOT EXISTS budget_cycle_windows (
 organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 start_at TIMESTAMPTZ NOT NULL, end_at TIMESTAMPTZ NOT NULL CHECK(end_at>start_at),
 revision BIGINT NOT NULL CHECK(revision>0), PRIMARY KEY (organization_id,start_at)
);
