import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
import { locateQuota } from "./QuotaRoute";
import PersonalPage from "@/app/(dashboard)/monthly-forms/page";
import PlansPage from "@/app/(dashboard)/quota-plans/page";
import RequestsPage from "@/app/(dashboard)/quota-requests/page";
import TeamsPage from "@/app/(dashboard)/teams/page";
import { QuotaContextLinks, directoryQuotaLinks } from "./QuotaContextLinks";
import { hasReviewAccess, canOpenPlans, canOpenPools, canOpenPermissions, quotaHref, availableScopes } from "./quotaAccess";
import { MemberPlans, memberScopes, memberPlanRows } from "./MemberPlans";
import { recordsForPlan } from "./StudioPanel";
import { IssueLog } from "./IssueLog";
import { PlanIndex, visiblePlans } from "./PlanIndex";
import { planAudience } from "./PlanPresentation";
import { PlanResources } from "./PlanResources";
import { draftOptions } from "./MonthlyFormEditor";
import type { Dispatch, Template, Operations, Ticket } from "./studio";
import type { MonthlyForm, MonthlyOrganization } from "./types";

const api = vi.hoisted(() => ({
  navigation: vi.fn(),
  studio: vi.fn(),
  context: vi.fn(),
  forms: vi.fn(),
  detail: vi.fn(),
  deleteDraft: vi.fn(),
}));
const location = vi.hoisted(() => ({ search: "", accessToken: "session-A" }));
const teams = vi.hoisted(() => vi.fn(() => null));
vi.mock("@/lib/http/monthlyForms", () => ({ monthlyAPI: api }));
vi.mock("@/app/(dashboard)/hooks/useAuthorized", () => ({
  default: () => ({ accessToken: location.accessToken, userId: "viewer", userRole: "user" }),
}));
vi.mock("next/navigation", () => ({ useSearchParams: () => new URLSearchParams(location.search) }));
vi.mock("@/components/Teams", () => ({ default: teams }));

const org: MonthlyOrganization = {
  id: "org",
  name: "Org",
  can_manage_roles: false,
  teams: [
    { id: "d", name: "开发" },
    { id: "ops", name: "运营" },
  ],
  permissions: ["entry.export", "pool.read", "cycle.confirm"],
  grants: [
    { action: "entry.export", team_ids: ["ops"] },
    { action: "pool.read", team_ids: ["d"] },
    { action: "cycle.confirm", team_ids: ["d"] },
  ],
};
const teamsOfUser = [{ team_id: "d", organization_id: "org" }];
const isolated = { ...org, id: "other", name: "Other", grants: [{ action: "cycle.confirm" as const, team_ids: [] }] };
const when = Date.parse("2026-12-10T06:00:00Z");
const start = "2027-01-01T00:00:01Z",
  end = "2027-02-01T00:00:00Z";
/** 生成授权组织的测试方案。参数仅覆盖本例需要的字段，独立对象无数据库写入。 */
function plan(patch: Partial<MonthlyForm> = {}): MonthlyForm {
  return {
    id: "A",
    organization_id: "org",
    title: "示例 Alpha",
    description: "",
    month: "2027-01",
    timezone: "Asia/Shanghai",
    opens_at: "2026-12-01T00:00:00Z",
    closes_at: start,
    period_start: start,
    period_end: end,
    options: [],
    default_option_id: "",
    team_ids: ["d"],
    status: "published",
    revision: 2,
    linked: true,
    studio: true,
    automatic: true,
    ...patch,
  };
}
/** 构造用于只读目录和台账的发放行。指定基础场景或异常字段，不向真实服务发送。 */
function row(patch: Partial<Dispatch> = {}): Dispatch {
  return {
    form: "A",
    title: "示例 Alpha",
    name: "User",
    user: "u",
    team: "d",
    team_name: "开发",
    month: "2027-01",
    start,
    end,
    source: "unfilled",
    state: "collecting",
    detail: "",
    amount: 500,
    choice: "A",
    token: "",
    verify: false,
    confirm: true,
    option: "A",
    linked: true,
    automatic: true,
    approval: false,
    ...patch,
  };
}
/** 生成审批历史，便于核对按方案过滤时是否跨单。只提供模拟数据，不触发表决。 */
function receipt(form: string): Ticket {
  return {
    form,
    id: "ticket-" + form,
    kind: "change",
    team: "d",
    state: "pending",
    revision: 1,
    created_at: start,
    end,
    mine: false,
    can_vote: false,
    can_manage: false,
    payload: { template_name: "flow", version: 2, index: 0, applicant: "u", old: 0, delta: 1, accepted: 1 },
  };
}
/** 生成同时包含多份方案、发放历史与审批的查询响应。参数为本例授权行，无外部副作用。 */
function workspace(rows: Dispatch[] = []): Operations["data"] {
  return {
    rows,
    observedAt: when,
    templates: [],
    pools: [],
    links: [],
    tickets: rows.map((r) => receipt(r.form)),
    history: rows.map((r) => ({
      batch: r.form + "-batch",
      user: r.user,
      form: r.form,
      actor: "issuer",
      amount: r.amount,
      updated_at: start,
      state: "applied",
      detail: "",
      reason: "memo " + r.title,
    })),
  };
}

let client: QueryClient;
beforeEach(() => {
  vi.resetAllMocks();
  location.search = "";
  window.history.replaceState(null, "", "/ui/");
  location.accessToken = "session-A";
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  api.navigation.mockResolvedValue({ organizations: [org, isolated] });
  api.context.mockResolvedValue({ organizations: [org] });
  api.studio.mockResolvedValue(workspace());
  api.forms.mockResolvedValue({ forms: [] });
});
afterEach(() => {
  cleanup();
  client.clear();
  window.history.replaceState(null, "", "/ui/");
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
});

/** 为真实入口提供单例测试缓存和语言环境，允许同一页面切换会话；每例结束清空对象与 DOM。 */
function mount(node: ReactNode, locale: "zh-CN" | "en" = "en") {
  const tree = (n: ReactNode) => (
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale={locale}>{n}</I18nProvider>
    </QueryClientProvider>
  );
  const result = render(tree(node));
  return (n: ReactNode) => result.rerender(tree(n));
}

/** 按每个资源的动作匹配独立范围；核对仅审批、未知团队、跨组织、空授权和组织授权。纯函数无需清理。 */
it("does not combine grants from different actions, organizations or resources", () => {
  expect(canOpenPlans(org)).toBe(true);
  expect(canOpenPermissions(org)).toBe(false);
  expect(canOpenPermissions({ ...org, grants: [{ action: "workflow.manage", team_ids: ["d"] }] })).toBe(false);
  expect(canOpenPermissions({ ...org, grants: [{ action: "workflow.manage", team_ids: [] }] })).toBe(true);
  expect(canOpenPermissions({ ...org, permissions: ["model.read"] })).toBe(true);
  expect(canOpenPermissions({ ...org, can_manage_roles: true })).toBe(true);
  expect(canOpenPools(org, "d")).toBe(true);
  expect(canOpenPools(org, "ops")).toBe(false);
  expect(canOpenPools({ ...org, grants: undefined }, "ops")).toBe(false);
  expect(
    canOpenPools({ ...org, permissions: ["pool.request"], grants: [{ action: "pool.request", team_ids: [] }] }, "ops"),
  ).toBe(true);
  const finance: MonthlyOrganization = {
    ...org,
    monthly_credits: true,
    permissions: ["cycle.read"],
    grants: [{ action: "cycle.read", team_ids: ["d"] }],
  };
  expect(canOpenPools(finance, "d")).toBe(true);
  expect(canOpenPools(finance, "ops")).toBe(false);
  expect(canOpenPools({ ...finance, monthly_credits: false }, "d")).toBe(false);
  expect(availableScopes([finance], "pools")).toEqual([finance]);
  const viewer: MonthlyOrganization = { ...org, permissions: ["quota.review"], grants: [] };
  expect(availableScopes([viewer, org], "plans")).toEqual([org]);
  expect(availableScopes([viewer, org], "approvals")).toEqual([viewer, org]);
  expect(directoryQuotaLinks([org], "org")).toEqual({ plans: true, pools: true, permissions: false });
  expect(directoryQuotaLinks([{ ...org, can_manage_roles: true }], "org").permissions).toBe(true);
  expect(directoryQuotaLinks([{ ...org, can_manage_roles: true }], "org", "d").permissions).toBe(false);
  for (const args of [
    ["missing", "d"],
    ["org", "ops"],
    [undefined, "d"],
  ] as const)
    expect(directoryQuotaLinks([org], args[0], args[1])).toEqual({ plans: false, pools: false, permissions: false });
});

/** 外部样式的组织和方案编号仅进入站内查询参数。缺少团队时指向授权团队总览，纯函数不创建历史。 */
it("encodes bookmarks in the console and limits parameters to the selected task", () => {
  expect(quotaHref("plans", "a/b", "https://bad.test/?foo")).toBe(
    "/ui/quota-plans?organization_id=a%2Fb&form_id=https%3A%2F%2Fbad.test%2F%3Ffoo",
  );
  expect(quotaHref("approvals", null, "ignored")).toBe("/ui/quota-requests");
  expect(quotaHref("approvals", "org", "a/b")).toBe("/ui/quota-requests?organization_id=org&request_id=a%2Fb");
  expect(quotaHref("pools")).toBe("/ui/teams?pool=*");
  expect(quotaHref("mine", "org", "f#1")).toBe("/ui/monthly-forms?organization_id=org&form_id=f%231");
});

/** 项目只跳所属团队池。切换会话、撤权、导航接口异常后不保留旧身份链接，不额外读取成员表。缓存由 afterEach 释放。 */
it("rechecks the parent team link after identity changes and hides it on failures", async () => {
  const change = mount(<QuotaContextLinks token={null} org="org" team="d" fromProject />);
  expect(api.navigation).not.toHaveBeenCalled();
  change(<QuotaContextLinks token="one" org="org" team="d" fromProject />);
  expect(await screen.findByRole("link", { name: "View parent team pool" })).toHaveAttribute(
    "href",
    "/ui/teams?organization_id=org&pool=d",
  );
  expect(screen.queryByText("Budget management")).not.toBeInTheDocument();
  api.navigation.mockRejectedValueOnce(new Error("unavailable"));
  change(<QuotaContextLinks token="two" org="org" team="d" fromProject />);
  await waitFor(() => expect(api.navigation).toHaveBeenCalledWith("two"));
  expect(screen.queryAllByRole("link")).toHaveLength(0);
  change(<QuotaContextLinks token="three" org="org" />);
  expect(await screen.findByRole("link", { name: "Budget management" })).toHaveAttribute(
    "href",
    "/ui/quota-plans?organization_id=org",
  );
  expect(screen.getByRole("link", { name: "Team pools" })).toHaveAttribute(
    "href",
    "/ui/teams?organization_id=org&pool=*",
  );
  expect(screen.queryByRole("link", { name: "Access & workflows" })).not.toBeInTheDocument();
  api.navigation.mockResolvedValueOnce({ organizations: [{ ...org, can_manage_roles: true }] });
  change(<QuotaContextLinks token="four" org="org" />);
  expect(await screen.findByRole("link", { name: "Access & workflows" })).toHaveAttribute(
    "href",
    "/ui/platform-permissions?organization_id=org",
  );
  expect(api.context).not.toHaveBeenCalled();
});

/** 已知团队必须位于该授权组织，组织级发放不能跨组织。成员、团队、关联及记录权限任一不符都跳过，纯数据无需清理。 */
it("uses verified memberships and authorized linked rows for user details", () => {
  expect(memberScopes([isolated, org], teamsOfUser)).toEqual([org]);
  expect(memberScopes([org, isolated], [{ team_id: "d" }])).toEqual([]);
  expect(memberScopes([org], [{ team_id: "ops", organization_id: "org" }])).toEqual([]);
  expect(memberScopes([org], [])).toEqual([]);
  const current = row(),
    older = row({ form: "old", start: "2025-12-01T00:00:00Z" });
  expect(
    memberPlanRows(
      [older, row({ team: "ops" }), row({ confirm: false }), row({ user: "someone" }), row({ linked: false }), current],
      "u",
      ["d"],
    ),
  ).toEqual([current, older]);
});

/** 成员弹窗延迟请求，授权失败可重试。未填时不显示拟发金额，跨用户不串数据，点击详情保留组织和表单。卸载清理缓存。 */
it("loads a member on demand, recovers and does not present defaults as choices", async () => {
  api.studio
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue(workspace([row(), row({ user: "other", form: "B", title: "Private" })]));
  const change = mount(<MemberPlans user="u" token="one" teams={teamsOfUser} />);
  const trigger = await screen.findByRole("button", { name: "View member plans" });
  expect(api.studio).not.toHaveBeenCalled();
  await userEvent.click(trigger);
  expect(await screen.findByRole("alert")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(await screen.findByText("示例 Alpha")).toBeVisible();
  expect(screen.queryByText(/Private|500/)).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "View details" })).toHaveAttribute(
    "href",
    "/ui/quota-plans?organization_id=org&form_id=A",
  );
  expect(api.studio).toHaveBeenLastCalledWith("one", "org");
  change(<MemberPlans user="unassigned" token="one" teams={teamsOfUser} />);
  expect(await screen.findByText("No visible allowance plans for this member.")).toBeVisible();
  expect(screen.queryByText("示例 Alpha")).not.toBeInTheDocument();
});

/** 管理列表按可见团队、月份和状态筛选，草稿优先，部分人员不得误标全员。只读比较且不修改服务端排序。 */
it("orders actionable plans and limits labels to the visible audience", () => {
  const open = plan(),
    draft = plan({ id: "D", status: "draft", user_ids: ["u1", "u2"] }),
    closed = plan({ id: "C", closes_at: "2026-10-01T00:00:00Z", team_ids: ["ops"] });
  const all = [closed, plan({ id: "s", organization_id: "secret" }), open, draft];
  expect(visiblePlans(all, org, when, { term: "", filter: "" }).map((v) => v.id)).toEqual(["D", "A", "C"]);
  expect(visiblePlans(all, org, when, { term: "开", filter: "open" })).toEqual([open]);
  expect(visiblePlans(all, org, when, { term: " alpha ", filter: "closed" })).toEqual([closed]);
  expect(visiblePlans(all, org, when, { term: "missing", filter: "" })).toEqual([]);
  expect(planAudience(draft, org)).toEqual({ teams: ["开发"], label: "bundlePeople", count: 2 });
  expect(planAudience(plan({ team_ids: ["secret"], audience_limited: true }), org)).toEqual({
    teams: [],
    label: "visibleScope",
    count: undefined,
  });
  expect(planAudience(plan({ team_ids: [], participant_count: undefined }), org).label).toBe("everyTeam");
  expect(planAudience(plan({ team_ids: [], user_ids: ["me"] }), org)).toEqual({
    teams: [],
    label: "bundlePeople",
    count: 1,
  });
  expect(all[0]).toBe(closed);
});

/** 十二份方案按五条分页，验证尾页和翻回。团队检索、清空和状态切换后，点击方案只定位选中的单据，授权不足时无发布入口。无网络。 */
it("pages the Chinese list, clears a no-match search and opens one draft", async () => {
  const open = vi.fn();
  const forms = Array.from({ length: 12 }, (_, idx) =>
    plan({ id: "f" + idx, title: "Plan " + idx, status: idx === 11 ? "draft" : "published" }),
  );
  mount(<PlanIndex forms={forms} now={when} org={org} open={open} />, "zh-CN");
  expect(screen.queryByRole("button", { name: "新建方案" })).not.toBeInTheDocument();
  expect(screen.queryByText("Plan 10")).not.toBeInTheDocument();
  expect(screen.getByText("共 12 条 · 第 1 / 3 页")).toBeVisible();
  expect(screen.getAllByRole("listitem")).toHaveLength(5);
  expect(screen.getByRole("button", { name: "上一页" })).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "下一页" }));
  await userEvent.click(screen.getByRole("button", { name: "下一页" }));
  expect(screen.getByRole("button", { name: "下一页" })).toBeDisabled();
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(screen.getByText("Plan 10")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "上一页" }));
  expect(screen.getByText("共 12 条 · 第 2 / 3 页")).toBeVisible();
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "unknown" } });
  expect(screen.queryByText("Plan 11")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "清除筛选" }));
  fireEvent.change(screen.getByRole("combobox", { name: "按状态筛选方案" }), { target: { value: "draft" } });
  await userEvent.click(screen.getByRole("button", { name: /Plan 11/ }));
  expect(open).toHaveBeenCalledWith("f11");
});

/** 同名选项只选最新版。已套用的历史金额保留原稿，缺失和其他类型不当成新选项，不修改底层模板。 */
it("keeps the chosen revision while collapsing duplicate option sets", () => {
  const a: Template = { id: "a", name: "Standard", kind: "plan", version: 1, spec: {} };
  const b = { ...a, id: "b", version: 2 };
  const items = [a, b, { ...a, kind: "flow", id: "c" }];
  expect(draftOptions(items, "")).toEqual([b]);
  expect(draftOptions(items, "a")).toEqual([a, b]);
  expect(draftOptions(items, "gone")).toEqual([b]);
  expect(draftOptions([], "a")).toEqual([]);
});

/** 发放记录按方案同时裁剪员工、回执和审批，单独呈现团队、成员与金额；切换类型不暴露其他表单。挂载后清理。 */
it("pins issuance history and adjustments to one form without changing the shared cache", async () => {
  const full = workspace([row({ state: "applied" }), row({ form: "B", title: "Other plan", state: "applied" })]);
  const data = recordsForPlan(full, "A");
  expect([data.rows, data.tickets, data.history].map((list) => list.map((r) => r.form))).toEqual([["A"], ["A"], ["A"]]);
  expect(recordsForPlan(full)).toBe(full);
  expect(recordsForPlan(full, "unknown").history).toEqual([]);
  mount(
    <IssueLog
      initialForm="A"
      org={org}
      forms={[plan()]}
      data={data}
      accessToken="a"
      send={vi.fn()}
      refresh={vi.fn()}
    />,
  );
  const pick = screen.getByRole("combobox", { name: "Record type" });
  expect(within(pick).getAllByRole("option")).toHaveLength(4);
  expect(screen.getByText("开发")).toBeInTheDocument();
  expect(screen.getByText("User")).toBeInTheDocument();
  expect(screen.getByText(/^\$500(?:\.00)?$/)).toBeInTheDocument();
  expect(screen.queryByRole("combobox", { name: "Form" })).not.toBeInTheDocument();
  await userEvent.selectOptions(pick, "increase");
  await userEvent.selectOptions(pick, "");
  expect(screen.queryByText(/Other plan/)).not.toBeInTheDocument();
  expect(full.history).toHaveLength(2);
});

/** 只有组织级授权才可修改额度选项。使用团队级操作权限模拟直达内部弹窗，拒绝时不查方案或保存。 */
it.each(["options"] as const)("refuses unauthorized %s editing", async (resource) => {
  mount(<PlanResources token="test" org={org} resource={resource} close={vi.fn()} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("You do not have management access here.");
  expect(api.studio).not.toHaveBeenCalled();
});

/** 从组织书签直达已撤权组织时不读默认组织的内容；手动返回后才重新加载方案。空列表不产生任何写请求。 */
it("requires explicit recovery from a revoked organization bookmark", async () => {
  location.search = "organization_id=missing&form_id=unknown";
  window.history.replaceState(null, "", "/ui/quota-plans?" + location.search);
  const update = mount(<PlansPage />);
  expect(await screen.findByText("You do not have management access here.")).toBeVisible();
  expect(api.forms).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "View available organizations" }));
  location.search = window.location.search;
  expect(location.search).toBe("");
  update(<PlansPage />);
  expect(await screen.findByText("No plans available")).toBeVisible();
  expect(api.forms).toHaveBeenCalledWith("session-A", "org", false);
  expect(api.detail).not.toHaveBeenCalled();
});

/** 个人、方案、审批各自只请求自己的业务接口。无权访问的链接不自动打开其他方案，卸载清空组件与查询缓存。 */
it("separates personal and inbox reads without consulting the plan catalogue", async () => {
  location.search = "form_id=unknown";
  api.forms.mockResolvedValue({ forms: [plan(), plan({ id: "unknown", organization_id: "elsewhere" })] });
  const change = mount(<PersonalPage />);
  expect(await screen.findByText("My submissions")).toBeVisible();
  await waitFor(() => expect(api.forms).toHaveBeenCalledWith("session-A", "org", true));
  expect(await screen.findByRole("button", { name: "View my forms" })).toBeVisible();
  expect(api.detail).not.toHaveBeenCalled();
  expect(api.studio).not.toHaveBeenCalled();
  location.search = "";
  change(<RequestsPage />);
  await waitFor(() => expect(api.studio).toHaveBeenCalledWith("session-A", "org"));
  expect(api.forms).toHaveBeenCalledTimes(1);
});

/** 额度池查询不渲染团队目录或其他团队，返回目录才调用原组件。前置可见组织只有研发团队，无写入。 */
it("keeps the team directory unmounted when following pool links", async () => {
  location.search = "organization_id=org&pool=ops";
  const change = mount(<TeamsPage />);
  await waitFor(() => expect(api.studio).toHaveBeenCalledWith("session-A", "org"));
  expect(teams).not.toHaveBeenCalled();
  location.search = "";
  change(<TeamsPage />);
  expect(teams).toHaveBeenCalledTimes(1);
});

/** 当前任务只保留定位已授权资源所需的参数；跨页异步回执不能改写新页面。模拟浏览器历史并在 afterEach 还原。 */
it("keeps a reloadable plan target and ignores completions after navigation", () => {
  window.history.replaceState(null, "", "/ui/quota-plans?obsolete=yes");
  locateQuota("plans", "o+1", "f/2");
  expect(window.location.search).toBe("?organization_id=o%2B1&form_id=f%2F2");
  expect(window.history.state.quotaList).toBe("o+1");
  locateQuota("plans", "o+1", "new");
  expect(window.location.search).toBe("?organization_id=o%2B1&form_id=new");
  locateQuota("plans", "o+1", "");
  expect(window.location.search).toBe("?organization_id=o%2B1");
  window.history.replaceState(null, "", "/ui/monthly-forms");
  locateQuota("plans", "else", "x");
  expect(window.location.pathname).toBe("/ui/monthly-forms");
  expect(window.location.search).toBe("");
  locateQuota("mine", "org", "B");
  expect(window.location.search).toBe("?organization_id=org&form_id=B");
});

/** 在同一个团队并列展示自动、人工确认和问卷，不把已作废方案列为待自动发放。用本地组件验证中英文，卸载时清除 DOM。 */
it.each(["zh-CN", "en"] as const)("labels existing manual plans separately in the %s catalog", async (locale) => {
  const forms = [
    plan({ title: "Alpha" }),
    plan({ id: "b", title: "Beta", automatic: false }),
    plan({ id: "c", title: "Gamma", linked: false, automatic: false }),
    plan({ id: "d", title: "Delta", voided: true }),
  ];
  render(
    <I18nProvider initialLocale={locale}>
      <PlanIndex forms={forms} org={org} now={when} open={vi.fn()} />
    </I18nProvider>,
  );
  const automatic = locale === "en" ? /Automatic issuance/ : /按期自动发放/;
  const legacy = locale === "en" ? /manual confirmation/ : /人工确认发放/;
  expect(screen.getByRole("button", { name: /Alpha/ })).toHaveTextContent(automatic);
  expect(screen.getByRole("button", { name: /Beta/ })).toHaveTextContent(legacy);
  expect(screen.queryByRole("button", { name: /Show past plans|查看历史方案/ })).not.toBeInTheDocument();
  for (const label of [/Gamma/, /Delta/]) {
    expect(screen.getByRole("button", { name: label })).not.toHaveTextContent(automatic);
    expect(screen.getByRole("button", { name: label })).not.toHaveTextContent(legacy);
  }
});

/** 相同发放时刻合并为单个标签，预约与手动方案保留独立时间。只挂载内存列表，由公共清理卸载。 */
it("combines equivalent deadlines only for monthly auto grants", () => {
  const forms = [
    plan({ title: "Same", quota_month: "2027-01", closes_at: "2027-01-01T08:00:01+08:00" }),
    plan({ title: "Next", id: "B", quota_month: "2027-01", closes_at: "2026-12-30T08:00:01+08:00" }),
    plan({ title: "Legacy", id: "C", automatic: false }),
  ];
  mount(<PlanIndex forms={forms} now={when} org={org} open={vi.fn()} />, "zh-CN");
  expect(screen.getByText("截止并发放（北京时间）")).toBeVisible();
  expect(screen.getByRole("button", { name: /Same/ })).toHaveTextContent("到期时间");
  expect(screen.getByRole("button", { name: /Next/ })).toHaveTextContent("按期自动发放");
  expect(screen.getByRole("button", { name: /Legacy/ })).toHaveTextContent("填报截止");
});

/** 同名草稿与已发布方案并列，中文确认框取消不写入，确认只按指定版本移除草稿，保留已发布对象。测试结束清缓存。 */
it("confirms deletion by draft id and keeps the other plan with the same title", async () => {
  api.context.mockResolvedValue({ organizations: [{ ...org, can_manage_roles: true }] });
  const draft = plan({ id: "draft", status: "draft", linked: false });
  api.forms.mockResolvedValueOnce({ forms: [draft, plan()] }).mockResolvedValue({ forms: [plan()] });
  api.deleteDraft.mockResolvedValue({ deleted_id: "draft" });
  mount(<PlansPage />, "zh-CN");
  const trigger = await screen.findByRole("button", { name: "删除草稿「示例 Alpha」" });
  await userEvent.click(trigger);
  await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "取消" }));
  expect(api.deleteDraft).not.toHaveBeenCalled();
  await userEvent.click(trigger);
  await userEvent.click(screen.getByRole("button", { name: "确认删除" }));
  await screen.findByText("草稿已删除。");
  expect(api.deleteDraft).toHaveBeenCalledWith("session-A", "draft", 2);
  expect(screen.getAllByText("示例 Alpha")).toHaveLength(1);
});

/** 英文入口显示原始中文标题，失效版本报错后不能再次确认或静默删除。网络和查询均在测试结束清理。 */
it("keeps a failed deletion visible without changing the confirmed version", async () => {
  api.context.mockResolvedValue({ organizations: [{ ...org, can_manage_roles: true }] });
  api.forms.mockResolvedValue({ forms: [plan({ status: "draft" })] });
  api.deleteDraft.mockRejectedValue(new Error("conflict"));
  mount(<PlansPage />);
  await userEvent.click(await screen.findByRole("button", { name: "Delete draft “示例 Alpha”" }));
  const confirm = screen.getByRole("button", { name: "Confirm deletion" });
  await userEvent.click(confirm);
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(confirm).toBeDisabled();
  expect(api.deleteDraft).toHaveBeenCalledTimes(1);
});

/** 经办人虽能查看草稿，仍不能操作管理员删除入口。只读测试不提交，卸载清理。 */
it("does not offer draft deletion to a delegated operator", async () => {
  api.forms.mockResolvedValue({ forms: [plan({ status: "draft" })] });
  mount(<PlansPage />);
  await screen.findByText("示例 Alpha");
  expect(screen.queryByRole("button", { name: /Delete draft/ })).not.toBeInTheDocument();
});


/** 只用内存中的组织快照验证审批入口识别显式和两种内置权限，空权限及仅申请时不进入待审视图，无需清理。 */
it("recognizes both built-in review actions independently of explicit review roles", () => {
  for (const action of ["quota.review", "quota.change.review", "quota.increase.review"] as const) {
    expect(hasReviewAccess({ ...org, permissions: [action] })).toBe(true);
  }
  expect(hasReviewAccess({ ...org, permissions: [] })).toBe(false);
  expect(hasReviewAccess({ ...org, permissions: ["quota.request", "pool.request"] })).toBe(false);
});

/** 已截止仍可使用的方案应排在历史问卷前。用过期、作废、非本组织与空列表检验边界，只读本地数组。 */
it("keeps active grants above historical results even for a closed filter", () => {
  const ended = plan({ id: "ended", closes_at: "2026-01-01", period_end: "2026-02-01" });
  const active = { ...ended, id: "active", linked: true, opens_at: "2025-10-01", period_end: "2099-01-01" };
  const forms = [
    ended,
    { ...ended, id: "survey", linked: false },
    active,
    { ...active, id: "invalid", voided: true },
    { ...active, id: "foreign", organization_id: "other" },
  ];
  const results = visiblePlans(forms, org, when, { term: "", filter: "closed" });
  expect(results.map((result) => result.id)).toEqual(["active", "ended", "survey"]);
  expect(visiblePlans([], org, when, { term: "", filter: "" })).toEqual([]);
});
