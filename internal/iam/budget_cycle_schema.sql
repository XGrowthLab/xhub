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
 consumed NUMERIC NOT NULL DEFAULT 0, automatic BOOLEAN NOT NULL DEFAULT false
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

-- 手动期次按组织和完整起止时间寻址。独立版本用于确认与执行，组织策略仅保留最近一次唤醒时间。
CREATE TABLE IF NOT EXISTS budget_cycle_windows (
 organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 start_at TIMESTAMPTZ NOT NULL, end_at TIMESTAMPTZ NOT NULL CHECK(end_at>start_at),
 revision BIGINT NOT NULL CHECK(revision>0), PRIMARY KEY (organization_id,start_at,end_at)
);

-- 日期模板和执行区间分开保存可见性。升级时原手工日期继续可用，已复制的发放凭据不随模板删除。
ALTER TABLE budget_cycle_windows ADD COLUMN IF NOT EXISTS is_preset boolean NOT NULL DEFAULT true;

-- 相同起点可以有不同结束时间，旧手工凭据和新自动权益使用独立台账。仅首次迁移替换原来的两项唯一约束。
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='budget_cycle_windows'::regclass AND contype='p' AND cardinality(conkey)=2) THEN
   ALTER TABLE budget_cycle_windows DROP CONSTRAINT budget_cycle_windows_pkey, ADD PRIMARY KEY(organization_id,start_at,end_at);
 END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='budget_cycle_periods'::regclass AND attname='consumed' AND NOT attisdropped) THEN
   ALTER TABLE budget_cycle_periods ADD COLUMN consumed NUMERIC NOT NULL DEFAULT 0, ADD COLUMN automatic BOOLEAN NOT NULL DEFAULT false,
     DROP CONSTRAINT IF EXISTS budget_cycle_periods_organization_id_user_id_start_at_key;
   -- 原版本不允许重叠。保留已消费值和自动表标识，不按当前配置重发历史权益。
   UPDATE budget_cycle_periods p SET
     consumed=COALESCE((SELECT SUM(u.cost) FROM usage_events u WHERE u.organization_id=p.organization_id AND u.user_id=p.user_id AND u.ts>=p.start_at AND u.ts<p.end_at),0),
     automatic=EXISTS(SELECT 1 FROM monthly_awards a WHERE a.period_id=p.id AND a.decision='automatic')
      OR EXISTS (SELECT 1 FROM monthly_forms f JOIN monthly_entries e ON e.form_id=f.id WHERE f.organization_id=p.organization_id AND f.period_start=p.start_at AND f.period_end=p.end_at AND e.user_id=p.user_id AND f.auto_publisher<>'' AND f.status='published' AND NOT f.voided)
     WHERE p.status IN ('active','blocked');
 END IF;
END $$;
-- 自然月额度的发放来源也是唯一键。保留空来源兼容原手工台账，同秒多笔发放仍独立结算。
ALTER TABLE budget_cycle_periods ADD COLUMN IF NOT EXISTS credit_ref TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS cycle_credit_term ON budget_cycle_periods(organization_id,user_id,start_at,end_at,automatic,credit_ref);
DROP INDEX IF EXISTS cycle_member_term;

-- 迁移由平台管理员在组织内显式开启。仅升级表结构不会更改任何既有预算或刷新规则。
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS monthly_credits BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE organizations ADD COLUMN IF NOT EXISTS monthly_warning NUMERIC NOT NULL DEFAULT 0;
ALTER TABLE monthly_forms ADD COLUMN IF NOT EXISTS quota_month TEXT NOT NULL DEFAULT '';
-- 已发布老表保留原月份余额与审批语义。新草稿由服务端标注按方案核算，两个自助开关分别授权。
ALTER TABLE monthly_forms ADD COLUMN IF NOT EXISTS plan_scoped BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE monthly_forms ADD COLUMN IF NOT EXISTS custom_window BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE monthly_forms ADD COLUMN IF NOT EXISTS allow_change BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE monthly_forms ADD COLUMN IF NOT EXISTS allow_zero_increase BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS monthly_credit_issues (
 id TEXT PRIMARY KEY, org TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 team TEXT NOT NULL, member TEXT NOT NULL, actor TEXT NOT NULL, kind TEXT NOT NULL,
 funding TEXT NOT NULL CHECK (funding IN ('new','organization','team','legacy')),
 team_amount NUMERIC NOT NULL CHECK(team_amount>=0), personal NUMERIC NOT NULL CHECK(personal>=0),
 period_id TEXT NOT NULL, form_id TEXT NOT NULL, reason TEXT NOT NULL, state TEXT NOT NULL,
 starts TIMESTAMPTZ NOT NULL, ends TIMESTAMPTZ NOT NULL CHECK(ends>starts), created_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS monthly_credit_team ON monthly_credit_issues(org,team,ends,starts);
CREATE UNIQUE INDEX IF NOT EXISTS monthly_credit_period ON monthly_credit_issues(period_id) WHERE period_id<>'';
CREATE INDEX IF NOT EXISTS monthly_credit_scheduled ON monthly_credit_issues(org,starts) WHERE state='scheduled';
CREATE INDEX IF NOT EXISTS monthly_credit_plan ON monthly_credit_issues(org,team,form_id,ends) WHERE state='applied';
CREATE INDEX IF NOT EXISTS monthly_credit_holds ON cycle_tickets(org,team,end_at) WHERE kind='increase' AND state='pending';
CREATE INDEX IF NOT EXISTS cycle_user_live ON budget_cycle_periods(user_id, end_at) WHERE status='active';

-- 单次请求可跨多期，金额用 NUMERIC。调用次数和 token 只归首个扣款期；人工补记沿用同一账单。
CREATE TABLE IF NOT EXISTS budget_cycle_charges(
 event_id BIGINT NOT NULL REFERENCES usage_events(id) ON DELETE CASCADE,
 period_id TEXT NOT NULL REFERENCES budget_cycle_periods(id) ON DELETE CASCADE,
 amount NUMERIC NOT NULL CHECK(amount>=0), first_part BOOLEAN NOT NULL,
 PRIMARY KEY(event_id,period_id)
);
CREATE INDEX IF NOT EXISTS cycle_charge_period ON budget_cycle_charges(period_id);
CREATE UNIQUE INDEX IF NOT EXISTS cycle_charge_once ON budget_cycle_charges(event_id) WHERE first_part;

-- 由网关结算事务在各层原始计数器更新后调用。参数是不可变事件编号与本次增加额，返回空。
-- 依请求开始时刻找有效权益，按到期、开始、稳定编号依次扣减。进行中的最后一笔超额留在最后一份，禁止抹掉实际费用。
-- 全局写锁保护批次、时钟切换和补记。未托管用户不改变原有计费。失败使整个结算事务回滚。
CREATE OR REPLACE FUNCTION xhub_charge_periods(ev usage_events, delta NUMERIC) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE part RECORD; left_cost NUMERIC:=delta; paid NUMERIC; counted BOOLEAN:=false; expired NUMERIC:=0;
BEGIN
 IF delta<=0 OR ev.user_id='' THEN RETURN; END IF;
 FOR part IN
  SELECT p.id,p.status,p.end_at, greatest(0,p.base_budget+p.adjustment-p.consumed) AS room,
    lead(p.id) OVER (ORDER BY p.end_at,p.start_at,p.id) AS following
  FROM budget_cycle_periods p WHERE p.user_id=ev.user_id AND p.organization_id=ev.organization_id
     AND p.start_at<=ev.ts AND p.end_at>ev.ts AND p.status IN ('active','closed')
     AND (p.status='active' OR p.reason='')
  ORDER BY p.end_at,p.start_at,p.id
 LOOP
  paid:=CASE WHEN part.following IS NULL THEN left_cost ELSE least(part.room,left_cost) END;
  IF paid=0 THEN CONTINUE; END IF;
  -- 旧账单首次补记必须保留原金额，它已经包含在迁移时的存量消费中。
  IF NOT counted AND ev.cost>delta AND NOT EXISTS(SELECT 1 FROM budget_cycle_charges WHERE event_id=ev.id) THEN
    INSERT INTO budget_cycle_charges VALUES(ev.id,part.id,ev.cost-delta,true);
  END IF;
  INSERT INTO budget_cycle_charges VALUES(ev.id,part.id,paid,NOT counted AND NOT EXISTS(SELECT 1 FROM budget_cycle_charges WHERE event_id=ev.id))
   ON CONFLICT(event_id,period_id) DO UPDATE SET amount=budget_cycle_charges.amount+excluded.amount;
  UPDATE budget_cycle_periods SET consumed=consumed+paid WHERE id=part.id;
  IF part.status='closed' THEN expired:=expired+paid; END IF;
  counted:=true;
  left_cost:=left_cost-paid;
  EXIT WHEN left_cost=0;
 END LOOP;
 -- 仅迟到账可能被原累计写入仍生效的较长周期。已关账的部分只占用历史个人和按方案汇总的团队。
 IF expired>0 THEN
  UPDATE users u SET spend=greatest(0,spend-expired)
   WHERE u.id=ev.user_id AND u.budget_period_start<=ev.ts AND EXISTS
   (SELECT 1 FROM budget_cycle_periods p WHERE p.user_id=u.id AND p.organization_id=ev.organization_id AND p.status='active');
  UPDATE teams SET spend=spend-expired,cycle_carried=cycle_carried+expired
   WHERE id=ev.team_id AND cycle_mode='plan' AND budget_period_start<=ev.ts AND spend>=expired;
 END IF;
END $$;

-- 新费用使用拆分台账，历史未拆账的明细与零费用请求只归属一个周期，避免重叠时导出重复。
CREATE OR REPLACE VIEW budget_cycle_usage AS
 SELECT c.period_id,u.id,u.organization_id,u.user_id,
 CASE WHEN p.credit_ref<>'' THEN p.team_id ELSE u.team_id END AS team_id,
 CASE WHEN p.credit_ref<>'' THEN p.team_name ELSE u.team_alias END AS team_alias,u.ts,c.amount AS cost,
 c.first_part::integer AS requests,CASE WHEN c.first_part THEN u.prompt_tokens ELSE 0 END AS prompt_tokens,
 CASE WHEN c.first_part THEN u.completion_tokens ELSE 0 END AS completion_tokens
 FROM budget_cycle_charges c JOIN usage_events u ON u.id=c.event_id JOIN budget_cycle_periods p ON p.id=c.period_id
 UNION ALL
 SELECT p.id,u.id,u.organization_id,u.user_id,
 CASE WHEN p.credit_ref<>'' THEN p.team_id ELSE u.team_id END,
 CASE WHEN p.credit_ref<>'' THEN p.team_name ELSE u.team_alias END,u.ts,u.cost,1,u.prompt_tokens,u.completion_tokens
 FROM budget_cycle_periods p JOIN usage_events u ON p.organization_id=u.organization_id AND p.user_id=u.user_id AND u.ts>=p.start_at AND u.ts<p.end_at
 WHERE NOT EXISTS(SELECT 1 FROM budget_cycle_charges c WHERE c.event_id=u.id)
 AND p.id=(SELECT q.id FROM budget_cycle_periods q WHERE q.organization_id=u.organization_id AND q.user_id=u.user_id AND u.ts>=q.start_at AND u.ts<q.end_at
 ORDER BY (q.status='active' OR q.status='closed' AND q.reason='') DESC,q.end_at,q.start_at,q.id LIMIT 1);
