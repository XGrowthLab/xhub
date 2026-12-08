import { createApiClient } from "./client";
import { getRequestBaseUrl, getAuthHeaderName } from "./runtime";
import type {
  QuotaContext,
  QuotaPolicy,
  QuotaPolicyInput,
  QuotaDelegation,
  QuotaDelegationInput,
  QuotaRequest,
  QuotaRequestInput,
  QuotaCommandInput,
} from "@/components/quota_approvals/types";

const client = createApiClient({ getBaseUrl: getRequestBaseUrl, getAuthHeaderName });
/** 序列化有限期代理白名单；剔除服务端名称、权限等只读字段，避免严格接口拒绝或权限回传。 */
function delegationBody(organization_id: string, input: QuotaDelegationInput) {
  const { principal_id, delegate_id, starts_at, ends_at, enabled, revision } = input;
  return {
    organization_id,
    principal_id,
    delegate_id,
    starts_at,
    ends_at,
    enabled,
    revision,
    team_ids: [...input.team_ids],
  };
}
/** 组织审批HTTP边界；输入会话与显式组织/资源，返回实时授权结果，写入不自动重试且保留详细错误。 */
export const quotaApprovalAPI = {
  context: (accessToken: string, organization_id: string) =>
    client.get<QuotaContext>("/quota-approvals/context", { accessToken, query: { organization_id } }),
  policy: (accessToken: string, organization_id: string, input: QuotaPolicyInput) =>
    client.put<QuotaPolicy>("/quota-approvals/policy", {
      accessToken,
      body: {
        organization_id,
        enabled: input.enabled,
        notifications_enabled: input.notifications_enabled,
        revision: input.revision,
        steps: input.steps.map(({ id, name, metric, when, threshold, approver_type, approver_id }) => ({
          id,
          name,
          metric,
          when,
          threshold,
          approver_type,
          approver_id,
        })),
      },
    }),
  list: (accessToken: string, organization_id: string, view: "mine" | "inbox" | "managed", before = "") =>
    client.get<{ requests: QuotaRequest[]; next_cursor: string }>("/quota-approvals/requests", {
      accessToken,
      query: { organization_id, view, ...(before ? { before } : {}) },
    }),
  detail: (accessToken: string, organization_id: string, id: string) =>
    client.get<QuotaRequest>(`/quota-approvals/requests/${encodeURIComponent(id)}`, {
      accessToken,
      query: { organization_id },
    }),
  create: (accessToken: string, organization_id: string, input: QuotaRequestInput) =>
    client.post<QuotaRequest>("/quota-approvals/requests", {
      accessToken,
      body: {
        organization_id,
        period_id: input.period_id,
        period_revision: input.period_revision,
        target_budget: input.target_budget,
        reason: input.reason,
        idempotency_key: input.idempotency_key,
      },
    }),
  command: (
    accessToken: string,
    organization_id: string,
    id: string,
    input: QuotaCommandInput & {
      command: "approve" | "reject" | "withdraw" | "retry" | "reassign";
      approver_id?: string;
    },
  ) => {
    const { command } = input;
    return client.post<QuotaRequest>(
      `/quota-approvals/requests/${encodeURIComponent(id)}/${command === "approve" || command === "reject" ? "decision" : command}`,
      {
        accessToken,
        body: {
          organization_id,
          revision: input.revision,
          idempotency_key: input.idempotency_key,
          reason: input.reason,
          ...(command === "approve" || command === "reject" ? { decision: command } : {}),
          ...(command === "reassign" ? { approver_id: input.approver_id } : {}),
        },
      },
    );
  },
  delegations: (accessToken: string, organization_id: string) =>
    client.get<{ delegations: QuotaDelegation[] }>("/quota-approvals/delegations", {
      accessToken,
      query: { organization_id },
    }),
  saveDelegation: (accessToken: string, organization_id: string, id: string | null, input: QuotaDelegationInput) =>
    id
      ? client.put<QuotaDelegation>(`/quota-approvals/delegations/${encodeURIComponent(id)}`, {
          accessToken,
          body: delegationBody(organization_id, input),
        })
      : client.post<QuotaDelegation>("/quota-approvals/delegations", {
          accessToken,
          body: delegationBody(organization_id, input),
        }),
};
