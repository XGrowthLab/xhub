import { createApiClient, ApiError, deriveErrorMessage } from "./client";
import { getRequestBaseUrl, getAuthHeaderName } from "./runtime";
import type {
  MonthlyDetail,
  MonthlyEntry,
  MonthlyForm,
  MonthlyOrganization,
  MonthlyRole,
  QuotaScope,
} from "@/components/monthly_forms/types";

const client = createApiClient({ getBaseUrl: getRequestBaseUrl, getAuthHeaderName });

/** 读取月度列表的实时网关基址，无参数。仅当网关与控制台共用站点根地址时返回同源代理前缀，
 * 防止 GET /monthly-forms 命中 Next 页面。独立网关、已配置的子路径和非浏览器环境保留原地址。
 * 每次读取列表时重新判断，避免切换工作节点后沿用旧地址。非法 URL 在发送会话凭据前抛错。 */
function monthlyListBase(): string {
  const base = getRequestBaseUrl();
  if (typeof window === "undefined") return base;
  const { origin } = window.location;
  return new URL(base, origin).href === `${origin}/` ? "/gw" : base;
}

// 仅列表读取与页面同名。详情、保存和导出沿用原有地址，不扩大代理范围。
const listClient = createApiClient({ getBaseUrl: monthlyListBase, getAuthHeaderName });

type FormSaveInput = Omit<MonthlyForm, "id" | "status"> & {
  id?: string;
  plan_id?: string;
  direct_window?: boolean;
  bundle_id?: string;
  draft_until?: string;
  approvals?: Record<string, { template: string; previous: string }>;
};
type RoleSaveInput = Omit<MonthlyRole, "id" | "user_ids"> & { id?: string };

/** 构造严格的草稿写入 DTO；参数允许包含读取结果，返回后台认可的配置字段。
 * 仅旧版绑定计划显式传入手填时间标记。保存接口主动剔除 ID、状态和权限等只读字段，编辑时保留指定成员范围，不扩大参与人员。 */
export function formInput(body: FormSaveInput) {
  return {
    ...(body.quota_month
      ? {
          quota_month: body.quota_month,
          ...(body.custom_window ? { custom_window: true } : {}),
          ...(body.allow_change
            ? { allow_change: true, ...(body.draft_until ? { draft_until: body.draft_until } : {}) }
            : {}),
          ...(body.allow_zero_increase ? { allow_zero_increase: true } : {}),
        }
      : {}),
    ...(body.plan_id
      ? {
          plan_id: body.plan_id,
          ...(body.direct_window && !body.quota_month ? { direct_window: true } : {}),
          ...(body.bundle_id ? { bundle_id: body.bundle_id } : {}),
          ...(!body.quota_month && body.draft_until ? { draft_until: body.draft_until } : {}),
        }
      : {}),
    ...(body.approvals && Object.keys(body.approvals).length ? { approvals: body.approvals } : {}),
    ...(body.studio !== undefined ? { studio: body.studio } : {}),
    ...(body.linked !== undefined ? { linked: body.linked } : {}),
    title: body.title,
    description: body.description,
    month: body.month,
    timezone: body.timezone,
    opens_at: body.opens_at,
    closes_at: body.closes_at,
    period_start: body.period_start,
    period_end: body.period_end,
    options: body.options.map(({ id, label, amount_usd, reimbursement_usd, note, reimbursement_text, pool_usd }) => ({
      ...(pool_usd != null ? { pool_usd } : {}),
      ...(note ? { note } : {}),
      ...(reimbursement_text ? { reimbursement_text } : {}),
      id,
      label,
      amount_usd,
      reimbursement_usd,
    })),
    default_option_id: body.default_option_id,
    team_ids: body.team_ids,
    user_ids: body.user_ids ?? [],
    revision: body.revision,
  };
}

/** 构造角色定义 DTO；参数为角色草稿，返回名称、各动作范围、所属组织和修订号。
 * 新建、编辑与复制共用；成员授权必须经过单独接口，不能随角色定义隐式复制或覆盖。 */
function roleInput(body: RoleSaveInput) {
  return {
    organization_id: body.organization_id,
    name: body.name,
    ...(body.expires_at !== undefined ? { expires_at: body.expires_at } : {}),
    grants: body.grants.map(({ action, team_ids }) => ({ action, team_ids })),
    revision: body.revision,
  };
}

/** 月度填报的专用接口集合；参数包含当前会话与组织/资源编号，返回后台授权后的数据。
 * 调用方为月度填报页面；所有写入由服务端复核权限和版本，失败以 ApiError 传播，不修改旧额度或权限接口。 */
export const monthlyAPI = {
  /** 会话和组织决定返回字段，工作区每次按实时成员及权限计算。 */
  studio: (accessToken: string, organization_id: string) =>
    client.get<import("@/components/monthly_forms/studio").Workspace>("/cycle-studio", {
      accessToken,
      query: { organization_id },
    }),
  /** 仅读取授权团队指定天数内的真实预算快照；与写入命令分开，不生成变更回执。 */
  poolHistory: (accessToken: string, organization_id: string, team: string, days: number) =>
    client.post<{ trend?: import("@/components/monthly_forms/PoolDashboard").PoolSample[] }>("/cycle-studio", {
      accessToken,
      body: { organization_id, team, action: "pool_history", version: days, receipt: crypto.randomUUID() },
    }),
  /** 按当前会话预演审批路径，不发起流程，不保留员工填写的原因。 */
  preview: (accessToken: string, body: Record<string, unknown>) =>
    client.post<import("@/components/monthly_forms/studio").RouteInfo>("/cycle-studio", { accessToken, body }),
  /** 同一操作的网络重试保留回执。业务冲突须重新加载后再生成回执。 */
  operate: (accessToken: string, body: Record<string, unknown>) =>
    client.post<{ id: string; count: number }>("/cycle-studio", { accessToken, body }),
  /** 控制台侧栏仅取当前会话可访问的组织及授权，不加载员工名册。错误由调用方按无管理入口处理。 */
  navigation: (accessToken: string) =>
    client.get<{ organizations: QuotaScope[] }>("/monthly-forms/context", {
      accessToken,
      query: { view: "navigation" },
    }),
  context: (accessToken: string) =>
    client.get<{ organizations: MonthlyOrganization[] }>("/monthly-forms/context", { accessToken }),
  forms: (accessToken: string, organization_id: string, mine: boolean) =>
    listClient.get<{ forms: MonthlyForm[] }>("/monthly-forms", { accessToken, query: { organization_id, mine } }),
  detail: (accessToken: string, id: string) =>
    client.get<MonthlyDetail>(`/monthly-forms/${encodeURIComponent(id)}`, { accessToken }),
  saveForm: (accessToken: string, body: FormSaveInput) =>
    body.id
      ? client.put<{ form: MonthlyForm }>(`/monthly-forms/${encodeURIComponent(body.id)}`, {
          accessToken,
          body: formInput(body),
        })
      : client.post<{ form: MonthlyForm }>("/monthly-forms", {
          accessToken,
          body: { ...formInput(body), organization_id: body.organization_id },
        }),
  /** 管理员从列表或详情确认删除时提交指定编号和原版本。仅返回已删除的编号，失效版本由服务端拒绝。 */
  deleteDraft: (accessToken: string, id: string, revision: number) =>
    client.post<{ deleted_id: string }>(`/monthly-forms/${encodeURIComponent(id)}/lifecycle`, {
      accessToken,
      body: { action: "delete_draft", revision },
    }),
  /** 按预览的版本和名单发布草稿，调用者未提供标识时保持历史问卷契约。返回发布快照，名单变化由管理页提示复核。 */
  publish: (accessToken: string, id: string, revision: number, audienceKey?: string) =>
    client.post<{ form: MonthlyForm }>(`/monthly-forms/${encodeURIComponent(id)}/publish`, {
      accessToken,
      body: { revision, ...(audienceKey ? { audience_key: audienceKey } : {}) },
    }),
  /** 按表单标识提交单次发布状态变更，须显式给出原因和原版本。仅旧问卷补设默认项带选项标识，返回最新表单。 */
  lifecycle: (
    accessToken: string,
    id: string,
    body: { action: string; revision: number; reason: string; default_option_id?: string },
  ) => client.post<{ form: MonthlyForm }>(`/monthly-forms/${encodeURIComponent(id)}/lifecycle`, { accessToken, body }),
  /** 只有本人或组织管理员可获取逐人发放状态。 */
  benefits: (accessToken: string, id: string) =>
    client.get<import("@/components/monthly_forms/types").BenefitPlan>(
      `/monthly-forms/${encodeURIComponent(id)}/benefits`,
      { accessToken },
    ),
  /** 发送已核对的成员版本和审批意见，不传放款金额。 */
  changeBenefits: (
    accessToken: string,
    id: string,
    body: { action: string; versions: Record<string, string>; reason: string; option?: string },
  ) => client.post<{ saved: boolean }>(`/monthly-forms/${encodeURIComponent(id)}/benefits`, { accessToken, body }),
  entries: (accessToken: string, id: string) =>
    client.get<{ entries: MonthlyEntry[] }>(`/monthly-forms/${encodeURIComponent(id)}/entries`, { accessToken }),
  respond: (accessToken: string, id: string, option_id: string, revision: number) =>
    client.put<{ entry: MonthlyEntry }>(`/monthly-forms/${encodeURIComponent(id)}/response`, {
      accessToken,
      body: { option_id, revision },
    }),
  supplement: (
    accessToken: string,
    id: string,
    userID: string,
    body: { option_id: string; revision: number; reason: string },
  ) =>
    client.put<{ entry: MonthlyEntry }>(
      `/monthly-forms/${encodeURIComponent(id)}/entries/${encodeURIComponent(userID)}`,
      { accessToken, body },
    ),
  roles: (accessToken: string, organization_id: string) =>
    client.get<{ roles: MonthlyRole[] }>("/monthly-roles", { accessToken, query: { organization_id } }),
  saveRole: (accessToken: string, body: RoleSaveInput) =>
    body.id
      ? client.put<{ role: MonthlyRole }>(`/monthly-roles/${encodeURIComponent(body.id)}`, {
          accessToken,
          body: roleInput(body),
        })
      : client.post<{ role: MonthlyRole }>("/monthly-roles", { accessToken, body: roleInput(body) }),
  roleMembers: (
    accessToken: string,
    id: string,
    body: {
      user_ids: string[];
      member_expiry?: Record<string, string | null>;
      revision: number;
      organization_id: string;
    },
  ) =>
    client.put<{ role: MonthlyRole }>(`/monthly-roles/${encodeURIComponent(id)}/members`, {
      accessToken,
      body,
    }),
  deleteRole: (accessToken: string, id: string, organization_id: string, revision: number) =>
    client.delete(`/monthly-roles/${encodeURIComponent(id)}`, { accessToken, query: { organization_id, revision } }),
};

/** 获取后台生成的 Excel；参数为会话、期次、报表类型和语言或带成员筛选的导出范围，返回文件内容与安全文件名。
 * 月度导出按钮调用；保留服务端错误详情，失败不产生空下载文件，不通过查询参数发送凭据。 */
export async function fetchMonthlyReport(
  accessToken: string,
  id: string,
  kind: "choices" | "usage",
  scope: string | { locale: string; members: string[] },
): Promise<{ blob: Blob; filename: string }> {
  const { locale, members } = typeof scope === "string" ? { locale: scope, members: undefined } : scope;
  const url = `${getRequestBaseUrl()}/monthly-forms/${encodeURIComponent(id)}/export?${new URLSearchParams({ kind, locale })}`;
  const response = await fetch(url, {
    headers: {
      [getAuthHeaderName()]: `Bearer ${accessToken}`,
      ...(members ? { "Content-Type": "application/json" } : {}),
    },
    ...(members ? { method: "POST", body: JSON.stringify({ user_ids: members }) } : {}),
  });
  if (!response.ok) {
    const raw = await response.text();
    let body: unknown = raw;
    try {
      body = JSON.parse(raw);
    } catch {
      /* 非 JSON 上游错误仍保留原文供诊断。 */
    }
    throw new ApiError(typeof body === "string" ? body : deriveErrorMessage(body), response.status, body);
  }
  return { blob: await response.blob(), filename: `monthly-${kind}-${id}.xlsx` };
}
