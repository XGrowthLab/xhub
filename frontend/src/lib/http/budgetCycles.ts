import { createApiClient, ApiError, deriveErrorMessage } from "./client";
import { getRequestBaseUrl, getAuthHeaderName } from "./runtime";
import type {
  BudgetCycleAdjustment,
  BudgetCycleInput,
  BudgetCyclePeriod,
  BudgetCyclePreview,
  BudgetCycleView,
} from "@/components/budget_cycles/types";

const client = createApiClient({ getBaseUrl: getRequestBaseUrl, getAuthHeaderName });

/** 序列化周期配置的写入白名单；组织编号与配置由调用方提供，返回后台严格 JSON 契约。
 * 预览与保存共用；只发送可编辑字段，不回传服务端生效时间、权限或当前账本。 */
function policyBody(organization_id: string, input: BudgetCycleInput) {
  const { day, hour, minute, timezone } = input.schedule;
  return {
    organization_id,
    ...(input.add_window ? { add_window: true } : {}),
    ...(input.replace_start ? { replace_start: input.replace_start } : {}),
    ...(input.manual_start ? { manual_start: input.manual_start } : {}),
    ...(input.manual_end ? { manual_end: input.manual_end } : {}),
    schedule: { day, hour, minute, timezone },
    default_budget: input.default_budget,
    user_ids: [...input.user_ids],
    overrides: input.overrides.map(({ user_id, budget }) => ({ user_id, budget })),
    revision: input.revision,
    enabled: input.enabled,
    ...(input.from_forms ? { from_forms: true } : {}),
    ...(input.finish_published ? { finish_published: true } : {}),
  };
}

/** 组织月度额度专用接口；输入为会话、组织和明确命令，返回后台实时授权结果，失败保留 ApiError。
 * 页面设置、历史和调整共用；不重试写入，也不借用自定义表单角色修改原有预算。 */
export const budgetCycleAPI = {
  /** 未带预览凭据时只读，管理员再次确认时重新核对人员、排期和消费。 */
  bridge: (
    accessToken: string,
    body: { organization_id: string; user_ids: string[]; revision: number; token?: string; reason?: string },
  ) =>
    client.post<import("@/components/budget_cycles/types").BridgeView>("/budget-cycles/bridge", { accessToken, body }),
  /** 团队申请和组织审批共用命令，后台从已保存记录读取目标上限。 */
  teamLimit: (
    accessToken: string,
    body: { organization_id: string; action: string; reason: string; team_id?: string; id?: string; target?: number },
  ) =>
    client.post<import("@/components/budget_cycles/types").TeamLimit>("/budget-cycles/team-limits", {
      accessToken,
      body,
    }),
  release: (
    accessToken: string,
    userID: string,
    organization_id: string,
    input: { max_budget: number; reason: string },
  ) =>
    client.post<{ user_id: string; max_budget: number; spend: number }>(
      `/budget-cycles/members/${encodeURIComponent(userID)}/release`,
      { accessToken, body: { organization_id, max_budget: input.max_budget, reason: input.reason } },
    ),
  view: (accessToken: string, organization_id: string) =>
    client.get<BudgetCycleView>("/budget-cycles", { accessToken, query: { organization_id } }),
  preview: (accessToken: string, organization_id: string, input: BudgetCycleInput) =>
    client.post<BudgetCyclePreview>("/budget-cycles/preview", {
      accessToken,
      body: policyBody(organization_id, input),
    }),
  save: (accessToken: string, organization_id: string, input: BudgetCycleInput) =>
    client.put<BudgetCycleView>("/budget-cycles", { accessToken, body: policyBody(organization_id, input) }),
  periods: (accessToken: string, organization_id: string) =>
    client.get<{ periods: BudgetCyclePeriod[] }>("/budget-cycles/periods", { accessToken, query: { organization_id } }),
  adjust: (accessToken: string, periodID: string, organization_id: string, input: BudgetCycleAdjustment) =>
    client.post<{ period: BudgetCyclePeriod }>(`/budget-cycles/periods/${encodeURIComponent(periodID)}/adjustments`, {
      accessToken,
      body: {
        organization_id,
        amount: input.amount,
        reason: input.reason,
        revision: input.revision,
        idempotency_key: input.idempotency_key,
      },
    }),
};

/** Excel 文件与不可变快照元数据；编号用于重新验权下载，不作为永久公开链接。 */
export interface BudgetCycleReportFile {
  blob: Blob;
  filename: string;
  id: string;
  version: string;
  createdAt: string;
}

/** 获取周期Excel或历史快照；输入会话、显式UTC区间/快照编号和语言，返回文件及版本元数据。
 * 仅在用户主动下载时调用；授权只放请求头，非成功响应保留字段/错误正文，不产生空文件。 */
export async function fetchBudgetCycleReport(
  accessToken: string,
  input: { organization_id: string; start: string; end: string } | { id: string },
  locale: string,
): Promise<BudgetCycleReportFile> {
  const path = "id" in input ? `/budget-cycle-exports/${encodeURIComponent(input.id)}` : "/budget-cycles/export";
  const query = new URLSearchParams("id" in input ? { locale } : { ...input, locale });
  const response = await fetch(`${getRequestBaseUrl()}${path}?${query}`, {
    headers: { [getAuthHeaderName()]: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    const raw = await response.text();
    let body: unknown = raw;
    try {
      body = JSON.parse(raw);
    } catch {
      /* 非JSON故障仍保留原始诊断。 */
    }
    throw new ApiError(typeof body === "string" ? body : deriveErrorMessage(body), response.status, body);
  }
  return {
    blob: await response.blob(),
    filename: "budget-cycles.xlsx",
    id: response.headers.get("X-Export-ID") ?? "",
    version: response.headers.get("X-Export-Version") ?? "",
    createdAt: response.headers.get("X-Export-Created-At") ?? "",
  };
}
