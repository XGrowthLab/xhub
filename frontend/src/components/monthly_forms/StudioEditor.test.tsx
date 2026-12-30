import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
import { translate } from "@/i18n/translate";
import Permissions from "@/app/(dashboard)/platform-permissions/page";
import MonthlyFormsPanel from "./MonthlyFormsPanel";
import MonthlyFormEditor from "./MonthlyFormEditor";
import type { MonthlyOrganization } from "./types";
import type { Template, Workspace } from "./studio";

const api = vi.hoisted(() => ({
  studio: vi.fn(),
  context: vi.fn(),
  forms: vi.fn(),
  roles: vi.fn(),
  saveForm: vi.fn(),
  operate: vi.fn(),
}));
vi.mock("@/lib/http/monthlyForms", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/http/monthlyForms")>()),
  monthlyAPI: api,
}));
vi.mock("@/app/(dashboard)/hooks/useAuthorized", () => ({ default: () => ({ accessToken: "local" }) }));
vi.mock("@/app/(dashboard)/hooks/sessionIdentity/useSessionIdentity", () => ({
  CAPABILITIES: { platformAdmin: "admin" },
  useSessionIdentity: () => ({ data: { capabilities: [] } }),
}));
const clients = new Set<QueryClient>();
const windowA = { start: "2090-02-01T00:00:00.000Z", end: "2090-03-01T00:00:00.000Z" };
const windowB = { start: windowA.end, end: "2090-04-01T00:00:00.000Z" };
const options = [
  { id: "A", label: "Gateway", amount_usd: 500, pool_usd: 600, note: "Team access" },
  { id: "B", label: "Offline", amount_usd: 0, pool_usd: 0, reimbursement_text: "Attach a receipt" },
];
const bundle: Template = {
  id: "preset",
  version: 2,
  name: "Spring",
  kind: "bundle",
  spec: {
    bundle: {
      title: "Design survey",
      description: "Tools",
      options,
      default_option_id: "A",
      opens_at: "2090-01-01T00:00:00.000Z",
      closes_at: "2090-01-20T00:00:00.000Z",
      team_ids: ["dev"],
      user_ids: ["Ada"],
      period_start: windowA.start,
      period_end: windowA.end,
      plan_id: "gateway",
      draft_until: "2090-02-15T00:00:00.000Z",
      approvals: { change: { template: "review" } },
    },
  },
};
const formWorkspace: Workspace = {
  windows: [windowA, windowB],
  templates: [
    bundle,
    { kind: "audience", id: "roster", name: "Design", version: 3, spec: { team_ids: ["dev"], user_ids: ["Lee"] } },
    { kind: "plan", id: "gateway", name: "Usage", version: 1, spec: { options, default: "B" } },
    { kind: "flow", id: "review", name: "Manager", version: 1, spec: {} },
    { kind: "flow", id: "review-next", name: "Manager", version: 2, spec: {} },
    { kind: "flow", id: "audit", name: "Finance", version: 1, spec: {} },
  ],
  links: [
    { scope: "org", trigger: "archive", template: "audit" },
    { scope: "team:dev", trigger: "change", template: "review-next" },
  ],
  rows: [],
  tickets: [],
  history: [],
  pools: [],
};
const org: MonthlyOrganization = {
  id: "org",
  name: "Example",
  permissions: ["form.write", "cycle.confirm", "workflow.manage"],
  can_manage_roles: true,
  teams: [
    { id: "dev", name: "Engineering" },
    { id: "ops", name: "Operations" },
  ],
  grants: [
    { action: "form.write", team_ids: [] },
    { action: "cycle.confirm", team_ids: ["dev"] },
  ],
  members: ["Ada", "Lee"].map((name) => ({ name, id: name, team_id: "dev", email: name + "@example.invalid" })),
};
/** 关闭本例对话框并释放独立查询缓存，防止重试回执和人员列表影响下一例。 */
afterEach(() => {
  cleanup();
  clients.forEach((c) => c.clear());
  clients.clear();
  vi.resetAllMocks();
});
/** 按可选的方案模板、保存回调和网络替身加载实际建表对话框。返回表单回调供断言，数据全部留在内存。 */
function editor(extra: Partial<React.ComponentProps<typeof MonthlyFormEditor>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(client);
  api.studio.mockResolvedValue(formWorkspace);
  api.saveForm.mockResolvedValue({ form: { id: "draft" } });
  api.operate.mockResolvedValue({ id: "stored" });
  const saved = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en">
        <MonthlyFormEditor accessToken="local" organization={org} onClose={vi.fn()} onSaved={saved} {...extra} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return saved;
}
/** 返回真实词典中的工作台文案。参数为业务键及可选插值，用于定位有可访问名称的控件。 */
function label(key: string, params?: Record<string, number | string>) {
  return translate("en", "monthlyForms.studio." + key, params);
}
/** 按标签操作下拉框或日期控件。只发送表单变更，找不到唯一控件时直接报告测试失败。 */
function select(key: string, value: string) {
  fireEvent.change(screen.getByLabelText(label(key)), { target: { value } });
}

/** 套用旧版组合方案后换到第二期，再选择人员及审批。旧截止时间先阻断，修正后只保存草稿，保留中文问题和实际授权范围。 */
it("copies a bundle into a different window, normalizes the approval and submits only the selected roster", async () => {
  const saved = editor();
  await screen.findByLabelText(label("useBundle"));
  select("useBundle", "preset");
  expect(screen.getByLabelText(label("change"))).toHaveValue("review-next");
  expect(screen.getByLabelText(label("credits.dateIssue"))).toHaveValue("");
  const save = screen.getByRole("button", { name: translate("en", "monthlyForms.saveDraft") });
  select("credits.dateIssue", "2090-03-01T08:00");
  select("credits.dateEnd", "2090-04-01T08:00");
  expect(screen.getByLabelText(label("formUntil"))).toHaveValue("");
  expect(save).toBeEnabled();
  select("formUntil", "2090-02-15T17:30");
  expect(screen.getByText(label("invalidUntil"))).toBeInTheDocument();
  expect(save).toBeDisabled();
  select("formUntil", "2090-03-17T17:30");
  select("applyPeople", "roster");
  select("increase", "audit");
  fireEvent.change(screen.getByLabelText(translate("en", "monthlyForms.titleField")), {
    target: { value: "研发工具选择" },
  });
  expect(save).toBeEnabled();
  fireEvent.click(save);
  await waitFor(() => expect(saved).toHaveBeenCalledWith({ id: "draft" }));
  const payload = api.saveForm.mock.calls[0][1];
  expect(payload).toMatchObject({
    organization_id: "org",
    title: "研发工具选择",
    options,
    plan_id: "gateway",
    team_ids: ["dev"],
    user_ids: ["Lee"],
    default_option_id: "B",
    approvals: { change: { template: "review-next", previous: "" }, increase: { template: "audit", previous: "" } },
  });
  expect(payload.direct_window).toBe(true);
  expect(Date.parse(payload.period_start)).toBe(Date.parse(windowB.start));
  expect(Date.parse(payload.draft_until)).toBe(Date.parse("2090-03-17T09:30Z"));
  expect(bundle.spec.bundle?.user_ids).toEqual(["Ada"]);
  expect(api.operate).not.toHaveBeenCalled();
});

/** 保存人员模板遇到网络失败仍可按原版本重试。校验同一回执、忙碌状态解除和独立的名单更新，不能顺便发布表单。 */
it("retains the audience receipt for an unchanged retry without saving a form", async () => {
  const saved = editor();
  await screen.findByLabelText(label("applyPeople"));
  select("applyPeople", "roster");
  fireEvent.click(screen.getByRole("button", { name: label("keepPeople") }));
  const field = screen.getByLabelText(label("peopleName"));
  fireEvent.change(field, { target: { value: " Design " } });
  const revise = screen.getByRole("button", { name: label("revisePeople", { n: 4 }) });
  api.operate.mockRejectedValueOnce(new Error("Temporary outage"));
  fireEvent.click(revise);
  await waitFor(() => expect(api.operate).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(revise).toBeEnabled());
  expect(field).toHaveValue(" Design ");
  fireEvent.click(revise);
  expect(await screen.findByText(label("peopleSaved", { name: "Design" }))).toBeInTheDocument();
  expect(api.operate).toHaveBeenCalledTimes(2);
  const request = api.operate.mock.calls[0][1];
  expect(request).toMatchObject({
    action: "template",
    kind: "audience",
    name: "Design",
    version: 3,
    spec: { team_ids: ["dev"], user_ids: ["Lee"] },
    receipt: expect.any(String),
  });
  expect(api.operate.mock.calls[1][1]).toEqual(request);
  expect(api.saveForm).not.toHaveBeenCalled();
  expect(saved).not.toHaveBeenCalled();
});

/** 独立收集无需额度授权。取消关联后无审批，填报没有生成发放命令，也没有复用旧方案的改选审批。 */
it("clears quota-only approval associations when the draft switches back to a survey", async () => {
  const saved = editor();
  await screen.findByLabelText(label("useBundle"));
  select("useBundle", "preset");
  fireEvent.click(screen.getByLabelText(label("surveyOnly")));
  expect(screen.queryByLabelText(label("batch"))).not.toBeInTheDocument();
  expect(screen.queryByLabelText(label("archive"))).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: translate("en", "monthlyForms.saveDraft") }));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  const payload = api.saveForm.mock.calls[0][1];
  expect(payload).not.toHaveProperty("plan_id");
  expect(payload.approvals).toEqual({});
  expect(api.operate).not.toHaveBeenCalled();
});

/** 覆盖同名更新与改名另存。通过真实配置序列化断言方案版本、回调和名单，避免把员工答卷或草稿标识写入模板。 */
it.each(["Spring", "New round"])("saves a reusable bundle independently as %s", async (name) => {
  const saveBlueprint = vi.fn().mockResolvedValue(undefined);
  const saved = editor({ blueprint: bundle, saveBlueprint });
  await screen.findByLabelText(label("change"));
  expect(screen.queryByLabelText(label("periodRange"))).not.toBeInTheDocument();
  select("bundleName", name);
  fireEvent.click(screen.getByRole("button", { name: label("saveBundle") }));
  const same = name === bundle.name;
  await waitFor(() => expect(saveBlueprint).toHaveBeenCalledWith(same ? bundle : undefined, name, "stored"));
  const command = api.operate.mock.calls[0][1];
  expect(command).toMatchObject({
    kind: "bundle",
    name,
    version: same ? 2 : 0,
    spec: { bundle: { title: "Design survey", plan_id: "gateway", user_ids: ["Ada"] } },
  });
  expect(command.spec.bundle).not.toHaveProperty("id");
  expect(api.saveForm).not.toHaveBeenCalled();
  expect(saved).not.toHaveBeenCalled();
});

/** 装载真实月度导航或权限页面。传入的组织列表由会话查询返回，页面挂载在独立查询客户端下，公共清理释放缓存。 */
function renderWorkspacePage(organizations: MonthlyOrganization[], permissions = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(client);
  api.context.mockResolvedValue({ organizations });
  api.forms.mockResolvedValue({ forms: [] });
  api.roles.mockResolvedValue({ roles: [] });
  api.studio.mockResolvedValue(formWorkspace);
  api.operate.mockResolvedValue({ id: "saved" });
  render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en">
        {permissions ? <Permissions /> : <MonthlyFormsPanel area="plans" accessToken="local" />}
      </I18nProvider>
    </QueryClientProvider>,
  );
}

/** 从组合方案库过滤出有效版本。覆盖查询重试、过期窗口警示、独立修改以及套用后取消，后端不得收到发布操作。 */
it("recovers the bundle list, filters it and returns from an unsaved collection draft", async () => {
  const expired = {
    ...bundle,
    id: "expired",
    name: "Old period",
    spec: { bundle: { ...bundle.spec.bundle!, title: "Past team", period_start: "2000-01-01T00:00:00Z" } },
  };
  const survey = {
    ...bundle,
    id: "survey",
    name: "Plain",
    spec: {
      bundle: {
        ...bundle.spec.bundle!,
        plan_id: undefined,
        approvals: {},
        title: "Internal only",
        team_ids: [],
        user_ids: [],
      },
    },
  };
  renderWorkspacePage([org]);
  api.studio
    .mockRejectedValueOnce(new Error("Retry"))
    .mockResolvedValue({ ...formWorkspace, templates: [...formWorkspace.templates, expired, survey] });
  fireEvent.click(await screen.findByRole("button", { name: label("reuse") }));
  fireEvent.click(await screen.findByRole("button", { name: label("refresh") }));
  const query = await screen.findByLabelText(label("findBundle"));
  expect(screen.queryByText(label("expiredWindow"))).not.toBeInTheDocument();
  expect(screen.getByText(/Internal only/)).toBeInTheDocument();
  fireEvent.change(query, { target: { value: "No match" } });
  expect(screen.getByText(label("bundleNone"))).toBeInTheDocument();
  fireEvent.change(query, { target: { value: "design survey" } });
  expect(screen.getByText("Spring")).toBeInTheDocument();
  expect(screen.queryByText("Old period")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: label("prepareForm") }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByDisplayValue("Design survey")).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole("button", { name: translate("en", "monthlyForms.cancel") }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(screen.getByRole("heading", { name: label("planLibrary") })).toBeInTheDocument();
  expect(api.saveForm).not.toHaveBeenCalled();
  expect(api.operate).not.toHaveBeenCalled();
});

/** 管理员从方案库修订已有方案。成功后只刷新库，切到选项弹窗仍可从头保存另一套方案，不会发布表单。 */
it("updates the library in place and opens the separate option template editor", async () => {
  renderWorkspacePage([
    {
      ...org,
      grants: [
        { action: "form.write", team_ids: [] },
        { action: "cycle.confirm", team_ids: [] },
      ],
    },
  ]);
  fireEvent.click(await screen.findByRole("button", { name: label("reuse") }));
  fireEvent.click(await screen.findByRole("button", { name: label("reviseBundle") }));
  await screen.findByLabelText(label("change"));
  fireEvent.click(screen.getByRole("button", { name: label("saveBundle") }));
  expect(
    await within(await screen.findByRole("dialog", { name: label("reuse") })).findByText(label("bundleSaved")),
  ).toBeInTheDocument();
  expect(api.operate.mock.calls[0][1]).toMatchObject({ action: "template", kind: "bundle", version: bundle.version });
  expect(api.saveForm).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole("button", { name: label("optionSet") }));
  const modal = await screen.findByRole("dialog");
  expect(await within(modal).findByRole("button", { name: label("newplan") })).toBeEnabled();
  // 只展示团队额外获得的份额，不能把含个人的合计当作团队可再次分配的余额。
  expect(within(modal).getByRole("columnheader", { name: label("optionPersonal") })).toBeVisible();
  expect(within(modal).getByRole("columnheader", { name: label("optionExtra") })).toBeVisible();
  const gateway = within(modal).getByRole("row", { name: /Gateway/ });
  expect(within(gateway).getByRole("cell", { name: "$100" })).toBeVisible();
  expect(within(gateway).queryByText("$600")).not.toBeInTheDocument();
  const selected = within(modal).getByRole("row", { name: /Offline/ });
  expect(within(selected).getAllByRole("cell", { name: "$0" })).toHaveLength(2);
  expect(within(selected).getByText(label("def"))).toBeVisible();
});

/** 无权组织不能由地址栏参数指定。管理者切换到只读团队时必须卸载角色及流程编辑器，不能请求其角色或表单数据。 */
it("filters unauthorized organizations and resets the permissions view with its organization", async () => {
  const saved = location.href;
  try {
    history.replaceState(null, "", "/?organization_id=denied");
    const denied: MonthlyOrganization = {
      ...org,
      id: "denied",
      name: "No rights",
      can_manage_roles: false,
      permissions: [],
      grants: [],
    };
    const scoped: MonthlyOrganization = { ...denied, id: "catalog", name: "Read only", permissions: ["model.read"] };
    const editorOrg: MonthlyOrganization = { ...org, grants: [{ action: "workflow.manage", team_ids: [] }] };
    renderWorkspacePage([denied, editorOrg, scoped], true);
    api.studio.mockResolvedValue({
      ...formWorkspace,
      resources: [{ team: "dev", name: "Engineering", models: ["Visible model"] }],
    });
    expect(await screen.findByText(label("denied"))).toBeInTheDocument();
    expect(api.roles).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: label("chooseScope") }));
    const scope = await screen.findByLabelText(label("scopeOrg"));
    expect(scope).toHaveValue(org.id);
    expect(within(scope).queryByText("No rights")).not.toBeInTheDocument();
    await waitFor(() => expect(api.roles).toHaveBeenCalledWith("local", "org"));
    expect(api.forms).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: label("flowLibrary") }));
    await screen.findByRole("button", { name: label("newflow") });
    expect(api.forms).toHaveBeenCalledWith("local", "org", false);
    fireEvent.change(scope, { target: { value: "catalog" } });
    expect(await screen.findByText("Visible model")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: label("flowLibrary") })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: label("roles") })).not.toBeInTheDocument();
    expect(api.roles).toHaveBeenCalledTimes(1);
    expect(api.forms).toHaveBeenCalledTimes(1);
  } finally {
    history.replaceState(null, "", saved);
  }
});

/** 空授权展示拒绝状态，不从上次页面拉取角色、模板或名单。该例不设置浏览器状态，统一清理。 */
it("does not query privileged endpoints when the permission list is empty", async () => {
  renderWorkspacePage([], true);
  expect(await screen.findByText(label("denied"))).toBeInTheDocument();
  expect(api.forms).not.toHaveBeenCalled();
  expect(api.roles).not.toHaveBeenCalled();
  expect(api.studio).not.toHaveBeenCalled();
});

/** 新建直发方案时底栏先提示手填日期，空区间报错，然后是额度选项和授权团队。未完成前不得保存或提前发放。卸载清除测试查询。 */
it("guides direct setup in the order needed and only asks for review after saving", async () => {
  const onReview = vi.fn();
  const saved = editor({
    direct: true,
    organization: {
      ...org,
      permissions: [...org.permissions, "form.publish"],
      grants: [...org.grants!, { action: "form.publish", team_ids: [] }],
    },
    onReview,
  });
  expect(await screen.findByRole("button", { name: label("enterPlanDates") })).toBeVisible();
  const save = screen.getByRole("button", { name: translate("en", "monthlyForms.saveDraft") });
  expect(save).toBeDisabled();
  select("credits.dateIssue", "2090-02-01T08:00");
  select("credits.dateEnd", "2090-02-01T08:00");
  expect(screen.getByText(label("planDateError"))).toBeVisible();
  expect(save).toBeDisabled();
  select("credits.dateEnd", "2090-03-01T08:00");
  expect(screen.getByRole("button", { name: label("completeOptions") })).toBeVisible();
  select("chooseOptions", "gateway");
  expect(screen.getByRole("button", { name: label("completeTeam") })).toBeVisible();
  fireEvent.click(screen.getByLabelText(translate("en", "monthlyForms.specificTeams")));
  fireEvent.click(screen.getByRole("checkbox", { name: "Engineering" }));
  expect(save).toBeEnabled();
  const review = screen.getByRole("button", { name: label("reviewPublish") });
  fireEvent.click(review);
  await waitFor(() => expect(onReview).toHaveBeenCalledWith({ id: "draft" }));
  expect(saved).not.toHaveBeenCalled();
  expect(api.saveForm.mock.calls[0][1]).toMatchObject({ plan_id: "gateway", team_ids: ["dev"] });
  expect(api.operate).not.toHaveBeenCalled();
});

/** 月度组织复用方案后，从整月改为自定义区间。验证错误时间不可提交、开关互不干扰，
 * 关闭改选后不提交曾填过的截止时间。接口使用内存替身，公共钩子清理对话框及缓存。 */
it("saves custom dates in Beijing time without a disabled change cutoff", async () => {
  const saved = editor({ organization: { ...org, monthly_credits: true } });
  await screen.findByLabelText(label("useBundle"));
  select("useBundle", "preset");
  const save = screen.getByRole("button", { name: translate("en", "monthlyForms.saveDraft") });
  const change = screen.getByRole("switch", { name: label("credits.allowChange") });
  const zero = screen.getByRole("switch", { name: label("credits.allowZero") });
  expect(change).not.toBeChecked();
  expect(zero).not.toBeChecked();
  fireEvent.change(screen.getByLabelText(translate("en", "monthlyForms.closesAt")), {
    target: { value: "2090-01-20T18:00" },
  });
  select("credits.month", "2089-12");
  expect(save).toBeDisabled();
  select("credits.month", "2090-02");
  expect(save).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: label("credits.customDates") }));
  expect((screen.getByLabelText(label("credits.dateIssue")) as HTMLInputElement).value).toMatch(/^2090-02-01T00:00/);
  select("credits.dateIssue", "2090-02-05T09:00");
  select("credits.dateEnd", "2090-02-05T09:00");
  expect(screen.getAllByText(label("credits.dateError")).length).toBeGreaterThan(0);
  expect(save).toBeDisabled();
  select("credits.dateEnd", "2090-03-11T18:00");
  fireEvent.click(change);
  select("credits.stopChange", "2090-02-05T09:00");
  expect(save).toBeDisabled();
  select("credits.stopChange", "2090-02-06T18:00");
  expect(save).toBeEnabled();
  fireEvent.click(zero);
  fireEvent.click(change);
  expect(zero).toBeChecked();
  expect(screen.queryByLabelText(label("credits.stopChange"))).not.toBeInTheDocument();
  fireEvent.click(save);
  await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
  const payload = api.saveForm.mock.calls[0][1];
  expect(payload).toMatchObject({
    quota_month: "2090-02",
    custom_window: true,
    allow_change: false,
    allow_zero_increase: true,
  });
  expect(payload.draft_until).toBeUndefined();
  expect(Date.parse(payload.period_start)).toBe(Date.parse("2090-02-05T01:00Z"));
  expect(Date.parse(payload.period_end)).toBe(Date.parse("2090-03-11T10:00Z"));
});

/** 旧版组织的团队经办人可在现有日期中选择，界面不能自行创建组织调度。内存夹具由 afterEach 清理。 */
it("preserves authorized date selection for a scoped operator", async () => {
  editor({ direct: true, organization: { ...org, can_manage_roles: false } });
  const pick = await screen.findByLabelText(label("periodRange"));
  expect(screen.queryByLabelText(label("credits.dateIssue"))).not.toBeInTheDocument();
  const range = windowB.start + "|" + windowB.end;
  select("periodRange", range);
  expect(pick).toHaveValue(range);
});
