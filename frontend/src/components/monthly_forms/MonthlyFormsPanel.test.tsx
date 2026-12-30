import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "@/i18n";
import { ApiError } from "@/lib/http/client";
import MonthlyRoles from "./MonthlyRoles";
import MonthlyFormsPanel, { employeeTasks } from "./MonthlyFormsPanel";
import { isPastTask } from "./SubmissionTasks";
import { availableScopes, type QuotaArea } from "./quotaAccess";
import { PlanOptions } from "./TeamPlans";
import { monthlyActions, type MonthlyDetail, type MonthlyForm, type MonthlyOrganization } from "./types";

const api = vi.hoisted(() => ({
  studio: vi.fn(),
  context: vi.fn(),
  forms: vi.fn(),
  detail: vi.fn(),
  saveForm: vi.fn(),
  publish: vi.fn(),
  entries: vi.fn(),
  respond: vi.fn(),
  supplement: vi.fn(),
  roles: vi.fn(),
  saveRole: vi.fn(),
  roleMembers: vi.fn(),
  deleteRole: vi.fn(),
}));
const quotaAPI = vi.hoisted(() => ({ context: vi.fn(), list: vi.fn(), detail: vi.fn() }));
vi.mock("@/lib/http/quotaApprovals", () => ({ quotaApprovalAPI: quotaAPI }));
const cycleAPI = vi.hoisted(() => ({ view: vi.fn(), preview: vi.fn() }));
vi.mock("@/lib/http/budgetCycles", () => ({ budgetCycleAPI: cycleAPI }));
const reports = vi.hoisted(() => ({ fetch: vi.fn(), save: vi.fn() }));
vi.mock("@/lib/http/monthlyForms", () => ({ monthlyAPI: api, fetchMonthlyReport: reports.fetch }));
vi.mock("./MonthlyControls", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./MonthlyControls")>()),
  saveMonthlyDownload: reports.save,
}));

/** 创建独立测试表单；参数覆盖少量业务状态，返回每例专属对象，不持久写入。 */
function fixtureForm(patch: Partial<MonthlyForm> = {}): MonthlyForm {
  return {
    id: "form-1",
    organization_id: "org-1",
    title: "自定义 AI benefit",
    description: "原始说明 keep unchanged",
    month: "2099-01",
    timezone: "UTC",
    opens_at: "2020-01-01T00:00:00Z",
    closes_at: "2099-01-01T00:00:00Z",
    period_start: "2099-01-01T00:00:00Z",
    period_end: "2099-02-01T00:00:00Z",
    options: [
      { id: "company", label: "公司 Gateway", amount_usd: 1000 },
      { id: "reimburse", label: "报销 Reimbursement", amount_usd: null },
    ],
    default_option_id: "company",
    team_ids: [],
    status: "published",
    revision: 2,
    ...patch,
  };
}

/** 为本人任务列表和详情提供一致的初始未填答卷。无需参数，每次返回独立对象，不请求接口或写入缓存。 */
function fixtureEntry(): NonNullable<MonthlyDetail["my_entry"]> {
  return {
    form_id: "form-1",
    user_id: "member-1",
    name: "Employee One",
    email: "one@example.com",
    team_id: "team-a",
    team_name: "Research",
    option_id: "",
    effective_option_id: "company",
    source: "unfilled",
    revision: 0,
    updated_at: null,
    can_submit: true,
    can_supplement: false,
  };
}

/** 构造授权上下文；管理员只影响本期动作目录，测试结束统一清理查询缓存。 */
function fixtureOrganization(admin = false): MonthlyOrganization {
  return {
    id: "org-1",
    name: "Example company",
    permissions: admin ? [...monthlyActions] : [],
    grants: admin ? monthlyActions.map((action) => ({ action, team_ids: [] })) : [],
    can_manage_roles: admin,
    teams: [{ id: "team-a", name: "Research" }],
    members: [{ id: "member-1", team_id: "team-a", name: "Employee One", email: "one@example.com" }],
  };
}

/** 提供语言切换测试入口；不修改被测表单输入，只更新真实 i18n 上下文。 */
function LanguageControls() {
  const { setLocale } = useI18n();
  return (
    <>
      <button onClick={() => setLocale("en")}>English</button>
      <button onClick={() => setLocale("zh-CN")}>中文</button>
    </>
  );
}

const clients: QueryClient[] = [];
/** 使用真实 QueryClient 和 i18n 渲染页面；可指定初始语言、角色页账务模式和初始路由，返回 testing-library 句柄，缓存由 afterEach 清理。 */
function show(locale: "en" | "zh-CN" = "zh-CN", roles: boolean | "monthly" = false, area: QuotaArea = "mine", search?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  clients.push(client);
  return render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale={locale}>
        <LanguageControls />
        {roles ? (
          <MonthlyRoles organization={{ ...fixtureOrganization(true), monthly_credits: roles === "monthly" }} accessToken="session" />
        ) : (
          <MonthlyFormsPanel accessToken="session" area={area} initialSearch={search} />
        )}
      </I18nProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  api.studio.mockResolvedValue({ rows: [], pools: [], tickets: [], templates: [], links: [], history: [] });
  window.history.replaceState({}, "", "/monthly-forms");
  quotaAPI.context.mockResolvedValue({
    enabled: false,
    can_configure: false,
    can_delegate: false,
    can_reassign: false,
    can_request: false,
    policy: null,
    permissions: [],
    members: [],
    teams: [],
    periods: [],
  });
  quotaAPI.list.mockResolvedValue({ requests: [], next_cursor: "" });
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
  cycleAPI.view.mockResolvedValue({ policy: null, can_manage: false, periods: [], members: [], warnings: [] });
  api.context.mockResolvedValue({ organizations: [fixtureOrganization()] });
  api.forms.mockResolvedValue({ forms: [fixtureForm()] });
  api.detail.mockResolvedValue({
    form: fixtureForm(),
    my_entry: fixtureEntry(),
    permissions: [],
  } satisfies MonthlyDetail);
  api.respond.mockResolvedValue({ entry: {} });
  api.roles.mockResolvedValue({ roles: [] });
  api.entries.mockResolvedValue({ entries: [] });
});
afterEach(() => {
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
});

/** 验证中英文单一任务直接填报，不重复显示任务导航或下拉框；保留员工原题和说明。模拟员工权限，公共钩子卸载并清除缓存，真实接口由 E2E 覆盖。 */
it.each(["zh-CN", "en"] as const)("submits a real choice without translating custom content in %s", async (locale) => {
  show(locale);
  expect(await screen.findByRole("heading", { name: locale === "en" ? "My submissions" : "我的填报" })).toBeVisible();
  expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
  expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
  await userEvent.click(await screen.findByRole("radio", { name: "报销 Reimbursement", exact: true }));
  expect(
    screen.queryByRole("combobox", { name: locale === "en" ? "Submission task" : "填报任务" }),
  ).not.toBeInTheDocument();
  await userEvent.click(
    screen.getByRole("button", { name: locale === "en" ? "Save choice" : "保存选择", exact: true }),
  );
  await waitFor(() => expect(api.respond).toHaveBeenCalledWith("session", "form-1", "reimburse", 0));
  expect(screen.getByText("原始说明 keep unchanged")).toBeVisible();
  const money = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    currencyDisplay: "narrowSymbol",
    minimumFractionDigits: 0,
    maximumFractionDigits: 4,
  });
  expect(screen.getByText(money.format(1000))).toBeVisible();
  expect(
    screen.queryByRole("tab", { name: locale === "en" ? "Information collection" : "信息收集" }),
  ).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: locale === "en" ? "Create form" : "新建表单" })).not.toBeInTheDocument();
});

/** 按入口校验授权。申请、审批和流程管理不能读取方案，导出和团队授权不串用。仅内存断言，无需清理。 */
it("partitions plan and team access independently", () => {
  const org = fixtureOrganization();
  expect(availableScopes([org], "mine")).toEqual([org]);
  expect(availableScopes([org], "approvals")).toEqual([org]);
  expect(
    availableScopes([{ ...org, permissions: ["quota.request", "quota.review", "workflow.manage"] }], "plans"),
  ).toEqual([]);
  expect(availableScopes([{ ...org, permissions: ["cycle.confirm", "entry.read"] }], "pools")).toEqual([]);
  for (const permissions of [["usage.export"], ["entry.supplement"], ["cycle.confirm"]] as const) {
    expect(availableScopes([{ ...org, permissions: [...permissions] }], "plans")).toHaveLength(1);
  }
});
/** 验证填报时间与可申请周期的边界不混用，仅检查内存中的个人任务集合。 */
it("separates open surveys from current applications at the exact period boundary", () => {
  const open = fixtureForm({ studio: true, linked: true });
  const current = {
    ...open,
    id: "current",
    closes_at: "2025-11-20",
    period_start: "2025-12-01",
    period_end: "2026-01-01",
  };
  const survey = { ...open, id: "survey", linked: false };
  const tasks = employeeTasks(
    [{ ...current, id: "bad", voided: true }, survey, current, open],
    Date.parse("2025-12-01"),
  );
  expect(tasks.open).toEqual([open, survey]);
  expect(tasks.period).toBe(current);
  expect(employeeTasks([current], Date.parse(current.period_end)).period).toBeUndefined();
});
/** 团队方案展示个人额度与团队额外额度，零和未提供金额分开展示，切换语言后保留原始凭证说明。组件由 afterEach 卸载。 */
it("renders the default, receipts and zero separately from a missing value", async () => {
  render(
    <I18nProvider initialLocale="zh-CN">
      <LanguageControls />
      <PlanOptions
        defaultID="free"
        options={[
          { id: "paid", label: "Gateway", amount_usd: 1000, pool_usd: 1500 },
          { id: "free", label: "C only", amount_usd: 0, reimbursement_text: "Receipt 原文" },
          { id: "na", label: "No amount", amount_usd: null },
        ]}
      />
    </I18nProvider>,
  );
  expect(screen.getByText("默认项")).toBeVisible();
  expect(screen.getByText("$0")).toBeVisible();
  expect(screen.getByText("—")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "English" }));
  expect(screen.getByText("Extra team credits")).toBeVisible();
  expect(screen.getByText("$500")).toBeVisible();
  expect(screen.queryByText("$1,500")).not.toBeInTheDocument();
  expect(screen.getByText(/Receipt 原文/)).toBeVisible();
  expect(screen.queryByText("默认项")).not.toBeInTheDocument();
});
/** 员工从未填切到已保存，区分默认值和记录值。模拟真实刷新返回的答卷，中文和英文都要说明影响；测试后销毁缓存。 */
it.each([true, false])("separates saved choices from grants for linked=%s", async (linked) => {
  const f = fixtureForm({ studio: true, linked });
  const empty = {
    form: f,
    permissions: [],
    my_entry: { form_id: f.id, user_id: "worker", option_id: "", can_submit: true, source: "unfilled", revision: 0 },
  };
  api.forms.mockResolvedValue({ forms: [f] });
  api.detail.mockResolvedValueOnce(empty).mockResolvedValue({
    ...empty,
    my_entry: { ...empty.my_entry, source: "self", option_id: "company", revision: 1 },
  });
  show();
  const option = await screen.findByRole("radio", { name: "公司 Gateway" });
  expect(option).not.toBeChecked();
  expect(screen.getByText("暂未提交")).toBeVisible();
  expect(screen.queryByText("按期自动发放")).not.toBeInTheDocument();
  if (linked) expect(screen.getByText("旧方案 · 人工确认发放")).toBeVisible();
  else expect(screen.queryByText(/人工确认发放/)).not.toBeInTheDocument();
  await userEvent.click(option);
  expect(screen.getByText("新选择尚未保存")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "保存选择" }));
  expect(await screen.findByText(linked ? /当前额度未变/ : /这份问卷不影响额度/)).toBeVisible();
  expect(screen.getByRole("button", { name: "保存选择" })).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "English" }));
  if (linked) expect(screen.getByText(/Existing plan · manual confirmation/)).toBeVisible();
  expect(await screen.findByText(linked ? /current limit is unchanged/ : /does not affect your limit/)).toBeVisible();
});

/** 验证切换语言后标签、动态参数和错误即时变化且未保存选择保留；清理组件会取消边界计时器。 */
it("keeps the selected custom option when switching language and translates rejection", async () => {
  api.respond.mockRejectedValue(new ApiError("closed", 409, { error: { code: "monthly_closed", param: "closes_at" } }));
  show();
  await userEvent.click(await screen.findByRole("radio", { name: "报销 Reimbursement", exact: true }));
  await userEvent.click(screen.getByRole("button", { name: "English", exact: true }));
  expect(screen.getByRole("radio", { name: "报销 Reimbursement", exact: true })).toBeChecked();
  await userEvent.click(screen.getByRole("button", { name: "Save choice", exact: true }));
  expect(await screen.findByText("The submission window has closed. Your previous choice was kept.")).toBeVisible();
  expect(screen.getByText("Field: closes_at")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "中文", exact: true }));
  expect(screen.getByText("填写时间已截止，原有选择已保留。")).toBeVisible();
  expect(screen.getByText("字段：closes_at")).toBeVisible();
});

/** 验证截止后即使陈旧能力标记为真也不显示保存按钮；前置为过期表单，无请求和数据副作用。 */
it("locks an expired form instead of trusting a stale submission capability", async () => {
  api.detail.mockImplementation(async () => ({
    form: fixtureForm({ closes_at: "2021-01-01T00:00:00Z" }),
    my_entry: {
      user_id: "member-1",
      effective_option_id: "company",
      source: "unfilled",
      revision: 0,
      can_submit: true,
    },
    permissions: [],
  }));
  show();
  expect(await screen.findByText("填报已截止。如需调整，请联系方案管理员。")).toBeVisible();
  expect(screen.getByRole("radio", { name: "公司 Gateway", exact: true })).toBeDisabled();
  expect(screen.queryByRole("button", { name: "保存选择" })).not.toBeInTheDocument();
  expect(api.respond).not.toHaveBeenCalled();
});

/** 无组织时只展示加入组织的说明。空组织与已进入组织但没有表单是两种不同状态，均不应申请额外权限。
 * 独立模拟上下文，公共钩子卸载界面和缓存，不创建任何组织或员工。 */
it("shows the organization empty state without querying forms or showing creation actions", async () => {
  api.context.mockResolvedValue({ organizations: [] });
  show();
  expect(await screen.findByText("你还没有可用的组织。")).toBeVisible();
  expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "新建表单" })).not.toBeInTheDocument();
  expect(api.forms).not.toHaveBeenCalled();
});

/** 验证管理员草稿保存包含明确 UTC 和修订号，输入校验失败不发送请求；发布由单独确认执行。 */
it("creates a draft and publishes it only after explicit confirmation", async () => {
  const draft = fixtureForm({ status: "draft", revision: 1 });
  api.context.mockResolvedValue({ organizations: [fixtureOrganization(true)] });
  api.forms.mockResolvedValue({ forms: [draft] });
  api.detail.mockResolvedValue({ form: draft, my_entry: null, permissions: monthlyActions });
  api.saveForm.mockResolvedValue({ form: draft });
  api.publish.mockResolvedValue({ form: { ...draft, status: "published" } });
  show("zh-CN", false, "plans");
  await userEvent.click(await screen.findByRole("button", { name: "新建方案", exact: true }));
  const dialog = screen.getByRole("dialog", { name: "新建方案" });
  await userEvent.click(within(dialog).getByRole("radio", { name: "仅收集" }));
  fireEvent.change(within(dialog).getByLabelText("问题标题"), { target: { value: "原文 Custom request" } });
  expect(within(dialog).queryByLabelText("时区", { exact: true })).not.toBeInTheDocument();
  const query = within(dialog).getByRole("searchbox");
  fireEvent.change(query, { target: { value: "NOBODY" } });
  expect(within(dialog).getByText("未找到匹配的成员")).toBeVisible();
  fireEvent.change(query, { target: { value: "ONE@EXAMPLE" } });
  await userEvent.click(within(dialog).getByRole("checkbox", { name: /Employee One/ }));
  await userEvent.click(within(dialog).getByText("指定团队", { exact: true }));
  expect(within(dialog).getByRole("button", { name: "保存草稿" })).toBeDisabled();
  await userEvent.click(within(dialog).getByRole("button", { name: "移除范围外人员" }));
  await userEvent.click(within(dialog).getByRole("radio", { name: "本组织全部团队" }));
  expect(within(dialog).getByRole("button", { name: "保存草稿" })).toBeDisabled();
  await userEvent.click(within(dialog).getByRole("radio", { name: "包含范围内全部成员" }));
  fireEvent.change(within(dialog).getByLabelText("截止时间"), { target: { value: "2000-01-01T00:00" } });
  await userEvent.click(within(dialog).getByRole("button", { name: "保存草稿" }));
  expect(api.saveForm).not.toHaveBeenCalled();
  fireEvent.change(within(dialog).getByLabelText("截止时间"), { target: { value: "2099-01-01T00:00" } });
  await userEvent.click(within(dialog).getByRole("button", { name: "保存草稿" }));
  await waitFor(() =>
    expect(api.saveForm).toHaveBeenCalledWith(
      "session",
      expect.objectContaining({
        organization_id: "org-1",
        title: "原文 Custom request",
        revision: 0,
        opens_at: expect.stringMatching(/Z$/),
      }),
    ),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await userEvent.click(await screen.findByRole("button", { name: "核对并发布", exact: true }));
  expect(api.publish).not.toHaveBeenCalled();
  await userEvent.click(
    within(screen.getByRole("dialog", { name: "核对发布内容" })).getByRole("button", {
      name: "确认发布",
      exact: true,
    }),
  );
  await waitFor(() => expect(api.publish).toHaveBeenCalledWith("session", "form-1", 1));
});

/** 验证授权补录必须有原因且保留目标成员/修订号；失败路径不误提交，成功刷新真实页面状态。 */
it("requires a reason before recording a correction", async () => {
  api.context.mockResolvedValue({ organizations: [fixtureOrganization(true)] });
  api.detail.mockResolvedValue({ form: fixtureForm(), my_entry: null, permissions: monthlyActions });
  api.entries.mockResolvedValue({
    entries: [
      {
        form_id: "form-1",
        user_id: "member-1",
        name: "Employee One",
        email: "one@example.com",
        team_id: "team-a",
        team_name: "Research",
        option_id: "",
        effective_option_id: "company",
        source: "unfilled",
        revision: 0,
        updated_at: null,
        can_supplement: true,
      },
    ],
  });
  api.supplement.mockResolvedValue({ entry: {} });
  show("zh-CN", false, "plans", "form_id=form-1");
  await userEvent.click(await screen.findByRole("button", { name: "代改选项", exact: true }));
  const dialog = screen.getByRole("dialog", { name: "为 Employee One 代改选项" });
  await userEvent.click(within(dialog).getByRole("button", { name: "保存代改" }));
  expect(api.supplement).not.toHaveBeenCalled();
  await userEvent.selectOptions(within(dialog).getByLabelText("最终选择"), "reimburse");
  await userEvent.type(within(dialog).getByLabelText("代改原因"), "HR confirmed / 已确认");
  await userEvent.click(within(dialog).getByRole("button", { name: "保存代改" }));
  await waitFor(() =>
    expect(api.supplement).toHaveBeenCalledWith("session", "form-1", "member-1", {
      option_id: "reimburse",
      revision: 0,
      reason: "HR confirmed / 已确认",
    }),
  );
});

/** 验证月度模式下的角色说明可切换语言，内置动作不能手工分配。使用模拟查询，缓存由 afterEach 清理。 */
it("explains the two built-in team permissions without offering extra role actions", async () => {
  api.roles.mockResolvedValue({ roles: [] });
  show("zh-CN", "monthly");
  expect(await screen.findByText(/团队管理员可直接审批/)).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "English" }));
  expect(await screen.findByText(/Team admins can review personal increases and plan changes/)).toBeVisible();
  expect(screen.queryByText(/团队管理员可直接审批/)).not.toBeInTheDocument();
  expect(monthlyActions).not.toContain("quota.change.review");
  expect(monthlyActions).not.toContain("quota.increase.review");
});

/** 验证多动作角色的范围分别绑定，未选团队时禁止保存，复制/编辑不授予平台权限；无真实权限修改。 */
it("keeps each custom role action bound to its own team scope", async () => {
  api.context.mockResolvedValue({ organizations: [fixtureOrganization(true)] });
  api.saveRole.mockResolvedValue({ role: { id: "role-1" } });
  show("zh-CN", true);
  await screen.findByRole("button", { name: "创建角色" });
  await userEvent.click(screen.getByRole("button", { name: "创建角色" }));
  const dialog = screen.getByRole("dialog", { name: "创建角色" });
  await userEvent.type(within(dialog).getByLabelText("角色名称"), "Finance 自定义");
  await userEvent.click(within(dialog).getByRole("checkbox", { name: "查看他人填报", exact: true }));
  const scope = within(dialog).getByRole("group", { name: "查看他人填报的适用范围" });
  await userEvent.click(within(scope).getByRole("radio", { name: "指定团队" }));
  await userEvent.click(within(dialog).getByRole("button", { name: "保存角色" }));
  expect(api.saveRole).not.toHaveBeenCalled();
  await userEvent.click(within(scope).getByRole("checkbox", { name: "Research" }));
  await userEvent.click(within(dialog).getByRole("checkbox", { name: "导出选择表", exact: true }));
  const exporting = within(dialog).getByRole("group", { name: "导出选择表的适用范围" });
  expect(within(exporting).getByRole("radio", { name: "指定团队" })).toBeChecked();
  await userEvent.click(within(exporting).getByRole("radio", { name: "本组织全部团队" }));
  await userEvent.click(within(dialog).getByRole("button", { name: "保存角色" }));
  await waitFor(() =>
    expect(api.saveRole).toHaveBeenCalledWith(
      "session",
      expect.objectContaining({
        name: "Finance 自定义",
        revision: 0,
        grants: [
          { action: "entry.read", team_ids: ["team-a"] },
          { action: "entry.export", team_ids: [] },
        ],
      }),
    ),
  );
});

/** 验证角色复制不带成员，成员授权与删除分别携带组织和修订号，删除必须确认；仅模拟业务接口，无真实授权副作用。 */
it("copies roles without members and separately assigns and deletes with revisions", async () => {
  api.context.mockResolvedValue({ organizations: [fixtureOrganization(true)] });
  api.roles.mockResolvedValue({
    roles: [
      {
        id: "role-1",
        organization_id: "org-1",
        name: "Finance 财务",
        grants: [{ action: "entry.read", team_ids: [] }],
        user_ids: [],
        revision: 4,
      },
    ],
  });
  api.saveRole.mockResolvedValue({ role: {} });
  api.roleMembers.mockResolvedValue({ role: {} });
  api.deleteRole.mockResolvedValue({ status: "success" });
  show("en", true);
  expect(screen.queryByText(/Team admins can review/)).not.toBeInTheDocument();
  await userEvent.click(await screen.findByRole("button", { name: "Copy role", exact: true }));
  let dialog = screen.getByRole("dialog", { name: "Create role", exact: true });
  await userEvent.click(within(dialog).getByRole("button", { name: "Save role" }));
  await waitFor(() =>
    expect(api.saveRole).toHaveBeenCalledWith(
      "session",
      expect.objectContaining({
        id: undefined,
        user_ids: [],
        revision: 0,
        grants: [{ action: "entry.read", team_ids: [] }],
      }),
    ),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await userEvent.click(screen.getByRole("button", { name: "Assign members", exact: true }));
  dialog = screen.getByRole("dialog", { name: "Assign members", exact: true });
  await userEvent.click(within(dialog).getByRole("checkbox", { name: /Employee One/ }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Save assignments" }));
  await waitFor(() =>
    expect(api.roleMembers).toHaveBeenCalledWith("session", "role-1", {
      user_ids: ["member-1"],
      revision: 4,
      organization_id: "org-1",
    }),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await userEvent.click(screen.getByRole("button", { name: "Delete role", exact: true }));
  expect(api.deleteRole).not.toHaveBeenCalled();
  await userEvent.click(
    within(screen.getByRole("dialog", { name: "Delete role" })).getByRole("button", { name: "Delete role" }),
  );
  await waitFor(() => expect(api.deleteRole).toHaveBeenCalledWith("session", "role-1", "org-1", 4));
});

/** 验证仅有选择表导出权限时不请求员工名册、不展示用量导出，成功才下载；第二次失败展示当前语言且不生成空文件。 */
it("gates each export separately and never downloads a failed report", async () => {
  api.context.mockResolvedValue({ organizations: [{ ...fixtureOrganization(), permissions: ["entry.export"] }] });
  api.detail.mockResolvedValue({ form: fixtureForm(), my_entry: null, permissions: ["entry.export"] });
  const file = { blob: new Blob(["report"]), filename: "monthly.xlsx" };
  reports.fetch
    .mockResolvedValueOnce(file)
    .mockRejectedValueOnce(
      new ApiError("denied", 403, { error: { code: "monthly_forbidden", param: "entry.export" } }),
    );
  show("en", false, "plans", "form_id=form-1");
  const exportButton = await screen.findByRole("button", { name: "Export employee selections (.xlsx)" });
  expect(screen.queryByRole("button", { name: "Export credit usage (.xlsx)" })).not.toBeInTheDocument();
  expect(api.entries).not.toHaveBeenCalled();
  await userEvent.click(exportButton);
  await waitFor(() => expect(reports.save).toHaveBeenCalledExactlyOnceWith(file));
  expect(reports.fetch).toHaveBeenCalledWith("session", "form-1", "choices", "en");
  await userEvent.click(exportButton);
  expect(await screen.findByText("You do not have permission for this action or data scope.")).toBeVisible();
  expect(reports.save).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Field: entry.export")).toBeVisible();
});

/** 验证组织上下文失败可重试且错误不会伪装空名册；重试成功后恢复普通员工填报入口，查询缓存统一清理。 */
it("recovers a failed context request through the retry control", async () => {
  api.context.mockRejectedValueOnce(new ApiError("failed", 500, { error: { code: "monthly_internal" } }));
  show("en");
  expect(await screen.findByText("The request failed. Please retry or contact your administrator.")).toBeVisible();
  expect(screen.queryByText("No organizations available.")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("radio", { name: "公司 Gateway", exact: true })).toBeVisible();
  expect(api.context).toHaveBeenCalledTimes(2);
});

/** 验证编辑草稿保留成员范围与修订，选项增删/默认及金额变更正确提交；失败保留全部输入，取消不误保存，无真实写库。 */
it("edits all draft fields and keeps the draft intact after a rejected save", async () => {
  const draft = fixtureForm({ status: "draft", revision: 5, user_ids: ["member-1"] });
  api.context.mockResolvedValue({ organizations: [fixtureOrganization(true)] });
  api.forms.mockResolvedValue({ forms: [draft] });
  api.detail.mockResolvedValue({ form: draft, my_entry: null, permissions: monthlyActions });
  api.saveForm.mockRejectedValue(new ApiError("conflict", 409, { error: { code: "monthly_conflict" } }));
  show("en", false, "plans", "form_id=form-1");
  await userEvent.click(await screen.findByRole("button", { name: "Edit draft" }));
  const dialog = screen.getByRole("dialog", { name: "Edit draft" });
  fireEvent.change(within(dialog).getByLabelText("Question title"), { target: { value: "Revised 自定义" } });
  fireEvent.change(within(dialog).getByLabelText("Description"), { target: { value: "Keep 原文" } });
  fireEvent.change(within(dialog).getByLabelText("Month label"), { target: { value: "2099-02" } });
  for (const [label, value] of [
    ["Opens at", "2099-01-26T00:00:00"],
    ["Deadline", "2099-02-01T00:00:00"],
    ["Period starts", "2099-02-01T00:00:00"],
    ["Period ends", "2099-03-01T00:00:00"],
  ]) {
    fireEvent.change(within(dialog).getByLabelText(label), { target: { value } });
  }
  await userEvent.click(within(dialog).getByRole("button", { name: "Add option" }));
  fireEvent.change(within(dialog).getByLabelText("Option 3", { exact: true }), { target: { value: "Custom 自定义" } });
  fireEvent.change(within(dialog).getByLabelText("Gateway 3 (USD)"), { target: { value: "750" } });
  await userEvent.click(within(dialog).getByRole("radio", { name: "Use option 3 as default" }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Remove option 1" }));
  await userEvent.click(within(dialog).getByRole("radio", { name: "Selected teams" }));
  await userEvent.click(within(dialog).getByRole("checkbox", { name: "Research" }));
  await userEvent.click(within(dialog).getByRole("button", { name: "Save draft" }));
  await waitFor(() =>
    expect(api.saveForm).toHaveBeenCalledWith(
      "session",
      expect.objectContaining({
        id: "form-1",
        revision: 5,
        user_ids: ["member-1"],
        team_ids: ["team-a"],
        title: "Revised 自定义",
        description: "Keep 原文",
        month: "2099-02",
        default_option_id: "option-1",
        options: [
          { id: "reimburse", label: "报销 Reimbursement", amount_usd: null },
          { id: "option-1", label: "Custom 自定义", amount_usd: 750 },
        ],
      }),
    ),
  );
  expect(
    await within(dialog).findByText("This record changed after you opened it. Refresh before saving again."),
  ).toBeVisible();
  expect(within(dialog).getByLabelText("Question title")).toHaveValue("Revised 自定义");
  await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(api.saveForm).toHaveBeenCalledTimes(1);
});

/** 验证只有局部写入授权时不允许选择全组织，默认选中可写团队而不借用导出范围；创建请求始终限制在授权团队。 */
it("starts a delegated writer inside the allowed team scope", async () => {
  const organization: MonthlyOrganization = {
    ...fixtureOrganization(),
    permissions: ["form.write", "usage.export"],
    grants: [
      { action: "form.write", team_ids: ["team-a"] },
      { action: "usage.export", team_ids: [] },
    ],
    teams: [
      { id: "team-a", name: "Research" },
      { id: "team-b", name: "Sales" },
    ],
  };
  api.context.mockResolvedValue({ organizations: [organization] });
  api.saveForm.mockResolvedValue({ form: fixtureForm({ status: "draft" }) });
  show("en", false, "plans");
  await userEvent.click(await screen.findByRole("button", { name: "New plan" }));
  const dialog = screen.getByRole("dialog", { name: "New plan" });
  expect(within(dialog).getByRole("radio", { name: "All teams in this organization" })).toBeDisabled();
  expect(within(dialog).getByRole("checkbox", { name: "Research" })).toBeChecked();
  expect(within(dialog).queryByRole("checkbox", { name: "Sales" })).not.toBeInTheDocument();
  await userEvent.click(within(dialog).getByRole("button", { name: "Save draft" }));
  await waitFor(() =>
    expect(api.saveForm).toHaveBeenCalledWith("session", expect.objectContaining({ team_ids: ["team-a"] })),
  );
});

/** 空分配时用户页面不再显示孤立账本入口或设置，切换语言亦不发起多余请求。测试使用独立缓存，结束后自动卸载。 */
it("omits the ledger on an empty personal list", async () => {
  api.forms.mockResolvedValue({ forms: [] });
  show("en");
  await screen.findByRole("heading", { name: "My submissions" });
  await waitFor(() => expect(api.forms).toHaveBeenCalled());
  expect(screen.queryByRole("button", { name: "Allowance ledger" })).not.toBeInTheDocument();
  expect(cycleAPI.view).not.toHaveBeenCalled();
  expect(api.forms.mock.calls.every((call) => call[2] === true)).toBe(true);
  expect(api.detail).not.toHaveBeenCalled();
  expect(screen.queryByRole("tab", { name: "Cycle settings" })).not.toBeInTheDocument();
});
/** 验证历史草稿编辑通过显式点击复用后台下一周期，而不是按浏览器时间重算；只保存表单，题目、名单保留原样。 */
it("reuses the saved organization period inside the form editor", async () => {
  api.context.mockResolvedValue({ organizations: [fixtureOrganization(true)] });
  const draft = fixtureForm({
    status: "draft",
    linked: true,
    options: [{ id: "company", label: "Original", amount_usd: 10 }],
  });
  api.forms.mockResolvedValue({ forms: [draft] });
  api.detail.mockResolvedValue({ form: draft, my_entry: null, permissions: monthlyActions });
  cycleAPI.view.mockResolvedValue({
    can_manage: true,
    policy: { enabled: true, schedule: { timezone: "Asia/Shanghai" } },
  });
  cycleAPI.preview.mockResolvedValue({ effective_at: "2099-03-14T16:00:00Z", next_end: "2099-04-14T16:00:00Z" });
  show("en", false, "plans", "form_id=form-1");
  await userEvent.click(await screen.findByRole("button", { name: "Edit draft" }));
  const dialog = screen.getByRole("dialog", { name: "Edit draft" });
  fireEvent.change(within(dialog).getByLabelText("Question title"), { target: { value: "Original 原文" } });
  expect(cycleAPI.view).not.toHaveBeenCalled();
  await userEvent.click(within(dialog).getByRole("button", { name: "Use next organization period" }));
  expect(await within(dialog).findByText(/Next period dates applied/)).toBeInTheDocument();
  expect(within(dialog).getByLabelText("Question title")).toHaveValue("Original 原文");
  await userEvent.click(within(dialog).getByRole("button", { name: "Save draft" }));
  await waitFor(() =>
    expect(api.saveForm).toHaveBeenCalledWith(
      "session",
      expect.objectContaining({
        title: "Original 原文",
        month: "2099-03",
        timezone: "Asia/Shanghai",
        period_start: "2099-03-14T16:00:00.000Z",
        period_end: "2099-04-14T16:00:00.000Z",
      }),
    ),
  );
});

/** 历史草稿复用日期的异步预览期间锁住父表单与保存，防止旧日期先被提交；完成后恢复编辑并保留原始题目。 */
it("locks form writes while organization dates are being reused", async () => {
  api.context.mockResolvedValue({ organizations: [fixtureOrganization(true)] });
  const draft = fixtureForm({
    status: "draft",
    linked: true,
    options: [{ id: "company", label: "Original", amount_usd: 10 }],
  });
  api.forms.mockResolvedValue({ forms: [draft] });
  api.detail.mockResolvedValue({ form: draft, my_entry: null, permissions: monthlyActions });
  cycleAPI.view.mockResolvedValue({ can_manage: true, policy: { enabled: true, schedule: { timezone: "UTC" } } });
  let finish!: (result: { effective_at: string; next_end: string }) => void;
  cycleAPI.preview.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  show("en", false, "plans", "form_id=form-1");
  await userEvent.click(await screen.findByRole("button", { name: "Edit draft" }));
  const dialog = screen.getByRole("dialog", { name: "Edit draft" });
  await userEvent.click(within(dialog).getByRole("button", { name: "Use next organization period" }));
  expect(within(dialog).getByLabelText("Question title")).toBeDisabled();
  expect(within(dialog).getByRole("button", { name: "Saving…" })).toBeDisabled();
  expect(api.saveForm).not.toHaveBeenCalled();
  finish({ effective_at: "2099-03-15T00:00:00Z", next_end: "2099-04-15T00:00:00Z" });
  await waitFor(() => expect(within(dialog).getByRole("button", { name: "Save draft" })).toBeEnabled());
});

/** 只获审批动作的成员不显示收表管理；入口独立请求审批范围，中文英文同步，测试清理QueryClient。 */
it("exposes approvals without granting collection management", async () => {
  api.context.mockResolvedValue({ organizations: [{ ...fixtureOrganization(), permissions: ["quota.request"] }] });
  show("en", false, "approvals");
  expect(await screen.findByRole("heading", { name: "Requests & approvals" })).toBeVisible();
  expect(api.forms).not.toHaveBeenCalled();
  expect(screen.queryByRole("tab", { name: "Information collection" })).not.toBeInTheDocument();
  expect(screen.queryByText(/The legacy workflow is off/)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Previous quota requests/ })).not.toBeInTheDocument();
  expect(quotaAPI.context).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "中文" }));
  expect(screen.getByRole("heading", { name: "申请与审批" })).toBeVisible();
});

/** 通知深链只能选择已授权组织，详情请求须重新验权；非法资源显示错误而不加载其他申请内容。 */
it("opens only the linked authorized approval resource", async () => {
  window.history.replaceState({}, "", "/monthly-forms?view=approvals&organization_id=org-1&request_id=request1");
  quotaAPI.detail.mockRejectedValue(new ApiError("denied", 403, { error: { code: "monthly_forbidden" } }));
  show("en");
  expect(await screen.findByRole("dialog", { name: "Request details" })).toBeVisible();
  expect(quotaAPI.detail).toHaveBeenCalledWith("session", "org-1", "request1");
  expect(await screen.findByRole("alert")).toHaveTextContent("Your account cannot perform this action");
});

/** 反复从列表进入同一方案，检查授权列表与选定方案不混合展示，保留已有筛选。缓存按例清理。 */
it("returns to the same filtered list after repeated plan visits", async () => {
  api.context.mockResolvedValue({ organizations: [fixtureOrganization(true)] });
  api.detail.mockResolvedValue({ form: fixtureForm(), permissions: monthlyActions, my_entry: null });
  show("zh-CN", false, "plans");
  const search = await screen.findByRole("searchbox", { name: /搜索方案/ });
  fireEvent.change(search, { target: { value: "自定义" } });
  for (let i = 0; i < 3; i++) {
    fireEvent.click(screen.getByRole("button", { name: /自定义 AI benefit/ }));
    expect(await screen.findByRole("heading", { name: "自定义 AI benefit" })).toBeVisible();
    expect(screen.queryByRole("searchbox", { name: /搜索方案/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "返回方案列表" }));
    expect(search).toBeVisible();
    expect(search).toHaveValue("自定义");
  }
  expect(api.forms.mock.calls.every((r) => r[2] === false)).toBe(true);
});

/** 发布遇到修订冲突时关闭旧的确认并重新读取名单，用户再次核对后才能按新修订发布。隔离模拟读写，公共清理移除缓存。 */
it("requires a fresh audience review after the draft revision has changed", async () => {
  const draft = fixtureForm({ status: "draft", team_ids: ["team-a"], revision: 4 });
  const newer = { ...draft, revision: 5, title: "方案修订后" };
  const published = { ...newer, status: "published" as const };
  api.context.mockResolvedValue({ organizations: [fixtureOrganization(true)] });
  let live = draft;
  api.forms.mockImplementation(async () => ({ forms: [live] }));
  api.detail.mockImplementation(async () => ({ form: live, permissions: monthlyActions, my_entry: null }));
  api.publish
    .mockImplementationOnce(async () => {
      live = newer;
      throw new ApiError("conflict", 409, {});
    })
    .mockImplementationOnce(async () => {
      live = published;
      return { form: published };
    });
  show("zh-CN", false, "plans", "form_id=form-1");
  await userEvent.click(await screen.findByRole("button", { name: "核对并发布" }));
  await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "确认发布" }));
  expect(api.publish).toHaveBeenCalledWith("session", "form-1", 4);
  expect(await screen.findByRole("heading", { name: "方案修订后" })).toBeVisible();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(await screen.findByRole("alert")).toHaveTextContent("数据已被其他操作更新");
  expect(api.publish).toHaveBeenCalledTimes(1);
  await userEvent.click(screen.getByRole("button", { name: "核对并发布" }));
  const fresh = screen.getByRole("dialog");
  expect(within(fresh).getByRole("heading", { name: "方案修订后" })).toBeVisible();
  await userEvent.click(within(fresh).getByRole("button", { name: "确认发布" }));
  await waitFor(() => expect(api.publish).toHaveBeenLastCalledWith("session", "form-1", 5));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

/** 预览无成员的自动方案必须明确拒绝发布；已废弃的人工确认说法不能混入自动发放。仅模拟读取，无后台写入。 */
it("blocks an empty audience and keeps automatic issue separate from approval", async () => {
  const f = fixtureForm({
    status: "draft",
    studio: true,
    linked: true,
    automatic: true,
    preview: [],
    template_id: "T",
  });
  api.context.mockResolvedValue({ organizations: [fixtureOrganization(true)] });
  api.forms.mockResolvedValue({ forms: [f] });
  api.detail.mockResolvedValue({ form: f, permissions: monthlyActions, my_entry: null });
  show("zh-CN", false, "plans", "form_id=form-1");
  await userEvent.click(await screen.findByRole("button", { name: "核对并发布" }));
  const review = screen.getByRole("dialog");
  expect(within(review).getByText(/周期开始时自动发放/)).toBeVisible();
  expect(within(review).getByText("填报窗口（北京时间）")).toBeVisible();
  expect(within(review).getByText("额度生效周期（北京时间）")).toBeVisible();
  expect(within(review).getByText(/2020年1月1日 08:00 — 2099年1月1日 08:00/)).toBeVisible();
  expect(within(review).queryByText(/确认后生效/)).not.toBeInTheDocument();
  expect(within(review).getByRole("alert")).toHaveTextContent("名单中没有可参与的成员");
  expect(within(review).getByRole("button", { name: "确认发布" })).toBeDisabled();
  expect(api.publish).not.toHaveBeenCalled();
});

/** 发布服务暂不可用时原始错误与名单保留在同一弹窗，需显式重试才再发一次。使用本地替身，公共清理撤销模拟。 */
it("retains the preview across transient publication failures", async () => {
  const form = fixtureForm({ status: "draft" });
  api.context.mockResolvedValue({ organizations: [fixtureOrganization(true)] });
  api.forms.mockResolvedValue({ forms: [form] });
  api.detail.mockResolvedValue({ form, permissions: monthlyActions, my_entry: null });
  api.publish
    .mockRejectedValueOnce(new ApiError("offline", 503, {}))
    .mockResolvedValueOnce({ form: { ...form, status: "published" } });
  show("zh-CN", false, "plans", "form_id=form-1");
  await userEvent.click(await screen.findByRole("button", { name: "核对并发布" }));
  const dialog = screen.getByRole("dialog");
  await userEvent.click(within(dialog).getByRole("button", { name: "确认发布" }));
  expect(await within(dialog).findByRole("alert")).toBeVisible();
  expect(api.publish).toHaveBeenCalledTimes(1);
  await userEvent.click(within(dialog).getByRole("button", { name: "确认发布" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(api.publish).toHaveBeenCalledTimes(2);
});

/** 模拟失效书签下只剩一份有权任务，禁止自动替换或请求越权详情；员工主动切换后才读取。缓存由公共钩子清理。 */
it("requires an explicit choice when a single available plan does not match the bookmark", async () => {
  show("zh-CN", false, "mine", "form_id=absent");
  const selector = await screen.findByRole("navigation", { name: "填报任务" });
  const available = within(selector).getByRole("button", { name: /AI benefit/ });
  expect(available).not.toHaveAttribute("aria-current");
  expect(api.detail).not.toHaveBeenCalled();
  await userEvent.click(available);
  expect(await screen.findByRole("radio", { name: "报销 Reimbursement" })).toBeVisible();
  expect(screen.queryByRole("navigation", { name: "填报任务" })).not.toBeInTheDocument();
  expect(api.detail).toHaveBeenCalledWith("session", "form-1");
});

/** 边界时刻应区分已截止问卷、仍有效的方案和作废表单。用纯内存表单检查，不创建服务器数据。 */
it("groups tasks by actual expiry rather than the collection deadline", () => {
  const now = Date.parse("2026-12-20");
  const current = fixtureForm({ linked: true, closes_at: "2026-12-15T00:00:00Z", period_end: "2027-01-01T00:00:00Z" });
  expect(isPastTask(current, now)).toBe(false);
  expect(isPastTask({ ...current, linked: false }, now)).toBe(true);
  expect(isPastTask(current, Date.parse(current.period_end))).toBe(true);
  expect(isPastTask({ ...current, voided: true }, now)).toBe(true);
});

/** 同一人有两份任务。校验键盘可在任务间切换、抹去重复用途标签、未提交不触发写入，详情覆盖滞后的列表进度。公共钩子销毁缓存。 */
it("switches the two tasks with the keyboard and uses fresh detail progress without posting a choice", async () => {
  const open = fixtureForm({ studio: true, linked: true });
  const survey = fixtureForm({ studio: true, id: "survey", title: "AI 工具意向 · 仅收集" });
  const user = userEvent.setup();
  const entry = fixtureEntry();
  api.forms.mockResolvedValue({
    forms: [
      { ...open, my_entry: entry },
      { ...survey, my_entry: { ...entry, form_id: "survey" } },
    ],
  });
  api.detail.mockImplementation(async (_, id) => ({
    form: id === open.id ? open : survey,
    permissions: [],
    my_entry: {
      ...entry,
      form_id: id,
      source: id === open.id ? "self" : "unfilled",
      option_id: id === open.id ? "company" : "",
    },
  }));
  show();
  const region = within(await screen.findByRole("navigation", { name: "填报任务" }));
  expect(region.queryByRole("combobox")).not.toBeInTheDocument();
  expect(await region.findByRole("button", { name: /AI benefit.*已填写/ })).toHaveAttribute("aria-current", "page");
  const task = region.getByRole("button", { name: /AI 工具意向.*待我填写/ });
  expect(task).not.toHaveTextContent("· 仅收集");
  task.focus();
  await user.keyboard("{Enter}");
  expect(await screen.findByRole("heading", { name: survey.title })).toBeVisible();
  expect(task).toHaveAttribute("aria-current", "page");
  expect(api.respond).not.toHaveBeenCalled();
});

/** 超过三份任务时保留全部列表。检查秒级截止、可见待办和中英文进度，未填默认不计作已交，公共钩子清理查询缓存。 */
it("keeps all tasks accessible beyond three and localizes the status without changing titles", async () => {
  const entry: NonNullable<MonthlyDetail["my_entry"]> = {
    form_id: "form-1",
    user_id: "u",
    name: "u",
    email: "u@example.invalid",
    team_id: "a",
    team_name: "A",
    option_id: "company",
    effective_option_id: "company",
    source: "self",
    revision: 1,
    updated_at: null,
    can_submit: true,
  };
  const form = fixtureForm({ studio: true, my_entry: entry, closes_at: "2098-12-31T15:58:37Z" });
  const list = [
    form,
    ...(["unfilled", "unfilled", "supplement"] as const).map((source, index) => ({
      ...form,
      id: String(index),
      title: index === 2 ? "Task 2 · 仅收集" : "Task " + index,
      my_entry: { ...entry, form_id: String(index), source },
    })),
  ];
  api.forms.mockResolvedValue({ forms: list });
  api.detail.mockImplementation(async (_, id) => {
    const selected = list.find((f) => f.id === id)!;
    return { form: selected, my_entry: selected.my_entry, permissions: [] };
  });
  show();
  expect(await screen.findByRole("option", { name: /AI benefit.*已填写/ })).toBeInTheDocument();
  expect(screen.getAllByRole("option", { name: /待我填写/ })).toHaveLength(2);
  expect(screen.getByRole("option", { name: "Task 2（2099-01，已代改）" })).toBeInTheDocument();
  expect(await screen.findByText(/23:58:37/)).toBeVisible();
  const tasks = within(screen.getByRole("navigation", { name: "填报任务" }));
  expect(tasks.queryByRole("button")).not.toBeInTheDocument();
  const selector = tasks.getByRole("combobox", { name: "填报任务" });
  expect(tasks.getAllByRole("option")).toHaveLength(4);
  expect(tasks.getByRole("group", { name: "当前任务（4）" })).toBeVisible();
  await userEvent.selectOptions(selector, "0");
  expect(selector).toHaveValue("0");
  await userEvent.selectOptions(selector, "2");
  expect(selector).toHaveValue("2");
  expect(api.respond).not.toHaveBeenCalled();
  await userEvent.click(screen.getByText("English"));
  expect(tasks.getByRole("combobox", { name: "Submission task" })).toHaveValue("2");
  expect(screen.getByRole("option", { name: /Task 0.*To do/ })).toBeInTheDocument();
  expect(screen.getByRole("option", { name: /Task 2 · 仅收集/ })).toBeInTheDocument();
  expect(screen.getByRole("option", { name: /AI benefit.*Submitted/ })).toBeInTheDocument();
});

/** 浏览器后退必须丢弃发布确认，前进不能带回上一份名单。模拟历史事件，未向服务器发出发布请求，监听器由卸载清理。 */
it("drops open publish confirmations when using browser history", async () => {
  const draft = fixtureForm({ status: "draft", revision: 2 });
  api.context.mockResolvedValue({ organizations: [fixtureOrganization(true)] });
  api.forms.mockResolvedValue({ forms: [draft] });
  api.detail.mockResolvedValue({ form: draft, permissions: monthlyActions, my_entry: null });
  show("zh-CN", false, "plans", "form_id=form-1");
  await userEvent.click(await screen.findByRole("button", { name: "核对并发布" }));
  expect(screen.getByRole("dialog")).toBeVisible();
  fireEvent(window, new PopStateEvent("popstate"));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(api.publish).not.toHaveBeenCalled();
});

/** 验证仅收集草稿的默认项不能清空，删除后至少保留一个可用选项。通过编辑弹窗操作，取消时不写库，测试缓存自行清理。 */
it("keeps the last survey choice as the required default", async () => {
  const draft = fixtureForm({ status: "draft", studio: true, linked: false, default_option_id: "company" });
  api.context.mockResolvedValue({ organizations: [fixtureOrganization(true)] });
  api.forms.mockResolvedValue({ forms: [draft] });
  api.detail.mockResolvedValue({ form: draft, my_entry: null, permissions: monthlyActions });
  show("en", false, "plans", "form_id=form-1");
  await userEvent.click(await screen.findByRole("button", { name: "Edit draft" }));
  const dialog = within(screen.getByRole("dialog", { name: "Edit draft" }));
  const remove = dialog.getByRole("button", { name: "Remove option 1" });
  await userEvent.click(remove);
  expect(dialog.getByRole("button", { name: "Remove option 1" })).toBeDisabled();
  expect(dialog.getByRole("radio", { name: "Use option 1 as default" })).toBeChecked();
  expect(dialog.queryByRole("radio", { name: /no default/i })).not.toBeInTheDocument();
  await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
  expect(api.saveForm).not.toHaveBeenCalled();
});

/** 月度组织有两份按团队单独授权的审批角色时默认折叠。展开、搜索与切换语言不能修改授权，
 * 混合权限和全组织角色继续直接显示，测试结束清理模拟查询与页面。 */
it("groups only single-team review grants and searches inside the closed group", async () => {
  const review = { action: "quota.review", team_ids: ["team-a"] };
  const basic = { id: "a", name: "Review Alpha", user_ids: ["member-1"], grants: [review] };
  api.roles.mockResolvedValue({
    roles: [
      basic,
      { ...basic, id: "b", name: "Review Beta", user_ids: [] },
      { ...basic, id: "c", name: "Org", grants: [{ ...review, team_ids: [] }] },
      { ...basic, id: "d", name: "Mixed", grants: [review, { ...review, action: "pool.read" }] },
      { ...basic, id: "e", name: "Across", grants: [{ ...review, team_ids: ["team-a", "team-b"] }] },
    ],
  });
  show("zh-CN", "monthly");
  const toggle = await screen.findByRole("button", { name: "单团队审批角色（2）" });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  for (const name of ["Org", "Mixed", "Across"]) expect(screen.getByRole("region", { name })).toBeVisible();
  expect(screen.queryByText("Review Alpha")).not.toBeInTheDocument();
  await userEvent.click(toggle);
  expect(screen.getByText("Review Beta")).toBeVisible();
  await userEvent.click(toggle);
  const search = screen.getByRole("searchbox");
  await userEvent.type(search, "Employee One");
  expect(screen.getByText("Review Alpha")).toBeVisible();
  expect(screen.queryByText("Review Beta")).not.toBeInTheDocument();
  await userEvent.clear(search);
  await userEvent.click(screen.getByRole("button", { name: "English" }));
  expect(screen.getByRole("button", { name: "Single-team approval roles (2)" })).toBeVisible();
  expect(api.saveRole).not.toHaveBeenCalled();
  expect(api.deleteRole).not.toHaveBeenCalled();
});

/** 单一角色或旧版组织不需要额外的折叠操作，检查角色可以直接进入编辑，模拟数据由公共钩子清理。 */
it.each([true, false])("leaves standalone or legacy roles accessible with monthly=%s", async (monthly) => {
  const base = {
    id: "one",
    name: "Team reviewer",
    grants: [{ action: "quota.review", team_ids: ["team-a"] }],
    user_ids: [],
  };
  api.roles.mockResolvedValue({ roles: monthly ? [base] : [base, { ...base, id: "two", name: "Second" }] });
  show("zh-CN", monthly ? "monthly" : true);
  const card = await screen.findByRole("region", { name: base.name });
  expect(within(card).getByRole("button", { name: "编辑角色" })).toBeVisible();
  expect(screen.queryByRole("button", { name: /单团队审批角色/ })).not.toBeInTheDocument();
});

/** 模拟二十四个部门独立授权，展开时只显示六张卡片。跨页搜索可找回末页，
 * 清空或折叠恢复首页，普通角色不参与分页，测试结束清理缓存、弹窗与视图。 */
it("paginates the expanded reviewer group independently of other roles", async () => {
  const reviewers = Array.from({ length: 24 }, (_, index) => ({
    id: "r" + index,
    name: "Reviewer " + (index + 1),
    user_ids: [],
    grants: [{ action: "quota.review", team_ids: ["team-" + index] }],
  }));
  api.roles.mockResolvedValue({
    roles: [...reviewers, { id: "hr", name: "HR", user_ids: [], grants: [{ action: "form.read", team_ids: [] }] }],
  });
  show("zh-CN", "monthly");
  const toggle = await screen.findByRole("button", { name: "单团队审批角色（24）" });
  await userEvent.click(toggle);
  expect(screen.getByText("共 24 条 · 第 1 / 4 页")).toBeVisible();
  expect(screen.getAllByRole("region", { name: /Reviewer/ })).toHaveLength(6);
  await userEvent.click(screen.getByRole("button", { name: "下一页" }));
  expect(screen.getByText("Reviewer 7")).toBeVisible();
  expect(screen.getByText("HR")).toBeVisible();
  await userEvent.click(toggle);
  await userEvent.click(toggle);
  expect(screen.getByText("Reviewer 1")).toBeVisible();
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "Reviewer 24" } });
  expect(screen.getByText("Reviewer 24")).toBeVisible();
  expect(screen.queryByRole("button", { name: "下一页" })).not.toBeInTheDocument();
  await userEvent.clear(search);
  expect(screen.getByText("共 24 条 · 第 1 / 4 页")).toBeVisible();
  expect(api.roleMembers).not.toHaveBeenCalled();
});
