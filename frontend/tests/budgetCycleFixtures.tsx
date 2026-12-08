import type { ReactNode } from "react";
import { render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider, useI18n } from "@/i18n";
import type {
  BudgetCyclePeriod,
  BudgetCyclePolicy,
  BudgetCyclePreview,
  BudgetCycleView,
} from "@/components/budget_cycles/types";

/** 创建测试用策略快照；参数覆盖边界场景，返回独立对象，无外部数据修改。 */
export function policy(patch: Partial<BudgetCyclePolicy> = {}): BudgetCyclePolicy {
  return {
    organization_id: "org",
    schedule: { day: 15, hour: 9, minute: 30, timezone: "Asia/Shanghai" },
    default_budget: 100,
    user_ids: ["u1"],
    overrides: [],
    revision: 2,
    enabled: true,
    effective_at: "2099-01-15T01:30:00Z",
    next_run_at: "2099-01-15T01:30:00Z",
    ...patch,
  };
}

/** 创建测试周期；参数按状态和权限覆盖，返回独立记录，测试不会向真实账本写入。 */
export function period(patch: Partial<BudgetCyclePeriod> = {}): BudgetCyclePeriod {
  return {
    id: "p1",
    organization_id: "org",
    user_id: "u1",
    name: "员工 Alpha",
    email: "alpha@example.com",
    team_id: "team",
    team_name: "Engineering",
    start_at: "2099-01-15T01:30:00Z",
    end_at: "2099-02-15T01:30:00Z",
    timezone: "Asia/Shanghai",
    base_budget: 100,
    adjustment: 0,
    total_budget: 100,
    spend: 20,
    requests: 4,
    status: "active",
    reason: "",
    revision: 1,
    can_adjust: true,
    ...patch,
  };
}

/** 构造管理视图；参数切换权限或名单，返回隔离测试数据，不推断组织名称授权。 */
export function view(patch: Partial<BudgetCycleView> = {}): BudgetCycleView {
  return {
    policy: null,
    can_manage: true,
    members: [
      { id: "u1", name: "员工 Alpha", email: "alpha@example.com" },
      { id: "u2", name: "Beta", email: "beta@example.com" },
    ],
    periods: [],
    warnings: [],
    ...patch,
  };
}

/** 构造只读预览；用于验证客户端采用服务器边界和诊断，afterEach 统一清理模拟。 */
export function preview(patch: Partial<BudgetCyclePreview> = {}): BudgetCyclePreview {
  return {
    effective_at: "2099-01-15T01:30:00Z",
    next_end: "2099-02-15T01:30:00Z",
    members: [
      {
        user_id: "u1",
        name: "员工 Alpha",
        email: "alpha@example.com",
        team_id: "team",
        team_name: "Engineering",
        base_budget: 100,
        current_budget: 50,
        current_spend: 20,
        budget_reset_day: 0,
      },
    ],
    issues: [],
    warnings: [],
    can_apply: true,
    ...patch,
  };
}

/** 测试语言切换控制；只改变真实 i18n 上下文，不改用户输入。 */
function Languages() {
  const { setLocale } = useI18n();
  return (
    <>
      <button onClick={() => setLocale("en")}>English</button>
      <button onClick={() => setLocale("zh-CN")}>中文</button>
    </>
  );
}

export const clients: QueryClient[] = [];
/** 用真实 QueryClient/i18n 挂载组件；参数为节点和语言，缓存由用例 afterEach 逐个清理。 */
export function show(node: ReactNode, locale: "en" | "zh-CN" = "en") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  clients.push(client);
  return render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale={locale}>
        <Languages />
        {node}
      </I18nProvider>
    </QueryClientProvider>,
  );
}
