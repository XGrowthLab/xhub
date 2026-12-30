import { useQuery } from "@tanstack/react-query";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { uiHref } from "@/utils/uiHref";
import type { QuotaScope } from "./types";
export type { QuotaScope } from "./types";
export type QuotaArea = "mine" | "plans" | "approvals" | "pools";

/** 根据当前组织返回的权限决定审批空列表的初始视图和提示。只识别审批动作，具体单据能否办理以服务端为准。 */
export function hasReviewAccess(org: QuotaScope) {
  return org.permissions.some((p) => p === "quota.review" || p === "quota.increase.review" || p === "quota.change.review");
}

/** 从组织授权识别方案经办人，涵盖按团队收表或仅导出的岗位。未返回的授权一律不推断为管理员。 */
export function canOpenPlans(org: QuotaScope) {
  return org.permissions.some(
    (a) =>
      a.startsWith("form.") ||
      a.startsWith("entry.") ||
      a === "usage.export" ||
      a === "cycle.confirm" ||
      a === "cycle.read",
  );
}

/** 按组织模式和指定的团队逐项匹配额度池入口。仅月度账本支持独立查阅发放明细，此处只控制导航，不补发池余额权限。 */
export function canOpenPools(org: QuotaScope, team?: string) {
  return (["pool.read", "pool.request", "pool.allocate", "cycle.read"] as const).some(
    (action) =>
      (action !== "cycle.read" || !!org.monthly_credits) &&
      org.permissions.includes(action) &&
      (!team ||
        org.grants?.some(
          (g) => g.action === action && Array.isArray(g.team_ids) && (!g.team_ids.length || g.team_ids.includes(team)),
        )),
  );
}

/** 综合授权页与侧栏共用。只有组织级流程管理员可配置流程，模型只读授权不能获得其他入口。 */
export function canOpenPermissions(org: QuotaScope) {
  return (
    org.can_manage_roles ||
    org.permissions.includes("model.read") ||
    !!org.grants?.some((g) => g.action === "workflow.manage" && Array.isArray(g.team_ids) && !g.team_ids.length)
  );
}

/** 取得页面可选组织。个人与收件箱即使无管理动作也能读取本人记录。 */
export function availableScopes<T extends QuotaScope>(scopes: T[], area: QuotaArea) {
  if (area === "plans") return scopes.filter(canOpenPlans);
  if (area === "pools") return scopes.filter((org) => canOpenPools(org));
  return scopes;
}

/** 侧栏和资源详情读取精简权限，令牌变化隔离缓存。网络失败时收起经办入口，服务端仍逐次校验实际操作。 */
export function useQuotaNavigation(accessToken?: string | null) {
  const query = useQuery({
    queryKey: ["quota-navigation", accessToken],
    enabled: Boolean(accessToken),
    queryFn: () => monthlyAPI.navigation(accessToken!),
    refetchInterval: 60000,
    staleTime: 30000,
    retry: false,
  });
  return query.isError || !accessToken ? [] : query.data?.organizations ?? [];
}

/** 从现有目录生成固定站内链接。仅保留明确的组织、表单和团队定位，值经 URL 编码，不接受外部地址。 */
export function quotaHref(area: QuotaArea | "permissions", org?: string | null, target?: string) {
  const params = new URLSearchParams();
  if (org) params.set("organization_id", org);
  if (area === "pools") params.set("pool", target || "*");
  if (org && target && area === "approvals") params.set("request_id", target);
  if (target && (area === "plans" || area === "mine")) params.set("form_id", target);
  const path = {
    mine: "monthly-forms",
    approvals: "quota-requests",
    plans: "quota-plans",
    pools: "teams",
    permissions: "platform-permissions",
  }[area];
  return uiHref(path) + (params.size ? "?" + params.toString() : "");
}
