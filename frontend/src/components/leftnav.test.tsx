import { isValidElement } from "react";
import { Scale, ScrollText } from "lucide-react";
import { screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderWithProviders, testQueryClient } from "../../tests/test-utils";
import Sidebar, { menuGroups, getBreadcrumb } from "./leftnav";
import { t } from "@/i18n";
import { setActiveLocale } from "@/i18n/runtime";

// The sidebar reads what the gateway says the session may do, not a role label
// in the token. Each test sets the identity it wants the menu to be built from.
const quotaMenu = vi.hoisted(() => vi.fn().mockResolvedValue({ organizations: [] }));
vi.mock("@/lib/http/monthlyForms", () => ({ monthlyAPI: { navigation: quotaMenu } }));

const identity = vi.hoisted(() => ({
  pending: false,
  current: {
    user_id: "test-user-id",
    user_role: "admin",
    kind: "session",
    capabilities: ["platform.admin", "teams.read", "teams.manage", "teams.platform", "audit.read"],
    teams: [] as { team_id: string; role: "team_admin" | "member" }[],
  },
}));

vi.mock("@/app/(dashboard)/hooks/sessionIdentity/useSessionIdentity", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/app/(dashboard)/hooks/sessionIdentity/useSessionIdentity")>();
  return {
    ...actual,
    useSessionIdentity: () => ({ data: identity.pending ? undefined : identity.current, isLoading: identity.pending }),
  };
});

/** setIdentity points the menu at one caller. */
const setIdentity = (caps: string[], teams: { team_id: string; role: "team_admin" | "member" }[] = []) => {
  identity.current = {
    user_id: "test-user-id",
    user_role: caps.includes("platform.admin") ? "admin" : "user",
    kind: "session",
    capabilities: caps,
    teams,
  };
};

const PLATFORM_ADMIN_CAPS = [
  "profile.self",
  "keys.personal",
  "teams.read",
  "teams.manage",
  "teams.platform",
  "members.manage",
  "projects.manage",
  "access_groups.manage",
  "usage.global",
  "audit.read",
  "platform.admin",
  "users.manage",
  "orgs.manage",
];
const MEMBER_CAPS = ["profile.self", "keys.personal", "usage.self", "logs.self", "infer"];

const navState = vi.hoisted(() => ({ pathname: "/ui/api-keys" }));

vi.mock("next/navigation", () => ({
  usePathname: () => navState.pathname,
}));

const { mockUseAuthorized, mockUseOrganizations } = vi.hoisted(() => {
  const mockUseAuthorized = vi.fn(() => ({
    userId: "test-user-id",
    accessToken: "test-access-token",
    userRole: "admin",
    isViewOnly: false,
    token: "test-token",
    userEmail: "test@example.com",
    premiumUser: false,
    disabledPersonalKeyCreation: false,
    showSSOBanner: false,
  }));

  const mockUseOrganizations = vi.fn(() => ({
    data: [],
    isLoading: false,
    error: null,
  }));

  return { mockUseAuthorized, mockUseOrganizations };
});

vi.mock("@/app/(dashboard)/hooks/useAuthorized", () => ({
  default: mockUseAuthorized,
}));

vi.mock("@/app/(dashboard)/hooks/organizations/useOrganizations", () => ({
  useOrganizations: mockUseOrganizations,
}));

vi.mock("@/app/(dashboard)/hooks/teams/useTeams", () => ({
  useTeams: () => ({ data: [], isLoading: false, error: null }),
}));

vi.mock("@/app/(dashboard)/hooks/uiConfig/useUIConfig", () => {
  return {
    useUIConfig: () => ({
      data: { admin_ui_disabled: false },
      isLoading: false,
    }),
  };
});

// The redesigned sidebar reads the custom logo from ThemeContext; the test tree
// has no ThemeProvider, so stub the hook.
const unbrandedTheme = () => ({
  logoUrl: null as string | null,
  logoUrlDark: null as string | null,
  faviconUrl: null as string | null,
  setLogoUrl: vi.fn(),
  setLogoUrlDark: vi.fn(),
  setFaviconUrl: vi.fn(),
});
const mockUseThemeImpl = unbrandedTheme;
vi.mock("@/contexts/ThemeContext", () => ({
  useTheme: () => mockUseThemeImpl(),
}));

// Version tag + logout target come from network hooks; keep them inert in unit tests.
vi.mock("@/app/(dashboard)/hooks/healthReadiness/useHealthReadinessDetails", () => ({
  useHealthReadinessDetails: () => ({ data: undefined }),
}));
vi.mock("@/app/(dashboard)/hooks/useLogout", () => ({
  useLogout: () => vi.fn(),
}));

const collectNavKeys = (): string[] =>
  menuGroups.flatMap((group) => group.items.flatMap((item) => [item.key, ...(item.children ?? []).map((c) => c.key)]));

// Every place a page id appears in the nav, as "GROUP" for a top-level item or
// "GROUP > parentKey" for a child.
const placementsOf = (page: string): string[] =>
  menuGroups.flatMap((group) => [
    ...group.items.filter((item) => item.page === page).map(() => group.groupLabel),
    ...group.items.flatMap((item) =>
      (item.children ?? []).filter((child) => child.page === page).map(() => `${group.groupLabel} > ${item.key}`),
    ),
  ]);

describe("Sidebar (leftnav)", () => {
  const defaultProps = { collapsed: false };

  const labels = (): string[] =>
    Array.from(document.querySelectorAll("[data-slot='sidebar-menu-button'], a, button"))
      .map((el) => el.textContent ?? "")
      .filter(Boolean);

  afterEach(() => {
    identity.current = {
      user_id: "test-user-id",
      user_role: "admin",
      kind: "session",
      capabilities: PLATFORM_ADMIN_CAPS,
      teams: [],
    };
    testQueryClient.clear();
    quotaMenu.mockReset().mockResolvedValue({ organizations: [] });
    navState.pathname = "/ui/api-keys";
    setActiveLocale("en");
  });

  describe("layering by identity", () => {
    /** 普通组织成员应能发现本人填报和申请入口；导航不假设管理员权限，实际操作由页面上下文授权；组件卸载即清理。 */
    it("shows monthly forms to members without granting administration", () => {
      setIdentity(MEMBER_CAPS, [{ team_id: "t1", role: "member" }]);
      renderWithProviders(<Sidebar {...defaultProps} />);
      expect(screen.getByRole("link", { name: "My submissions", exact: true })).toHaveAttribute(
        "href",
        "/ui/monthly-forms",
      );
      expect(screen.getByRole("link", { name: "Requests & approvals", exact: true })).toHaveAttribute(
        "href",
        "/ui/quota-requests",
      );
      expect(screen.queryByRole("link", { name: "Budget management", exact: true })).not.toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Organizations", exact: true })).not.toBeInTheDocument();
    });
    /** 只有导出、团队池和组织审批管理授权的普通用户能看到相应入口，不能借此看到平台其他菜单或团队目录。卸载后重置身份。 */
    it("exposes only the delegated plan, access and pool entries", async () => {
      setIdentity(MEMBER_CAPS);
      quotaMenu.mockResolvedValueOnce({
        organizations: [
          {
            id: "o",
            permissions: ["entry.export", "pool.read", "workflow.manage"],
            grants: [{ action: "workflow.manage", team_ids: [] }],
          },
        ],
      });
      renderWithProviders(<Sidebar {...defaultProps} />);
      expect(await screen.findByRole("link", { name: "Budget management" })).toHaveAttribute("href", "/ui/quota-plans");
      expect(screen.getByRole("link", { name: "Team pools" })).toHaveAttribute("href", "/ui/teams?pool=*");
      expect(screen.getByRole("link", { name: "Access & workflows" })).toHaveAttribute(
        "href",
        "/ui/platform-permissions",
      );
      for (const name of ["Teams", "Users", "Models + Endpoints", "Audit Logs"])
        expect(screen.queryByRole("link", { name, exact: true })).not.toBeInTheDocument();
      expect(quotaMenu).toHaveBeenCalledWith("test-access-token");
    });

    /** 模拟业务授权先于平台身份返回的首次加载。此时禁止短暂显示仅团队池的错误入口。恢复测试身份，无持久化写入。 */
    it("does not replace Teams with a pool-only link while the directory role is loading", async () => {
      identity.pending = true;
      try {
        quotaMenu.mockResolvedValueOnce({ organizations: [{ id: "o", permissions: ["form.read", "pool.read"] }] });
        renderWithProviders(<Sidebar {...defaultProps} />);
        expect(await screen.findByRole("link", { name: "Budget management" })).toBeVisible();
        expect(screen.queryByRole("link", { name: "Team pools" })).not.toBeInTheDocument();
      } finally {
        identity.pending = false;
      }
    });

    /** 组织授权读取失败时只保留个人任务，不能根据令牌中的管理员标签补齐未知的授权。无持久化数据。 */
    it("keeps personal tasks discoverable if role lookup fails", async () => {
      setIdentity(MEMBER_CAPS);
      quotaMenu.mockRejectedValueOnce(new Error("unavailable"));
      renderWithProviders(<Sidebar {...defaultProps} />);
      expect(await screen.findByRole("link", { name: "My submissions" })).toBeVisible();
      expect(screen.getByRole("link", { name: "Requests & approvals" })).toBeVisible();
      expect(screen.queryByRole("link", { name: "Budget management" })).not.toBeInTheDocument();
      expect(screen.queryByRole("link", { name: "Access & workflows" })).not.toBeInTheDocument();
      expect(quotaMenu).toHaveBeenCalled();
    });

    it("gives a platform administrator every group", () => {
      setIdentity(PLATFORM_ADMIN_CAPS);
      renderWithProviders(<Sidebar {...defaultProps} />);
      const text = labels().join(" | ");
      expect(text).toContain("Virtual Keys");
      expect(text).toContain("Usage");
      expect(text).toContain("Organizations");
      expect(text).toContain("Users");
      expect(text).toContain("Models + Endpoints");
      expect(text).toContain("Routing & Load Balancing");
      expect(screen.getByRole("link", { name: "Audit Logs" })).toHaveAttribute("href", "/ui/audit-logs");
    });

    it("keeps platform administration away from a plain member", () => {
      setIdentity(MEMBER_CAPS, [{ team_id: "t1", role: "member" }]);
      renderWithProviders(<Sidebar {...defaultProps} />);
      const text = labels().join(" | ");
      // The deployment's own configuration is not a team's business, and the
      // server refuses every one of these routes to this caller.
      expect(text).not.toContain("Organizations");
      expect(text).not.toContain("Teams");
      expect(text).not.toContain("Users");
      expect(text).not.toContain("Internal Users");
      expect(text).not.toContain("Models + Endpoints");
      expect(text).not.toContain("Routing & Load Balancing");
      expect(text).not.toContain("Price data");
      expect(text).not.toContain("Audit Logs");
    });

    it("still gives a plain member their own pages and their team's", () => {
      setIdentity(MEMBER_CAPS, [{ team_id: "t1", role: "member" }]);
      renderWithProviders(<Sidebar {...defaultProps} />);
      const text = labels().join(" | ");
      expect(text).toContain("Virtual Keys");
      expect(text).toContain("Usage");
      expect(text).toContain("Logs");
      expect(text).not.toContain("Teams");
      expect(text).not.toContain("Organizations");
      expect(text).not.toContain("Users");
    });

    it("gives a caller who belongs to no team no team group", () => {
      // A group with nothing in it is dropped rather than rendered as an empty
      // heading, because an empty heading reads as a page that failed to load.
      setIdentity(MEMBER_CAPS, []);
      renderWithProviders(<Sidebar {...defaultProps} />);
      const text = labels().join(" | ");
      expect(text).not.toContain("Teams");
      expect(text).not.toContain("Permissions");
    });

    it("shows a team administrator the team pages but not platform administration", () => {
      setIdentity(
        ["profile.self", "keys.personal", "teams.read", "teams.manage", "projects.manage"],
        [{ team_id: "t1", role: "team_admin" }],
      );
      renderWithProviders(<Sidebar {...defaultProps} />);
      const text = labels().join(" | ");
      expect(text).toContain("Teams");
      expect(text).toContain("Users");
      expect(text).not.toContain("Organizations");
      expect(text).not.toContain("Models + Endpoints");
      expect(text).not.toContain("Audit Logs");
    });

    it("hides audit logs from organization administrators", () => {
      setIdentity(MEMBER_CAPS);
      mockUseOrganizations.mockReturnValueOnce({
        data: [{ organization_id: "org-1", members: [{ user_id: "test-user-id", user_role: "org_admin" }] }] as any,
        isLoading: false,
        error: null,
      });
      renderWithProviders(<Sidebar {...defaultProps} />);
      expect(screen.queryByRole("link", { name: "Audit Logs" })).not.toBeInTheDocument();
    });
  });

  describe("menu structure", () => {
    it("keeps the team group together and in one place", () => {
      // The team's scope is one menu, not scattered across the sidebar: a team
      // administrator manages the same pages a member reads.
      for (const page of ["teams", "projects", "organizations", "users"]) {
        expect(placementsOf(page)).toEqual(["nav.groups.team"]);
      }
      // The removed features must not linger in the menu: a link to a page
      // whose directory is gone is a 404 behind a click.
      for (const page of ["access-groups", "mcp-servers", "skills"]) {
        expect(placementsOf(page)).toEqual([]);
      }
    });

    it("keeps every platform page in the platform group", () => {
      for (const page of ["models", "price-data", "guardrails", "audit-logs"]) {
        expect(placementsOf(page)).toEqual(["nav.groups.platform"]);
      }
    });

    it("has no duplicate keys among all menu items", () => {
      const keys = collectNavKeys();
      const duplicates = keys.filter((key, i) => keys.indexOf(key) !== i);
      expect(duplicates).toEqual([]);
    });

    it("marks the groups only a platform administrator sees", () => {
      const gated = menuGroups.filter((g) => g.requiresPlatformAdmin).map((g) => g.groupLabel);
      expect(gated).toEqual(["nav.groups.platform", "nav.groups.settings"]);
    });

    it("renders a group with no children as a plain link, not a toggle", () => {
      // Every group in the new structure lists leaves directly. A group rendered
      // as a toggle with nothing under it would open onto nothing, so the
      // sidebar must offer it as a link.
      setIdentity(PLATFORM_ADMIN_CAPS);
      renderWithProviders(<Sidebar {...defaultProps} />);
      expect(screen.getByRole("link", { name: t("nav.organizations") })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: t("nav.groups.platform") })).not.toBeInTheDocument();
    });
  });

  describe("i18n", () => {
    it("renders the group headings in Simplified Chinese", () => {
      setIdentity(PLATFORM_ADMIN_CAPS);
      setActiveLocale("zh-CN");
      renderWithProviders(<Sidebar {...defaultProps} />);
      // Group headings are rendered as labels above their items, so the test
      // asserts on the heading text the deployment ships, not on an item.
      expect(document.body).toHaveTextContent("平台管理");
      expect(document.body).toHaveTextContent("团队");
    });
  });

  describe("breadcrumbs", () => {
    it("names the section and page for a leaf", () => {
      const crumb = getBreadcrumb("/ui/api-keys");
      expect(crumb.section).toBe(t("nav.groups.mine"));
    });

    /** 在已有方案地址验证中英文预算管理面包屑和快捷入口。使用两种语言核对标题与跳转文案，测试后由套件恢复语言。 */
    it("names the existing plan route and shortcut consistently in both locales", () => {
      setActiveLocale("zh-CN");
      expect(getBreadcrumb("/ui/quota-plans").title).toBe("预算管理");
      expect(t("monthlyForms.studio.openPlans")).toBe("前往预算管理");
      setActiveLocale("en");
      expect(getBreadcrumb("/ui/quota-plans").title).toBe("Budget management");
      expect(t("monthlyForms.studio.openPlans")).toBe("Go to budget management");
    });

    it("falls back to a prettified route for a page not in the menu", () => {
      const crumb = getBreadcrumb("/ui/some-unknown-page");
      expect(crumb.title).toBe("Some Unknown Page");
    });
  });
});

/** 前置菜单定义，验证所有观测入口包含模型监控并生成翻译面包屑；不写外部数据，无清理需求。 */
it("includes model monitor in observability", () => {
  expect(
    menuGroups
      .find((group) => group.groupLabel === "nav.groups.observability")
      ?.items.some((item) => item.key === "model-monitor"),
  ).toBe(true);
  expect(getBreadcrumb("/ui/model-monitor").title).toBe(t("nav.modelMonitor"));
});

/** 消息中心不属于密钥菜单；前置真实路由匹配，未知路由不得伪造当前页，DOM 自动清理。 */
it("does not highlight keys when viewing the notification center", () => {
  navState.pathname = "/ui/message-center";
  renderWithProviders(<Sidebar collapsed={false} />);
  expect(screen.getByRole("link", { name: t("nav.apiKeys") })).not.toHaveAttribute("data-active");
});

/** 对账导航使用天平，审计继续使用日志图标；读取静态菜单验证独立识别，不挂载页面或写数据。 */
it("distinguishes reconciliation from audit with a scale icon", () => {
  const items = menuGroups.flatMap((group) => group.items);
  const reconciliation = items.find((item) => item.key === "reconciliation")?.icon;
  const audit = items.find((item) => item.key === "audit-logs")?.icon;
  expect(isValidElement(reconciliation) && reconciliation.type).toBe(Scale);
  expect(isValidElement(audit) && audit.type).toBe(ScrollText);
});
