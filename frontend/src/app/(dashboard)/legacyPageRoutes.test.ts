import { describe, expect, it } from "vitest";
import { menuGroups } from "@/components/leftnav";
import { legacyPageRedirectHref } from "./legacyPageRoutes";

const redirect = (query: string) => legacyPageRedirectHref(new URLSearchParams(query));

describe("legacyPageRedirectHref", () => {
  /** 新任务的旧式书签按页名精确匹配，保留组织、方案和审批定位参数。纯函数不影响浏览器，无需清理。 */
  it.each(["quota-plans","quota-requests"])("preserves scoped bookmarks for %s",page=>{
    expect(redirect("page="+page+"&organization_id=o%2B1&form_id=f%2F2")).toBe("/ui/"+page+"?organization_id=o%2B1&form_id=f%2F2");
    expect(redirect("page="+page+"-untrusted")).toBeNull();
  });
  /** 权限书签仅匹配准确页名，保留编码后的组织参数，避免切换到默认组织。纯函数验证，无需清理。 */
  it("keeps the organization when opening the access management bookmark", () => {
    expect(redirect("page=platform-permissions&organization_id=org%2B1")).toBe(
      "/ui/platform-permissions?organization_id=org%2B1",
    );
    expect(redirect("page=platform-permissions-private")).toBeNull();
  });
  /** 月度填报首页书签应进入独立页面，保留业务查询且不接受近似入口；前置纯查询参数，无外部资源或清理。 */
  it("opens monthly form bookmarks without dropping unrelated query parameters", () => {
    const original = new URLSearchParams("page=monthly-forms&organization_id=org%2B1&source=bookmark");
    expect(legacyPageRedirectHref(original)).toBe("/ui/monthly-forms?organization_id=org%2B1&source=bookmark");
    expect(original.get("page")).toBe("monthly-forms");
    expect(redirect("page=monthly-forms-admin")).toBeNull();
  });
  /** 验证对账书签保留来源参数并拒绝近似路径；纯函数，无外部资源需要清理。 */
  it("opens reconciliation bookmarks with the original source query", () => {
    expect(redirect("page=reconciliation&source_id=supplier-a")).toBe("/ui/reconciliation?source_id=supplier-a");
    expect(redirect("page=reconciliation-private")).toBeNull();
  });
  it("sends an old ?page= bookmark to the path route that replaced it", () => {
    expect(redirect("page=logs")).toBe("/ui/logs");
    expect(redirect("page=models")).toBe("/ui/models-and-endpoints");
    expect(redirect("page=llm-playground")).toBe("/ui/playground");
    expect(redirect("page=new_usage")).toBe("/ui/usage");
  });

  /** 旧 Chat 书签打开当前调试台并保留额外参数，只解析纯函数，无环境或数据需清理。 */
  it("maps the legacy chat bookmark to the playground", () => {
    expect(redirect("page=chat&from=old-bookmark&model=test%2Bmodel")).toBe(
      "/ui/playground?from=old-bookmark&model=test%2Bmodel",
    );
  });

  it("does not open removed columns from old bookmarks", () => {
    for (const page of [
      "agents",
      "workflows",
      "memory",
      "mcp-servers",
      "skills",
      "policies",
      "search-tools",
      "vector-stores",
      "tool-policies",
      "prompts",
      "tag-management",
      "transform-request",
      "caching",
      "api_ref",
      "api-reference",
      "model-hub-table",
      "usage",
      "claude-code-plugins",
      "budgets",
      "ui-theme",
      "cost-tracking",
      "logging-and-alerts",
    ]) {
      expect(redirect(`page=${page}`), page).toBeNull();
    }
  });

  it("returns null when there is no page param or the id is unknown", () => {
    expect(redirect("")).toBeNull();
    expect(redirect("login=success")).toBeNull();
    expect(redirect("page=does-not-exist")).toBeNull();
    expect(redirect("page=constructor")).toBeNull();
  });

  /** 新增独立页面没有旧书签入口；仅检查已有旧页面映射，无数据写入。 */
  it("covers every existing sidebar page id with the route the sidebar itself links to", () => {
    const leaves = menuGroups
      .flatMap((group) => group.items.flatMap((item) => item.children ?? [item]))
      .filter((item) => !item.external_url && item.page !== "model-providers");
    expect(leaves.length).toBeGreaterThan(10);
    for (const leaf of leaves) {
      expect(redirect(`page=${leaf.page}`), leaf.page).toBe(`/ui/${leaf.route ?? leaf.page}`);
    }
  });
});
