import { uiHref } from "@/utils/uiHref";

const LEGACY_PAGE_ROUTES: ReadonlyMap<string, string> = new Map(
  Object.entries({
    "api-keys": "api-keys",
    "my-models": "mine-models",
    models: "models-and-endpoints",
    "price-data": "price-data",
    reconciliation: "reconciliation",
    "monthly-forms": "monthly-forms",
    "quota-plans": "quota-plans",
    "quota-requests": "quota-requests",
    "platform-permissions": "platform-permissions",
    "llm-playground": "playground",
    projects: "projects",
    chat: "playground",
    "model-monitor": "model-monitor",
    "guardrails-monitor": "guardrails-monitor",
    guardrails: "guardrails",
    logs: "logs",
    "audit-logs": "audit-logs",
    new_usage: "usage",
    "route-templates": "route-templates",
    "router-settings": "route-templates",
    "admin-panel": "admin-panel",
    users: "users",
    teams: "teams",
    organizations: "organizations",
  }),
);

/** 解析控制台首页的历史书签；参数为已有查询，返回保留其余查询的当前页面地址，未知页返回 null。
 * 从首页调用，不修改传入查询或发起跳转；旧 Chat 书签解析到仍可用的调试台。 */
export function legacyPageRedirectHref(searchParams: URLSearchParams): string | null {
  const page = searchParams.get("page");
  const route = page === null ? undefined : LEGACY_PAGE_ROUTES.get(page);
  if (route === undefined) return null;
  const rest = new URLSearchParams(searchParams);
  rest.delete("page");
  const query = rest.toString();
  return query ? `${uiHref(route)}?${query}` : uiHref(route);
}
