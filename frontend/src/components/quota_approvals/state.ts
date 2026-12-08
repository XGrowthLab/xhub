import type { QuotaContext, QuotaDelegationInput, QuotaPolicyInput } from "./types";

/** 校验申请目标金额；空白、非有限数或未高于现有总额返回 null，纯函数供表单和单元测试使用。 */
export function parseQuotaTarget(text: string, current: number): number | null {
  const value = Number(text);
  return text.trim() && Number.isFinite(value) && value > current && value <= 1e12 ? value : null;
}
/** 校验完整顺序审批规则；首节点固定 always，条件和指定人员均需显式有效，返回是否可发送。 */
export function validQuotaPolicy(input: QuotaPolicyInput): boolean {
  return (
    input.steps.length > 0 &&
    input.steps.length <= 8 &&
    input.steps[0].when === "always" &&
    new Set(input.steps.map((s) => s.id)).size === input.steps.length &&
    input.steps.every(
      (s) =>
        Boolean(s.id && s.name.trim()) &&
        Number.isFinite(s.threshold) &&
        s.threshold >= 0 &&
        (s.approver_type === "team_admin" || Boolean(s.approver_id)),
    )
  );
}
/** UTC日期输入转为绝对时间；无效输入返回空，不以浏览器时区悄悄改变审批代理期限。 */
export function quotaUTCDate(value: string): string {
  const date = new Date(value.endsWith("Z") ? value : `${value}Z`);
  return value && Number.isFinite(date.getTime()) ? date.toISOString() : "";
}
/** 校验代理基本边界；实际成员、角色和范围仍由后台实时校验，不允许超过366天或空的指定团队哨兵。 */
export function validQuotaDelegation(input: QuotaDelegationInput): boolean {
  const start = Date.parse(input.starts_at),
    end = Date.parse(input.ends_at);
  return (
    Boolean(input.principal_id && input.delegate_id && input.principal_id !== input.delegate_id) &&
    Number.isFinite(start) &&
    Number.isFinite(end) &&
    end > start &&
    end - start <= 366 * 86400000 &&
    !input.team_ids.includes("__select_team__")
  );
}
/** 从站内链接读取审批定位信息；不授予权限，只接受长度有限的资源标识，返回值仍须经API验证。 */
export function quotaDeepLink(search: string): { organizationID: string; requestID: string; approvals: boolean } {
  const query = new URLSearchParams(search);
  const organizationID = query.get("organization_id") ?? "",
    requestID = query.get("request_id") ?? "";
  return {
    organizationID: organizationID.length <= 256 ? organizationID : "",
    requestID: requestID.length <= 256 ? requestID : "",
    approvals: query.get("view") === "approvals",
  };
}
/** 只生成固定站内审批入口；消息资源标识须为非空有限字符串，忽略任意外部链接或消息正文。 */
export function quotaNotification(
  data: Record<string, unknown>,
): { organizationID: string; requestID: string; event: string; status: string } | null {
  const { organization_id, request_id, event, status } = data;
  const events = ["pending", "applied", "rejected", "withdrawn", "execution_failed", "reassigned"];
  const statuses = ["pending", "applied", "rejected", "withdrawn", "execution_failed", "expired"];
  return typeof organization_id === "string" &&
    organization_id.length > 0 &&
    organization_id.length <= 256 &&
    typeof request_id === "string" &&
    request_id.length > 0 &&
    request_id.length <= 256 &&
    typeof event === "string" &&
    events.includes(event) &&
    typeof status === "string" &&
    statuses.includes(status)
    ? { organizationID: organization_id, requestID: request_id, event, status }
    : null;
}

/** 将同一用户的多团队候选去重；保留最先授权记录的识别信息，不合并不同用户或扩大范围。 */
export function quotaUniqueMembers(members: QuotaContext["members"]): QuotaContext["members"] {
  const seen = new Set<string>();
  return members.filter((member) => {
    if (seen.has(member.id)) return false;
    seen.add(member.id);
    return true;
  });
}
/** 按本次查询时间解释代理状态；不在渲染中读取隐式时钟，授权判定仍由后台逐次校验。 */
export function quotaDelegationStatus(input: QuotaDelegationInput, now: number): "revoked" | "active" | "inactive" {
  if (!input.enabled) return "revoked";
  return Date.parse(input.starts_at) <= now && Date.parse(input.ends_at) > now ? "active" : "inactive";
}
