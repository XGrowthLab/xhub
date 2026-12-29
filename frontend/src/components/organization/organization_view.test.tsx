import React from "react";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { vi, test, expect, beforeEach } from "vitest";
import { renderWithProviders, testQueryClient } from "../../../tests/test-utils";
import OrganizationInfoView from "./organization_view";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { useOrganization } from "@/app/(dashboard)/hooks/organizations/useOrganizations";
import { I18nProvider, translate } from "@/i18n";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/organizations",
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

// Mock networking calls used by the component's mutation handlers.
vi.mock("../networking", () => {
  return {
    __esModule: true,
    organizationMemberAddCall: vi.fn(),
    organizationMemberUpdateCall: vi.fn(),
    organizationMemberDeleteCall: vi.fn(),
    organizationUpdateCall: vi.fn(),
    getRouteTemplatesCall: vi.fn().mockResolvedValue([]),
    getRouteTemplateBindingCall: vi.fn().mockResolvedValue({
      route_template_id: "",
      effective: { scope_type: "platform" },
    }),
    serverRootPath: "",
  };
});

// Mock the React Query hook the component now reads org data from. The component
// also imports organizationKeys (used inside mutation handlers for invalidation),
// so provide a stub shape here too.
vi.mock("@/app/(dashboard)/hooks/organizations/useOrganizations", () => ({
  useOrganization: vi.fn(),
  organizationKeys: {
    all: ["organizations"],
    list: () => ["organizations", "list", { params: {} }],
    detail: (id: string) => ["organizations", "detail", id],
  },
}));

const mockUseOrganization = vi.mocked(useOrganization);

// Mock noisy/heavy child components to keep this test focused on render
vi.mock("../object_permissions_view", () => ({
  __esModule: true,
  default: () => <div data-testid="object-permissions-view" />,
}));
vi.mock("../team/edit_membership", () => ({
  __esModule: true,
  default: () => null,
}));
vi.mock("../common_components/user_search_modal", () => ({
  __esModule: true,
  default: () => null,
}));
vi.mock("../vector_store_management/VectorStoreSelector", () => ({
  __esModule: true,
  default: () => null,
}));
vi.mock("../mcp_server_management/MCPServerSelector", () => ({
  __esModule: true,
  default: () => null,
}));
const mockUseTeamsData = {
  data: [
    {
      team_id: "team_123",
      team_alias: "Engineering Team",
    },
    {
      team_id: "team_456",
      team_alias: "Marketing Team",
    },
  ],
};

const mockUseTeams = vi.fn(() => mockUseTeamsData);

vi.mock("@/app/(dashboard)/hooks/teams/useTeams", () => ({
  useTeams: () => mockUseTeams(),
  useTeam: () => ({ data: undefined }),
}));

const mockOrg = {
  organization_alias: "Acme Corp",
  organization_id: "org_123",
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
  created_by: "admin@example.com",
  spend: 0,
  models: ["gpt-4o-mini"],
  litellm_budget_table: {
    tpm_limit: null,
    rpm_limit: null,
    max_budget: 1000,
    budget_duration: "30d",
    max_parallel_requests: null,
  },
  object_permission: {},
  members: [],
  teams: [],
  metadata: null,
};

beforeEach(() => {
  mockUseOrganization.mockReset();
});

/** 在独立查询缓存中核验本月新增统计只按当前组织的授权加载，其他组织的管理权不能借用。
 * 模拟只读导航与月度汇总，核对无预警操作、无上限。结束后还原接口并卸载页面，无实际后台写入。 */
test.each([true, false])(
  "scopes the read-only monthly totals to the current organization (admin %s)",
  async (admin) => {
    const id = mockOrg.organization_id;
    // 公共查询客户端会跨用例缓存。不同身份使用不同会话键，收尾只删除本例的导航与工作区缓存。
    const token = admin ? "org-admin-session" : "team-reader-session";
    mockUseOrganization.mockReturnValue({ data: { ...mockOrg, monthly_credits: true }, isLoading: false } as ReturnType<
      typeof useOrganization
    >);
    const navigation = vi.spyOn(monthlyAPI, "navigation").mockResolvedValue({
      organizations: [
        { id: "elsewhere", name: "Elsewhere", permissions: [], monthly_credits: true, can_manage_roles: true },
        {
          id,
          name: mockOrg.organization_alias,
          permissions: ["pool.read"],
          monthly_credits: true,
          can_manage_roles: admin,
        },
      ],
    });
    const studio = vi.spyOn(monthlyAPI, "studio").mockResolvedValue({
      rows: [],
      tickets: [],
      links: [],
      templates: [],
      pools: [],
      history: [],
      wallet: {
        month: "2027-01",
        ends: "2027-01-31T16:00:00Z",
        admin,
        system: false,
        available: 0,
        spent: 0,
        mine: [],
        totals: [{ month: "2027-01", added: 123, scheduled: 0 }],
      },
    });
    try {
      const page = renderWithProviders(
        <I18nProvider initialLocale="en">
          <OrganizationInfoView
            organizationId={id}
            onClose={() => {}}
            accessToken={token}
            is_org_admin={admin}
            is_proxy_admin={false}
            userModels={[]}
            editOrg={false}
          />
        </I18nProvider>,
      );
      await screen.findByRole("link", { name: translate("en", "monthlyForms.studio.pools") });
      const label = translate("en", "monthlyForms.studio.credits.monthTotal");
      if (admin) {
        expect(await screen.findByText(label)).toBeVisible();
        expect(screen.getByText("$123")).toBeVisible();
        expect(screen.queryByText(/budget cap|monthly alert|monthly warning/i)).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: /alert|warning/i })).not.toBeInTheDocument();
        expect(studio).toHaveBeenCalledWith(token, id);
      } else {
        expect(screen.queryByText(label)).not.toBeInTheDocument();
        expect(screen.queryByText("$123")).not.toBeInTheDocument();
        expect(studio).not.toHaveBeenCalled();
      }
      page.unmount();
    } finally {
      testQueryClient.removeQueries({ queryKey: ["quota-navigation", token] });
      testQueryClient.removeQueries({ queryKey: ["cycle-studio", token, id] });
      navigation.mockRestore();
      studio.mockRestore();
    }
  },
);

test("renders organization view after loading data", async () => {
  mockUseOrganization.mockReturnValue({ data: mockOrg, isLoading: false } as any);

  renderWithProviders(
    <OrganizationInfoView
      organizationId="org_123"
      onClose={() => {}}
      accessToken="test-token"
      is_org_admin={false}
      is_proxy_admin={false}
      userModels={[]}
      editOrg={false}
    />,
  );

  const [orgName] = await screen.findAllByText("Acme Corp");
  expect(orgName).toBeInTheDocument();
});

test("should display empty state when organization has no members", async () => {
  mockUseOrganization.mockReturnValue({ data: mockOrg, isLoading: false } as any);

  const user = userEvent.setup();
  renderWithProviders(
    <OrganizationInfoView
      organizationId="org_123"
      onClose={() => {}}
      accessToken="test-token"
      is_org_admin={false}
      is_proxy_admin={false}
      userModels={[]}
      editOrg={false}
    />,
  );

  await waitFor(() => {
    expect(screen.getByText("Acme Corp")).toBeInTheDocument();
  });

  await user.click(screen.getByRole("tab", { name: "Organization administrators" }));

  await waitFor(() => {
    expect(screen.getByText("No organization administrators")).toBeInTheDocument();
  });
});

test("should display team aliases when teams are available", async () => {
  const orgWithTeams = {
    ...mockOrg,
    teams: [{ team_id: "team_123" }, { team_id: "team_456" }],
  };
  mockUseOrganization.mockReturnValue({ data: orgWithTeams, isLoading: false } as any);

  renderWithProviders(
    <OrganizationInfoView
      organizationId="org_123"
      onClose={() => {}}
      accessToken="test-token"
      is_org_admin={false}
      is_proxy_admin={false}
      userModels={[]}
      editOrg={false}
    />,
  );

  await waitFor(() => {
    expect(screen.getByText("Engineering Team")).toBeInTheDocument();
    expect(screen.getByText("Marketing Team")).toBeInTheDocument();
  });
});

test("should display team ID as fallback when alias is not found", async () => {
  mockUseTeams.mockReturnValueOnce({
    data: [
      {
        team_id: "team_123",
        team_alias: "Engineering Team",
      },
    ],
  });

  const orgWithUnknownTeam = {
    ...mockOrg,
    teams: [{ team_id: "team_999" }],
  };
  mockUseOrganization.mockReturnValue({ data: orgWithUnknownTeam, isLoading: false } as any);

  renderWithProviders(
    <OrganizationInfoView
      organizationId="org_123"
      onClose={() => {}}
      accessToken="test-token"
      is_org_admin={false}
      is_proxy_admin={false}
      userModels={[]}
      editOrg={false}
    />,
  );

  await waitFor(() => {
    expect(screen.getByText("team_999")).toBeInTheDocument();
  });
});

test("links each team badge to that team's detail page", async () => {
  const orgWithTeams = {
    ...mockOrg,
    teams: [{ team_id: "team_123" }, { team_id: "team_456" }],
  };
  mockUseOrganization.mockReturnValue({ data: orgWithTeams, isLoading: false } as any);

  renderWithProviders(
    <OrganizationInfoView
      organizationId="org_123"
      onClose={() => {}}
      accessToken="test-token"
      is_org_admin={false}
      is_proxy_admin={false}
      userModels={[]}
      editOrg={false}
    />,
  );

  await waitFor(() => {
    expect(screen.getByRole("link", { name: "Engineering Team" })).toHaveAttribute(
      "href",
      expect.stringContaining("/teams?team=team_123"),
    );
    expect(screen.getByRole("link", { name: "Marketing Team" })).toHaveAttribute(
      "href",
      expect.stringContaining("/teams?team=team_456"),
    );
  });
});

test("model badges stay non-clickable", async () => {
  mockUseOrganization.mockReturnValue({ data: mockOrg, isLoading: false } as any);

  renderWithProviders(
    <OrganizationInfoView
      organizationId="org_123"
      onClose={() => {}}
      accessToken="test-token"
      is_org_admin={false}
      is_proxy_admin={false}
      userModels={[]}
      editOrg={false}
    />,
  );

  await waitFor(() => {
    expect(screen.getByText("gpt-4o-mini")).toBeInTheDocument();
  });
  expect(screen.queryByRole("link", { name: "gpt-4o-mini" })).not.toBeInTheDocument();
});

/** 已打开组织设置页为前置条件，验证取消弹窗保留该页签、丢弃草稿，测试框架清理组件与替身。 */
test("cancels a settings draft without leaving the current tab", async () => {
  mockUseOrganization.mockReturnValue({ data: mockOrg, isLoading: false } as any);

  const user = userEvent.setup();
  renderWithProviders(
    <OrganizationInfoView
      organizationId="org_123"
      onClose={() => {}}
      accessToken="test-token"
      is_org_admin={false}
      is_proxy_admin={true}
      userModels={[]}
      editOrg={false}
    />,
  );

  await user.click(screen.getByRole("tab", { name: "Settings" }));
  await user.click(await screen.findByRole("button", { name: /Edit Settings/i }));

  const dialog = await screen.findByRole("dialog", { name: "Organization Settings" });
  const alias = within(dialog).getByRole("textbox", { name: "Organization Name" });
  const savedName = alias.getAttribute("value");
  await user.clear(alias);
  await user.type(alias, "Renamed Org");
  expect(alias).toHaveValue("Renamed Org");

  await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.getByRole("tab", { name: "Settings" })).toHaveAttribute("aria-selected", "true");
  await user.click(screen.getByRole("button", { name: "Edit Settings" }));
  expect(await screen.findByRole("textbox", { name: "Organization Name" })).toHaveValue(savedName);
});

/** 前置为可编辑的组织设置弹窗，验证从弹窗内切换语言后原样保留元数据草稿；测试卸载后不提交更改。 */
test("switches the edit dialog language without changing the metadata draft", async () => {
  mockUseOrganization.mockReturnValue({ data: mockOrg, isLoading: false } as any);
  const user = userEvent.setup();
  renderWithProviders(
    <I18nProvider initialLocale="en">
      <OrganizationInfoView
        organizationId="org_123"
        onClose={() => {}}
        accessToken="test-token"
        is_org_admin={false}
        is_proxy_admin={true}
        userModels={[]}
        editOrg={true}
      />
    </I18nProvider>,
  );
  const draft = '{"note":"保留原文"}';
  const dialog = within(await screen.findByRole("dialog", { name: "Organization Settings" }));
  fireEvent.change(dialog.getByRole("textbox", { name: "Metadata" }), { target: { value: draft } });
  await user.click(dialog.getByRole("button", { name: "中文", exact: true }));
  expect(dialog.getByRole("heading", { name: translate("zh-CN", "Organization Settings") })).toBeVisible();
  expect(dialog.getByRole("textbox", { name: translate("zh-CN", "Metadata") })).toHaveValue(draft);
  await user.click(dialog.getByRole("button", { name: "English", exact: true }));
  expect(dialog.getByRole("textbox", { name: "Metadata" })).toHaveValue(draft);
});

/** 零速率上限显式显示为零；前置两个以零配置的限流字段，检查概览和设置的键值语义，测试框架清理。 */
test("renders a tpm/rpm limit of 0 as 0 in the overview and settings tabs, never as Unlimited", async () => {
  const zeroLimitOrg = {
    ...mockOrg,
    litellm_budget_table: { ...mockOrg.litellm_budget_table, tpm_limit: 0, rpm_limit: 0 },
  };
  mockUseOrganization.mockReturnValue({ data: zeroLimitOrg, isLoading: false } as unknown as ReturnType<
    typeof useOrganization
  >);

  const user = userEvent.setup();
  renderWithProviders(
    <OrganizationInfoView
      organizationId="org_123"
      onClose={() => {}}
      accessToken="test-token"
      is_org_admin={false}
      is_proxy_admin={true}
      userModels={[]}
      editOrg={false}
    />,
  );

  const overview = await screen.findByRole("tabpanel", { name: "Overview" });
  for (const label of ["Tokens per minute Limit (TPM)", "Requests per minute Limit (RPM)"]) {
    expect(within(overview).getByText(label).nextElementSibling).toHaveTextContent(/^0$/);
  }

  await user.click(screen.getByRole("tab", { name: "Settings" }));
  const settings = await screen.findByRole("tabpanel", { name: "Settings" });
  for (const label of ["Tokens per minute Limit (TPM)", "Requests per minute Limit (RPM)"]) {
    expect(within(settings).getByText(label).nextElementSibling).toHaveTextContent(/^0$/);
  }
});
