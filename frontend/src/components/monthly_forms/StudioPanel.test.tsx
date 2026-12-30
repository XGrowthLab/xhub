import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
import { ApiError } from "@/lib/http/client";
import { translate, type Locale } from "@/i18n/translate";
import StudioPanel, { operationNotice } from "./StudioPanel";
import type { Dispatch, Ticket, Workspace } from "./studio";
import ManualCycle from "../budget_cycles/ManualCycle";
import type { MonthlyForm, MonthlyOrganization } from "./types";

const cycle = vi.hoisted(() => ({ view: vi.fn(), preview: vi.fn(), save: vi.fn() }));
vi.mock("@/lib/http/budgetCycles", () => ({ budgetCycleAPI: cycle }));
const api = vi.hoisted(() => ({
  fetch: vi.fn(),
  download: vi.fn(),
  supplement: vi.fn(),
  preview: vi.fn(),
  entries: vi.fn(),
  studio: vi.fn(),
  operate: vi.fn(),
  poolHistory: vi.fn(),
}));
vi.mock("@/lib/http/monthlyForms", () => ({ monthlyAPI: api, fetchMonthlyReport: api.fetch }));

vi.mock("./MonthlyControls", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./MonthlyControls")>()),
  saveMonthlyDownload: api.download,
}));

const start = "2020-01-01T00:00:00Z",
  end = "2099-01-01T00:00:00Z";
const org: MonthlyOrganization = {
  id: "org",
  name: "Example",
  permissions: ["cycle.confirm", "entry.read", "quota.review", "workflow.manage", "pool.read"],
  grants: [{ action: "pool.read", team_ids: [] }],
  can_manage_roles: true,
  teams: [
    { id: "dev", name: "Engineering" },
    { id: "ops", name: "Operations" },
  ],
  members: ["Ada", "Lee", "Jo"].map((name) => ({ id: name, name, email: name + "@example.invalid", team_id: "dev" })),
};
const baseRow: Dispatch = {
  form: "f1",
  title: "Engineering grants",
  user: "Ada",
  name: "Ada",
  team: "dev",
  team_name: "Engineering",
  month: "2026-12",
  start,
  end,
  source: "self",
  state: "waiting",
  detail: "",
  amount: 500,
  choice: "Gateway B",
  token: "one",
  verify: true,
  confirm: true,
  option: "B",
  linked: true,
  approval: false,
  whole: true,
};
const ticket: Ticket = {
  id: "req",
  kind: "increase",
  team: "dev",
  form: "f1",
  state: "pending",
  revision: 3,
  created_at: start,
  start,
  end,
  mine: false,
  can_vote: true,
  can_manage: false,
  requester: "Ada",
  people: { Lee: "Lee" },
  payload: {
    applicant: "Ada",
    template_name: "Manager",
    version: 2,
    index: 0,
    reason: "More integration work",
    old: 500,
    delta: 100,
    accepted: 100,
    steps: [
      {
        name: "Check funds",
        mode: "single",
        lead: false,
        reviewers: ["Lee"],
      },
    ],
  },
};
const clients = new Set<QueryClient>();
/** 每例卸载组件并清空查询缓存和替身，防止上一个组织的回执或定时刷新进入后续断言。 */
afterEach(() => {
  cleanup();
  clients.forEach((c) => c.clear());
  clients.clear();
  vi.resetAllMocks();
});

/** 按测试传入的工作区和语言挂载真实面板，返回当前词典的标签查询器。
 * 只替换网络边界，保留版本、缓存、筛选、预检失效和回执逻辑。每例由 afterEach 释放。 */
function mountTask(
  mode: React.ComponentProps<typeof StudioPanel>["mode"],
  changes: Partial<Workspace>,
  locale: Locale = "en",
  extra: Partial<React.ComponentProps<typeof StudioPanel>> = {},
) {
  const data: Workspace = { rows: [], templates: [], links: [], tickets: [], history: [], pools: [], ...changes };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(client);
  api.studio.mockResolvedValue(data);
  api.operate.mockResolvedValue({ id: "receipt-2" });
  render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale={locale}>
        <StudioPanel accessToken="sample" org={org} mode={mode} {...extra} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  return (key: string, values?: Record<string, string | number>) =>
    translate(locale, "monthlyForms.studio." + key, values);
}

/** 同一表单含默认项与本人填写。验证筛选不能拆分整表，预检不发放，确认只引用本次预检，且网络重试沿用回执。无持久化。 */
it.each(["zh-CN", "en"] as const)("keeps whole-form checks and grant receipts separate in %s", async (locale) => {
  const s = mountTask(
    "grants",
    {
      rows: [
        baseRow,
        {
          ...baseRow,
          user: "Jo",
          name: "Jo",
          token: "two",
          source: "unfilled",
          auto_default: true,
          option: "C",
          choice: "Expense C",
          amount: 0,
        },
        {
          ...baseRow,
          form: "f2",
          title: "Other grants",
          token: "other",
          team: "ops",
          team_name: "Operations",
          user: "Lee",
          name: "Lee",
        },
        { ...baseRow, form: "survey", title: "Survey", token: "survey", linked: false },
      ],
    },
    locale,
  );
  const form = await screen.findByRole("combobox", { name: s("byForm") });
  expect(screen.queryByRole("option", { name: /Survey/ })).not.toBeInTheDocument();
  fireEvent.change(form, { target: { value: "f2" } });
  expect(screen.queryByText("Ada")).not.toBeInTheDocument();
  fireEvent.change(form, { target: { value: "f1" } });
  const search = screen.getByRole("searchbox", { name: s("search") });
  fireEvent.change(search, { target: { value: "Jo" } });
  expect(screen.queryByText("Ada")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: s("confirm") })).not.toBeInTheDocument();
  fireEvent.change(search, { target: { value: "" } });
  const check = screen.getByRole("button", { name: s("preflight") });
  api.operate
    .mockRejectedValueOnce(new Error("Network interruption"))
    .mockResolvedValueOnce({ id: "preflight-1" })
    .mockRejectedValueOnce(new Error("Stale approval"));
  fireEvent.click(check);
  await waitFor(() => expect(api.studio.mock.calls.length).toBeGreaterThanOrEqual(2));
  await waitFor(() => expect(check).toBeEnabled());
  fireEvent.click(check);
  const confirm = await screen.findByRole("button", { name: s("confirm") });
  expect(api.operate).toHaveBeenCalledTimes(2);
  const [first, repeated] = api.operate.mock.calls.map((call) => call[1]);
  expect(first).toMatchObject({
    action: "preflight",
    organization_id: "org",
    tokens: ["one", "two"],
    receipt: expect.any(String),
  });
  expect(repeated).toEqual(first);
  fireEvent.click(confirm);
  await waitFor(() => expect(api.operate).toHaveBeenCalledTimes(3));
  const submitted = api.operate.mock.calls[2][1];
  expect(submitted).toMatchObject({
    action: "confirm",
    previous: "preflight-1",
    tokens: ["one", "two"],
    receipt: expect.any(String),
  });
  expect(first.receipt).not.toBe(submitted.receipt);
  // 过期的确认失败后必须重新预检，不允许直接重发旧指令。
  await waitFor(() => expect(screen.queryByRole("button", { name: s("confirm") })).not.toBeInTheDocument());
  expect(screen.getByRole("button", { name: s("preflight") })).toBeEnabled();
});

/** 仅授权部分成员时不得整表确认；不能因名单可见而自动触发写入。只用内存样本，由公共钩子回收。 */
it("does not allow a partial view to issue a whole form", async () => {
  const s = mountTask("grants", { rows: [{ ...baseRow, partial: true }] });
  await screen.findByRole("row", { name: /Gateway B/ });
  expect(screen.queryByRole("button", { name: s("confirm") })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: s("preflight") })?.matches(":enabled") ?? false).toBe(false);
  expect(api.operate).not.toHaveBeenCalled();
});

/** 提额待审项必须填写原因且金额不超过申请，部分批准带上实际金额和版本。收件箱不提供抄送入口。 */
it("limits the first approval to the requested increase and omits the retired copy inbox", async () => {
  const s = mountTask("approvals", { tickets: [ticket] }, "zh-CN");
  expect(screen.queryByRole("button", { name: "抄送" })).not.toBeInTheDocument();
  const approve = await screen.findByRole("button", { name: s("approve") });
  expect(approve).toBeDisabled();
  fireEvent.change(screen.getByLabelText(s("reason")), { target: { value: "Partial approval 原因" } });
  const amount = screen.getByLabelText(s("partial"));
  fireEvent.change(amount, { target: { value: "101" } });
  expect(approve).toBeDisabled();
  fireEvent.change(amount, { target: { value: "60" } });
  fireEvent.click(approve);
  await waitFor(() =>
    expect(api.operate).toHaveBeenCalledWith(
      "sample",
      expect.objectContaining({
        action: "approve",
        id: "req",
        version: 3,
        amount: 60,
        reason: "Partial approval 原因",
      }),
    ),
  );
});

/** 发放记录含失败、补发和个人提额。检查按类型和表单筛选不修改历史、不重复计算提额。 */
it("keeps reissues and approved increases traceable without double counting", async () => {
  const entry = {
    batch: "failed-1",
    user: "Ada",
    form: "f1",
    actor: "Admin",
    amount: 500,
    updated_at: start,
    state: "failed",
    detail: "",
    reason: "Old confirmation",
  };
  const s = mountTask("records", {
    history: [
      { ...entry, batch: "paid-2", state: "applied", reason: "Reissue", updated_at: "2020-01-03T00:00:00Z" },
      entry,
    ],
    rows: [{ ...baseRow, granted: true, state: "applied" }],
    tickets: [{ ...ticket, state: "applied", can_vote: false }],
  });
  const kind = await screen.findByRole("combobox", { name: s("recordKind") });
  expect(screen.getByText(s("reissued"))).toBeInTheDocument();
  fireEvent.change(kind, { target: { value: "increase" } });
  expect(screen.queryByText(s("reissued"))).not.toBeInTheDocument();
  expect(screen.getByText(s("approvedLog"))).toBeVisible();
  fireEvent.change(kind, { target: { value: "department" } });
  expect(screen.getByText(s("emptyRecords"))).toBeVisible();
  expect(screen.queryByRole("combobox", { name: s("byForm") })).not.toBeInTheDocument();
  expect(api.operate).not.toHaveBeenCalled();
});

/** 以三名带邮箱的审批人为前置条件，筛选空结果和完整邮箱不改变原有勾选。一个人不能会签，补全后只提交指定两人。使用接口替身，收尾钩子回收组件和查询。 */
it("requires a second signer and saves only the voters", async () => {
  const s = mountTask("flow", {});
  fireEvent.click(await screen.findByRole("button", { name: s("newflow") }));
  const save = screen.getByRole("button", { name: s("saveConfig") });
  fireEvent.change(screen.getByLabelText(s("name")), { target: { value: "Release checks" } });
  fireEvent.change(screen.getByLabelText(s("node")), { target: { value: "Finance review" } });
  fireEvent.change(screen.getByLabelText(s("mode")), { target: { value: "all" } });
  const group = within(screen.getByRole("group", { name: s("reviewers") }));
  fireEvent.click(group.getByRole("checkbox", { name: /Lee/ }));
  const search = group.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "nobody@example.invalid" } });
  expect(group.queryAllByRole("checkbox")).toHaveLength(0);
  fireEvent.change(search, { target: { value: "lee@example.invalid" } });
  expect(group.getByText("Lee@example.invalid")).toBeVisible();
  expect(group.getByRole("checkbox")).toBeChecked();
  fireEvent.change(search, { target: { value: "" } });
  expect(save).toBeDisabled();
  fireEvent.click(group.getByRole("checkbox", { name: /Jo/ }));
  expect(save).toBeEnabled();
  fireEvent.click(save);
  await waitFor(() =>
    expect(api.operate).toHaveBeenCalledWith(
      "sample",
      expect.objectContaining({
        action: "template",
        kind: "flow",
        version: 0,
        name: "Release checks",
        spec: {
          steps: [
            expect.objectContaining({
              name: "Finance review",
              mode: "all",
              reviewers: ["Lee", "Jo"],
            }),
          ],
        },
      }),
    ),
  );
});

/** 部门累计上限与固定上限独立。切换范围后验证低于已发额度不可保存，允许值仍要求原因和当前团队版本。 */
it("validates the pool minimum before submitting a scoped change", async () => {
  api.poolHistory.mockResolvedValue({ trend: [] });
  const s = mountTask(
    "pools",
    {
      pools: [
        {
          team: "dev",
          name: "Engineering",
          count: 1,
          assigned: 500,
          base: 600,
          extra: 0,
          available: 100,
          limit: 600,
          version: 5,
          fingerprint: "live",
          manage: true,
          active: true,
          used: 100,
          mode: "plan",
          derived: 600,
          start,
          end,
          sources: [
            {
              form: "f1",
              title: "Engineering grants",
              start,
              end,
              option: "B",
              count: 1,
              pending: 0,
              amount: 600,
              assigned: 500,
              spent: 100,
            },
          ],
        },
      ],
    },
    "zh-CN",
  );
  const chooser = await screen.findByRole("combobox", { name: s("team") });
  fireEvent.change(chooser, { target: { value: "dev" } });
  fireEvent.click(await screen.findByRole("button", { name: s("editPool") }));
  const save = await screen.findByRole("button", { name: s("savePool") });
  expect(save).toBeDisabled();
  fireEvent.click(screen.getByText(s("mode_fixed")));
  const amount = screen.getByLabelText(s("fixedAmount"));
  fireEvent.change(amount, { target: { value: "499" } });
  fireEvent.change(screen.getByLabelText(s("poolReason")), { target: { value: "  Adjust total  " } });
  expect(save).toBeDisabled();
  fireEvent.change(amount, { target: { value: "700" } });
  expect(save).toBeEnabled();
  fireEvent.click(save);
  await waitFor(() =>
    expect(api.operate).toHaveBeenCalledWith(
      "sample",
      expect.objectContaining({
        action: "pool_policy",
        team: "dev",
        kind: "fixed",
        version: 5,
        amount: 700,
        reason: "Adjust total",
      }),
    ),
  );
});

/** 截止名单含一条需要核对的未填默认项。搜索、更换团队都应清除已选人员，核对不得触发预检或发放。 */
it("resets the selected roster when the filter changes and verifies only the chosen response", async () => {
  const rows: Dispatch[] = [
    { ...baseRow, whole: false, source: "unfilled", state: "warning", confirm: false },
    {
      ...baseRow,
      token: "other",
      user: "Lee",
      name: "Lee",
      team: "ops",
      team_name: "Operations",
      state: "applied",
      granted: true,
    },
  ];
  api.entries.mockResolvedValue({
    entries: rows.map((r) => ({
      form_id: r.form,
      user_id: r.user,
      team_id: r.team,
      team_name: r.team_name,
      name: r.name,
      email: r.name + "@example.invalid",
      option_id: r.source === "self" ? "B" : "",
      effective_option_id: "B",
      source: r.source,
      revision: 1,
      updated_at: null,
      can_supplement: true,
    })),
  });
  const form: MonthlyForm = {
    id: "f1",
    studio: true,
    linked: true,
    organization_id: "org",
    title: baseRow.title,
    description: "",
    timezone: "Asia/Shanghai",
    opens_at: start,
    closes_at: start,
    period_start: start,
    period_end: end,
    status: "published",
    revision: 4,
    team_ids: [],
    month: baseRow.month,
    default_option_id: "B",
    options: [{ id: "B", label: "Gateway B", amount_usd: 500 }],
  };
  const s = mountTask("collection", { rows }, "en", {
    form,
    closed: true,
    permissions: ["entry.read", "entry.verify", "entry.supplement"],
  });
  await screen.findByText("Ada@example.invalid");
  const pick = s("pick", { person: "Ada" });
  fireEvent.click(screen.getByLabelText(pick));
  expect(screen.getByRole("button", { name: s("verify") })).toBeDisabled();
  fireEvent.change(screen.getByLabelText(s("entrySearch")), { target: { value: "Lee" } });
  expect(screen.queryByLabelText(pick)).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText(s("entrySearch")), { target: { value: "" } });
  expect(screen.getByLabelText(pick)).not.toBeChecked();
  fireEvent.change(screen.getByRole("combobox", { name: s("team") }), { target: { value: "dev" } });
  expect(screen.queryByText("Lee@example.invalid")).not.toBeInTheDocument();
  fireEvent.click(screen.getByLabelText(s("pickAll")));
  fireEvent.change(screen.getByLabelText(s("reason")), { target: { value: "Check the default selection" } });
  fireEvent.click(screen.getByRole("button", { name: s("verify") }));
  await waitFor(() =>
    expect(api.operate).toHaveBeenCalledWith(
      "sample",
      expect.objectContaining({
        action: "verify",
        tokens: ["one"],
        reason: "Check the default selection",
      }),
    ),
  );
  expect(api.operate).toHaveBeenCalledTimes(1);
});

/** 未授权时接口失败应提供重试且不保留任何可写的发放操作。恢复后只加载当前组织的快照。 */
it("recovers an inaccessible grant queue without accidentally issuing a request", async () => {
  api.studio.mockRejectedValueOnce(new Error("Read unavailable"));
  const s = mountTask("grants", { rows: [baseRow] });
  const retry = await screen.findByRole("button");
  expect(screen.queryByRole("button", { name: s("preflight") })).not.toBeInTheDocument();
  fireEvent.click(retry);
  expect(await screen.findByRole("button", { name: s("preflight") })).toBeEnabled();
  expect(api.studio).toHaveBeenLastCalledWith("sample", org.id);
  expect(api.operate).not.toHaveBeenCalled();
});

/** 管理员已有两个生效区间，另有锁定和可编辑的未来期次。验证中英文列表省略本期，仍能判断与生效区间的重叠。
 * 不合法的区间不得提交，取消时恢复原排期。网络用内存快照替代，afterEach 清理查询和组件。 */
it.each(["zh-CN", "en"] as const)("shows only scheduled rows while retaining overlap checks in %s", async (locale) => {
  const now = Date.now();
  const activeStart = new Date(now - 86400000).toISOString();
  const activeEnd = new Date(now + 4 * 86400000).toISOString();
  const next = new Date(now + 7 * 86400000).toISOString();
  const later = new Date(now + 14 * 86400000).toISOString();
  const last = new Date(now + 21 * 86400000).toISOString();
  cycle.view.mockResolvedValue({
    can_manage: true,
    periods: [
      { start_at: activeStart, end_at: activeEnd },
      { start_at: activeStart, end_at: new Date(now + 86400000).toISOString() },
    ],
  });
  const schedule: Partial<Workspace> = {
    next,
    end: later,
    windows: [
      { start: next, end: later },
      { start: later, end: last },
    ],
    rows: [{ ...baseRow, start: next, end: later }],
  };
  api.studio.mockResolvedValue(schedule);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(client);
  render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale={locale}>
        <ManualCycle accessToken="sample" org="org" onCollect={vi.fn()} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  const s = (key: string) => translate(locale, "monthlyForms.studio." + key);
  expect(await screen.findAllByRole("button", { name: s("manualEdit") })).toHaveLength(2);
  expect(screen.queryByText(baseRow.title)).not.toBeInTheDocument();
  expect(screen.queryByText(s("nowPeriod"))).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: s("composeForPeriod") })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: s("manualCreate") }));
  const from = screen.getByLabelText(s("manualFrom"));
  const to = screen.getByLabelText(s("manualTo"));
  // 两天后只和正在生效的长周期重叠，不与列表里的未来周期相交。
  fireEvent.change(from, { target: { value: new Date(now + 2 * 86400000).toISOString().slice(0, 16) } });
  fireEvent.change(to, { target: { value: new Date(now + 3 * 86400000).toISOString().slice(0, 16) } });
  expect(screen.getByText(s("overlapWindow"))).toBeVisible();
  fireEvent.change(to, { target: { value: "" } });
  expect(screen.getByRole("alert")).toHaveTextContent(s("manualInvalid"));
  expect(screen.getByRole("button", { name: translate(locale, "budgetCycles.preview") })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: translate(locale, "monthlyForms.cancel") }));
  expect(screen.queryByText(s("nowPeriod"))).not.toBeInTheDocument();
  expect(screen.queryByText(baseRow.title)).not.toBeInTheDocument();
  expect(screen.getAllByRole("button", { name: s("manualEdit") })).toHaveLength(2);
  expect(cycle.save).not.toHaveBeenCalled();
});

/** 新组织用北京时间手动建期，重叠区间可预览并说明扣款顺序，变更结束时间废弃首次校验。保存请求需携带组织和版本且无人员。 */
it("allows overlapping windows and requires a fresh preview after an edit", async () => {
  const a = "2030-01-31T16:00:00Z",
    b = "2030-02-28T16:00:00Z",
    c = "2030-03-31T16:00:00Z";
  const current = {
    can_manage: true,
    policy: { revision: 5, enabled: true, manual_start: a, manual_end: b },
    periods: [],
  };
  const space: Workspace = {
    next: a,
    end: b,
    windows: [{ start: a, end: b }],
    templates: [],
    rows: [],
    pools: [],
    links: [],
    history: [],
    tickets: [],
  };
  api.studio.mockResolvedValue(space);
  cycle.view.mockResolvedValue(current);
  cycle.preview.mockResolvedValue({ can_apply: true, effective_at: b, next_end: c });
  cycle.save.mockResolvedValue({ ...current, policy: { ...current.policy, revision: 6 } });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(client);
  render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en">
        <ManualCycle accessToken="sample" org="org" onCollect={vi.fn()} />
      </I18nProvider>
    </QueryClientProvider>,
  );
  const s = (key: string) => translate("en", "monthlyForms.studio." + key);
  fireEvent.click(await screen.findByRole("button", { name: s("manualCreate") }));
  const from = screen.getByLabelText(s("manualFrom")),
    to = screen.getByLabelText(s("manualTo"));
  const preview = screen.getByRole("button", { name: translate("en", "budgetCycles.preview") });
  const save = screen.getByRole("button", { name: s("saveWindow") });
  fireEvent.change(from, { target: { value: "2030-02-28T23:59" } });
  expect(preview).toBeEnabled();
  expect(screen.getByText(s("overlapWindow"))).toBeVisible();
  fireEvent.change(from, { target: { value: "2030-03-01T00:00" } });
  fireEvent.click(preview);
  await waitFor(() => expect(save).toBeEnabled());
  fireEvent.change(to, { target: { value: "2030-04-01T00:01" } });
  expect(save).toBeDisabled();
  expect(cycle.save).not.toHaveBeenCalled();
  fireEvent.click(preview);
  await waitFor(() => expect(save).toBeEnabled());
  fireEvent.click(save);
  expect(await screen.findByText(s("manualSaved"))).toBeVisible();
  const command = cycle.save.mock.calls[0][2];
  expect(cycle.save).toHaveBeenCalledWith(
    "sample",
    "org",
    expect.objectContaining({
      add_window: true,
      revision: 5,
      user_ids: [],
      from_forms: true,
      default_budget: 0,
    }),
  );
  expect(Date.parse(command.manual_start)).toBe(Date.parse(b));
  expect(Date.parse(command.manual_end)).toBe(Date.parse(c) + 60000);
});

/** 表单级流程只允许关联同类表单，并直接回显当前有效关联。切换触发类型需清空旧范围，保存时须使用最新版本并带上原关联。使用内存工作区，公共钩子清理。 */
it("links the latest matching approval flow without carrying the previous form to a different trigger", async () => {
  const steps = ticket.payload.steps!;
  const first = { id: "t1", kind: "flow", name: "Team review", version: 1, spec: { steps } };
  const second = {
    id: "t2",
    kind: "flow",
    name: "Extra review",
    version: 1,
    spec: { steps: [{ ...steps[0], name: "Review all changes" }] },
  };
  const form = { id: "f1", title: "Product", month: "2027-02", studio: true, linked: true } as MonthlyForm;
  const s = mountTask(
    "flow",
    {
      templates: [first, second, { ...second, id: "t3", version: 2 }],
      links: [{ scope: "form:f1", trigger: "change", template: "t1" }],
    },
    "en",
    {
      forms: [
        form,
        { ...form, id: "survey", title: "Office survey", linked: false },
        { ...form, id: "void", title: "Withdrawn", voided: true },
      ],
    },
  );
  const trigger = await screen.findByLabelText(s("trigger"));
  const scope = screen.getByLabelText(s("scope"));
  const flow = screen.getByLabelText(s("chooseFlow"));
  expect(within(scope).queryByText(/Office survey|Withdrawn/)).not.toBeInTheDocument();
  expect(within(flow).getByText("Extra review")).toHaveValue("t3");
  fireEvent.change(scope, { target: { value: "form:f1" } });
  expect(flow).toHaveValue("t1");
  expect(screen.queryByRole("button", { name: s("link") })).not.toBeInTheDocument();
  fireEvent.change(flow, { target: { value: "t3" } });
  expect(
    within(trigger)
      .getAllByRole("option")
      .map((o) => o.getAttribute("value")),
  ).toEqual(["increase", "department", "change"]);
  expect(screen.getByRole("button", { name: s("link") })).toBeEnabled();
  fireEvent.change(trigger, { target: { value: "department" } });
  expect(scope).toHaveValue("org");
  expect(flow).toHaveValue("");
  expect(within(scope).queryByText(/Office survey/)).not.toBeInTheDocument();
  expect(within(scope).queryByText(/Product/)).not.toBeInTheDocument();
  expect(api.operate).not.toHaveBeenCalled();
  fireEvent.change(trigger, { target: { value: "change" } });
  fireEvent.change(scope, { target: { value: "form:f1" } });
  fireEvent.change(flow, { target: { value: "t3" } });
  fireEvent.click(screen.getByRole("button", { name: s("link") }));
  await waitFor(() =>
    expect(api.operate).toHaveBeenCalledWith(
      "sample",
      expect.objectContaining({
        action: "link",
        kind: "change",
        form: "f1",
        template: "t3",
        previous: "t1",
        organization_id: "org",
      }),
    ),
  );
});

/** 新建选项组时验证负数和空值拦截、每人合计和零额默认项，报销说明独立保存且删除新增项不影响默认项。每例卸载清理。 */
it("keeps zero gateway amounts, pool contributions and expense descriptions distinct in a plan", async () => {
  const s = mountTask("plans", {}, "zh-CN");
  fireEvent.click(await screen.findByRole("button", { name: s("newplan") }));
  fireEvent.change(screen.getByLabelText(s("optionName")), { target: { value: "Operations" } });
  fireEvent.change(screen.getByLabelText(s("label") + " 1"), { target: { value: "Gateway" } });
  fireEvent.change(screen.getByLabelText(s("label") + " 2"), { target: { value: "Receipt only" } });
  const amounts = screen.getAllByLabelText(s("usd"));
  fireEvent.change(amounts[0], { target: { value: "300" } });
  fireEvent.change(amounts[1], { target: { value: "0" } });
  fireEvent.change(screen.getAllByLabelText(s("reimbursement_text"))[1], { target: { value: "Receipt required" } });
  fireEvent.click(screen.getAllByLabelText(s("def"))[1]);
  const save = screen.getByRole("button", { name: s("saveOptions") });
  expect(save).toBeEnabled();
  fireEvent.click(screen.getByLabelText(s("credits.extraTeam")));
  expect(save).toBeDisabled();
  const pools = screen.getAllByLabelText(s("poolAmount"));
  fireEvent.change(pools[1], { target: { value: "0" } });
  fireEvent.change(pools[0], { target: { value: "-1" } });
  expect(screen.getByRole("alert")).toHaveTextContent(s("credits.poolBelow"));
  expect(save).toBeDisabled();
  fireEvent.change(pools[0], { target: { value: "1000000000000" } });
  expect(screen.getByRole("alert")).toHaveTextContent(s("credits.totalExceeded"));
  expect(save).toBeDisabled();
  fireEvent.change(pools[0], { target: { value: "200" } });
  expect(screen.getByText(s("credits.optionTotal", { amount: "$500" }))).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: s("addOption") }));
  expect(save).toBeDisabled();
  const remove = screen.getAllByRole("button", { name: s("remove") });
  expect(remove[1]).toBeDisabled();
  fireEvent.click(remove[2]);
  expect(save).toBeEnabled();
  fireEvent.click(save);
  await waitFor(() =>
    expect(api.operate).toHaveBeenCalledWith(
      "sample",
      expect.objectContaining({
        action: "template",
        kind: "plan",
        name: "Operations",
        version: 0,
        spec: {
          default: "B",
          options: [
            expect.objectContaining({ id: "A", label: "Gateway", amount_usd: 300, pool_usd: 500 }),
            expect.objectContaining({
              id: "B",
              label: "Receipt only",
              amount_usd: 0,
              pool_usd: 0,
              reimbursement_text: "Receipt required",
            }),
          ],
        },
      }),
    ),
  );
});

/** 在同一列表中核对选项组的读屏名称、长文案、默认项、零额与缺失值。问卷没有金额列，
 * 空组不生成空表。只挂载测试快照，结束后自动卸载并清除缓存。 */
it("separates long option labels, null amounts and zero amounts by named set", async () => {
  const long = "报销 20 美元/月以内额度，获得公司内部网关统一发放额度 500 美元/月";
  const options = [
    { id: "A", label: long, amount_usd: 500, pool_usd: 1500 },
    { id: "B", label: "个人订阅", amount_usd: 0, pool_usd: 0 },
    { id: "C", label: "待补充", amount_usd: null },
  ];
  const s = mountTask(
    "plans",
    {
      templates: [
        { id: "p", name: "一月补贴", kind: "plan", version: 1, spec: { options, default: "A" } },
        { id: "q", name: "Survey", kind: "plan", version: 1, spec: { options: [options[2]] } },
        { id: "r", name: "Empty", kind: "plan", version: 1, spec: {} },
      ],
    },
    "zh-CN",
  );
  const table = within(await screen.findByRole("table", { name: "一月补贴" }));
  const first = within(table.getByRole("row", { name: /报销 20/ }));
  expect(first.getByText(long)).toBeVisible();
  expect(first.getByText(s("def"))).toBeVisible();
  expect(first.getByRole("cell", { name: "$500" })).toBeVisible();
  expect(first.getByRole("cell", { name: "$1,000" })).toBeVisible();
  expect(table.getAllByRole("cell", { name: "$0" })).toHaveLength(2);
  expect(table.getAllByRole("cell", { name: "—" })).toHaveLength(2);
  expect(within(screen.getByRole("table", { name: "Survey" })).getAllByRole("columnheader")).toHaveLength(1);
  expect(screen.queryByRole("table", { name: "Empty" })).not.toBeInTheDocument();
});

/** 用英文界面编辑旧合计，改个人金额应保留团队差额。取消勾选后界面隐藏差额且请求不携带草稿字段，公共钩子清理。 */
it("keeps the extra stable while editing and clears it when switched off", async () => {
  const options = [{ id: "A", label: "研发网关", amount_usd: 1000, pool_usd: 1500 }];
  const s = mountTask("plans", {
    templates: [{ id: "group", name: "Dev", version: 1, kind: "plan", spec: { default: "A", options } }],
  });
  fireEvent.click(await screen.findByRole("button", { name: s("editPreset") }));
  const checkbox = screen.getByRole("checkbox", { name: "Add extra credits for the team to allocate" });
  expect(checkbox).toBeChecked();
  const extra = screen.getByLabelText("Extra team credits (USD)");
  expect(extra).toHaveValue(500);
  fireEvent.change(screen.getByLabelText(s("usd")), { target: { value: "800" } });
  expect(extra).toHaveValue(500);
  expect(screen.getByText("Personal and team total $1,300")).toBeVisible();
  fireEvent.click(checkbox);
  expect(screen.queryByLabelText(s("poolAmount"))).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: s("saveOptions") }));
  await waitFor(() => expect(api.operate).toHaveBeenCalledTimes(1));
  expect(api.operate.mock.calls[0][1].spec.options).toEqual([{ ...options[0], amount_usd: 800, pool_usd: null }]);
});

/** 有改派权但无投票权的管理员不可将请求交回申请人或当前审批人，必须说明原因并提交带版本的替换关系。只发往接口替身，公共钩子清理。 */
it("lets a manager reassign a pending reviewer without voting or assigning the applicant", async () => {
  const s = mountTask("approvals", { tickets: [{ ...ticket, can_vote: false, can_manage: true }] });
  fireEvent.click(await screen.findByText(s("reassign")));
  const select = screen.getByLabelText(s("newHandler", { who: "Lee" }));
  expect(within(select).queryByText(/Ada|Lee/)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: s("approve") })).not.toBeInTheDocument();
  fireEvent.change(select, { target: { value: "Jo" } });
  const change = screen.getByRole("button", { name: s("replaceAction", { n: 1 }) });
  expect(change).toBeDisabled();
  fireEvent.change(screen.getByLabelText(s("reason")), { target: { value: "Leave cover" } });
  fireEvent.click(change);
  await waitFor(() =>
    expect(api.operate).toHaveBeenCalledWith(
      "sample",
      expect.objectContaining({
        action: "reassign",
        id: "req",
        version: 3,
        reason: "Leave cover",
        replacements: [{ from: "Lee", to: "Jo" }],
      }),
    ),
  );
});

/** 个人与管理台共用的表单样本。构造两种额度和零元选项，只传给本文件每次独立挂载的测试，不写后端。 */
const issuedForm: MonthlyForm = {
  id: "f1",
  studio: true,
  linked: true,
  organization_id: "org",
  title: baseRow.title,
  description: "",
  timezone: "Asia/Shanghai",
  opens_at: start,
  closes_at: start,
  period_start: start,
  period_end: end,
  status: "published",
  revision: 4,
  team_ids: ["dev"],
  month: baseRow.month,
  default_option_id: "B",
  options: [
    { id: "A", label: "Gateway A", amount_usd: 1000, note: "Engineering use" },
    { id: "B", label: "Gateway B", amount_usd: 500, reimbursement_text: "Receipt required" },
    { id: "C", label: "No gateway", amount_usd: 0 },
  ],
};
const current = { ...baseRow, state: "applied", own: { total: 500, spend: 450 } };

/** 以多期汇总和一张本期方案验证合计可用及优先扣款金额分开显示且保留本表额度。测试容器自动清理。 */
it("keeps stacked credit separate from the selected form", async () => {
  const balance = { count: 2, available: 125, first_end: "2030-01-01T00:00:00Z", first_amount: 75 };
  mountTask("mine", { rows: [current], balance }, "zh-CN", { form: issuedForm, user: "Ada" });
  expect(await screen.findByText("2 个生效周期合计可用")).toBeVisible();
  expect(screen.getByText(/优先扣除.*75/)).toBeVisible();
  expect(screen.getByText(/125/)).toBeVisible();
});

/** 员工只能为本人已发放的方案申请改选。覆盖已用金额拦截、试算只读、人员隐藏、旧预览失效与重新检查。
 * 使用独立查询缓存，成功提交引用最后核验的流程，模拟接口与页面在测试后清空。 */
it("separates personal preview from a change and blocks a limit below settled usage", async () => {
  api.preview.mockResolvedValue({
    id: "review",
    flow_name: "Manager review",
    path: [
      { name: "Budget", mode: "all", reviewers: 2, approver_names: ["Sensitive name"] },
      { name: "Check", mode: "single", reviewers: 1, approver_names: ["Lee"] },
    ],
  });
  const s = mountTask("mine", { rows: [current], request_routes: { personal: false, change: ["f1"] } }, "en", {
    form: issuedForm,
    user: "Ada",
  });
  fireEvent.click(await screen.findByText(s("newRequest")));
  const target = screen.getByLabelText(s("target"));
  const preview = screen.getByRole("button", { name: s("flowPreview") });
  const send = screen.getByRole("button", { name: s("submit") });
  expect(preview).toBeDisabled();
  expect(within(target).queryByText(/Gateway B/)).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText(s("reason")), { target: { value: "Need more tokens" } });
  fireEvent.change(target, { target: { value: "C" } });
  expect(screen.getByText(s("overLimit"))).toBeInTheDocument();
  expect(preview).toBeDisabled();
  expect(send).toBeDisabled();
  fireEvent.change(target, { target: { value: "A" } });
  expect(screen.getByText("Engineering use")).toBeInTheDocument();
  fireEvent.click(preview);
  await screen.findByText("Manager review");
  expect(screen.queryByText(/Sensitive name/)).not.toBeInTheDocument();
  expect(api.preview).toHaveBeenCalledWith(
    "sample",
    expect.objectContaining({ action: "preview", form: "f1", kind: "change", option: "A" }),
  );
  expect(api.operate).not.toHaveBeenCalled();
  api.preview.mockRejectedValueOnce(
    new ApiError("expired", 409, {
      error: {
        code: "quota_approval_no_approver",
        param: "reviewers",
        review_path: {
          flow_name: "Manager review",
          steps: [
            {
              step: 2,
              name: "Check",
              mode: "single",
              source: "named",
              matched: 1,
              invalid: [{ position: 1, name: "Lee", reason: "expired" }],
            },
          ],
        },
      },
    }),
  );
  fireEvent.click(preview);
  expect(await screen.findByRole("alert")).toHaveTextContent(/Step 2.*Check.*Lee.*expired/);
  expect(screen.queryByText("Budget")).not.toBeInTheDocument();
  expect(send).toBeDisabled();
  expect(preview).toBeEnabled();
  fireEvent.click(send);
  expect(api.operate).not.toHaveBeenCalled();
  fireEvent.click(preview);
  await waitFor(() => expect(send).toBeEnabled());
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  fireEvent.click(send);
  await waitFor(() =>
    expect(api.operate).toHaveBeenCalledWith(
      "sample",
      expect.objectContaining({
        action: "submit",
        form: "f1",
        kind: "change",
        option: "A",
        reason: "Need more tokens",
        template: "review",
      }),
    ),
  );
  await waitFor(() => expect(target).toHaveValue(""));
});

/** 已成功改选不消耗提额机会。仅有本团队提额权限时提交本次增量，不能沿用改选的选项。公共钩子负责回收。 */
it("keeps the scoped increase available after a successful change and sends only the increment", async () => {
  const s = mountTask(
    "mine",
    {
      rows: [current],
      request_routes: { personal: false, change: ["f1"], increase: ["f1"] },
      tickets: [{ ...ticket, mine: true, kind: "change", state: "applied" }],
    },
    "zh-CN",
    {
      form: issuedForm,
      user: "Ada",
      org: { ...org, grants: [{ action: "quota.request", team_ids: ["dev"] }] },
    },
  );
  fireEvent.click(await screen.findByText(s("newRequest")));
  expect(screen.getByText(s("alreadyChanged"))).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: s("submit") })).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText(s("trigger")), { target: { value: "increase" } });
  const send = screen.getByRole("button", { name: s("submit") });
  fireEvent.change(screen.getByLabelText(s("reason")), { target: { value: "Additional run" } });
  expect(send).toBeDisabled();
  fireEvent.change(screen.getByLabelText(s("delta")), { target: { value: "125" } });
  fireEvent.click(send);
  await waitFor(() => expect(api.operate).toHaveBeenCalledTimes(1));
  expect(api.operate.mock.calls[0][1]).toMatchObject({ action: "submit", form: "f1", kind: "increase", amount: 125 });
  expect(api.operate.mock.calls[0][1]).not.toHaveProperty("option");
});

/** 在途审批、零网关和仅授权其他团队都不得产生新的本人申请。两类界限分开验证，无写入。 */
it.each(["pending", "deadline"] as const)("hides duplicate change actions at the %s boundary", async (boundary) => {
  const waiting = boundary === "pending";
  const s = mountTask(
    "mine",
    {
      request_routes: { personal: false, change: ["f1"] },
      rows: [{ ...current, amount: waiting ? 0 : 500 }],
      tickets: waiting ? [{ ...ticket, mine: true, kind: "change" }] : [],
    },
    "en",
    {
      form: { ...issuedForm, change_until: waiting ? end : start },
      user: "Ada",
      org: { ...org, grants: [{ action: "quota.request", team_ids: [waiting ? "dev" : "ops"] }] },
    },
  );
  if (waiting) {
    fireEvent.click(await screen.findByText(s("newRequest")));
    expect(screen.getByText(s("hasPending"))).toBeInTheDocument();
  } else {
    await screen.findByText(s("result"));
    expect(screen.queryByText(s("newRequest"))).not.toBeInTheDocument();
  }
  expect(screen.queryByRole("button", { name: s("submit") })).not.toBeInTheDocument();
  expect(screen.queryByRole("option", { name: s("increase") })).not.toBeInTheDocument();
  expect(api.operate).not.toHaveBeenCalled();
});

/** 不同审批身份分别验证拒绝、撤回和失效恢复。未提供理由时按钮不可用，提交必须保留票据版本和用户原因。 */
it.each(["reject", "withdraw", "resume"] as const)(
  "sends a versioned %s only with an explicit reason",
  async (action) => {
    const mine = action === "withdraw";
    const t = {
      ...ticket,
      mine,
      can_vote: action === "reject",
      can_manage: action === "resume",
      state: action === "resume" ? "failed" : "pending",
    };
    const s = mountTask("approvals", { tickets: [t] }, "en");
    const reason = await screen.findByLabelText(s("reason"));
    const btn = screen.getByText(s(action));
    expect(btn).toBeDisabled();
    fireEvent.change(reason, { target: { value: "Business reason" } });
    fireEvent.click(btn);
    await waitFor(() =>
      expect(api.operate).toHaveBeenCalledWith(
        "sample",
        expect.objectContaining({ action, id: t.id, version: t.revision, reason: "Business reason" }),
      ),
    );
  },
);

/** 批次审批通过与实际到账是两种结果。验证带部分失败、过期和多个回执的批次只展示结果及历史，不再提供决策按钮。 */
it("distinguishes batch approval from the separate execution results and past votes", async () => {
  const s = mountTask("approvals", {
    tickets: [
      {
        ...ticket,
        kind: "batch",
        state: "approved",
        mine: true,
        can_vote: false,
        execution: { applied: 1, scheduled: 0, failed: 1, expired: 1, batches: ["batch-one", "batch-two"] },
        payload: {
          ...ticket.payload,
          title: "Engineering grants",
          size: 3,
          votes: [{ step: 0, action: "approve", reason: "Checked budget", by: "Lee", at: start }],
        },
      },
    ],
  });
  expect(await screen.findByText(s("decisionPassed"))).toBeInTheDocument();
  expect(screen.getByText(/Engineering grants/)).toBeInTheDocument();
  expect(screen.getByText(/batch-on/)).toBeInTheDocument();
  expect(screen.getByText(/batch-tw/)).toBeInTheDocument();
  expect(screen.getByText(/Checked budget/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: s("approve") })).not.toBeInTheDocument();
  expect(api.operate).not.toHaveBeenCalled();
});

/** 两个手动周期并存时不预选期次。先选方案、再手填日期和改选截止时间，绑定只修改草稿且按北京时间传递。 */
it("requires an explicit manual period before binding a plan with a Beijing change deadline", async () => {
  const a = { start: "2030-01-01T00:00:00Z", end: "2030-02-01T00:00:00Z" };
  const b = { start: a.end, end: "2030-03-01T00:00:00Z" };
  const s = mountTask(
    "collection",
    {
      windows: [a, b],
      templates: [
        { id: "t", name: "Dev", kind: "plan", version: 3, spec: { default: "B", options: issuedForm.options } },
      ],
    },
    "en",
    {
      permissions: ["cycle.confirm"],
      form: { ...issuedForm, status: "draft", linked: false, permissions: ["cycle.confirm"] },
    },
  );
  fireEvent.click(await screen.findByText(s("addBinding")));
  const bind = await screen.findByRole("button", { name: s("bind") });
  fireEvent.change(screen.getByLabelText(s("plan")), { target: { value: "t" } });
  expect(bind).toBeDisabled();
  fireEvent.change(screen.getByLabelText(s("credits.dateIssue")), { target: { value: "2030-02-01T08:00" } });
  fireEvent.change(screen.getByLabelText(s("credits.dateEnd")), { target: { value: "2030-03-01T08:00" } });
  fireEvent.change(screen.getByLabelText(s("until")), { target: { value: "2030-02-20T18:00" } });
  expect(screen.getByText(/Receipt required/)).toBeInTheDocument();
  fireEvent.click(bind);
  await waitFor(() => expect(api.operate).toHaveBeenCalledTimes(1));
  const command = api.operate.mock.calls[0][1];
  expect(command).toMatchObject({
    action: "bind",
    form: "f1",
    direct_window: true,
    start: new Date(b.start).toISOString(),
    end: new Date(b.end).toISOString(),
    template: "t",
    version: 4,
  });
  expect(new Date(command.until).toISOString()).toBe("2030-02-20T10:00:00.000Z");
});

/** 同时挂载自动表的待发、预算失败、成功回执，校验中英文来源与状态。无手工发放入口或写入，组件卸载清缓存。 */
it.each(["en", "zh-CN"] as const)(
  "shows scheduled and retrying automatic credit without manual controls in %s",
  async (locale) => {
    const row = { ...baseRow, automatic: true, state: "scheduled" };
    const failed = { ...row, user: "Lee", name: "Lee", state: "failed" };
    const done = { ...row, user: "Sam", name: "Sam", state: "applied" };
    const s = mountTask(
      "records",
      {
        rows: [row, failed, done],
        history: [failed, done].map((r) => ({
          ...r,
          batch: "system-1",
          actor: "system",
          reason: "default",
          updated_at: start,
          created_at: start,
          detail: "budget_cycle_allocation",
        })),
      },
      locale,
    );
    expect(await screen.findByText(s("scheduled"))).toBeInTheDocument();
    expect(screen.getByText(s("autoBlocked"))).toBeInTheDocument();
    expect(screen.getByText(s("whyBudget"))).toBeInTheDocument();
    expect(screen.getAllByText(s("unfilled"))).toHaveLength(2);
    expect(screen.queryByRole("button", { name: s("preflight") })).not.toBeInTheDocument();
    expect(api.operate).not.toHaveBeenCalled();
  },
);

/** 历史表中存在成功、失败、审批失败和收集中记录。验证翻页、团队、方案、原因、状态各自清除勾选，失败重试只传当前可重试的记录。 */
it("retries only the matching failed rows after paging and narrowing the filters", async () => {
  const failed = { ...baseRow, state: "failed", detail: "member", whole: false };
  const rows = [
    failed,
    { ...failed, token: "review", user: "Lee", name: "Lee", batch_review: "failed" },
    {
      ...failed,
      token: "other",
      user: "Bo",
      name: "Bo",
      choice: "Gateway A",
      option: "A",
      team: "ops",
      team_name: "Operations",
      detail: "period",
    },
    { ...failed, token: "reply", user: "Mo", name: "Mo", state: "collecting", detail: "", source: "unfilled" },
    ...Array.from({ length: 23 }, (_, i) => ({
      ...baseRow,
      whole: false,
      state: "applied",
      granted: true,
      limit: 700,
      name: "Agent " + i,
      user: "agent-" + i,
      token: "ok-" + i,
    })),
  ];
  const s = mountTask("grants", { rows }, "en");
  fireEvent.click(await screen.findByRole("button", { name: s("next") }));
  expect(screen.getByText("Agent 22")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: s("back") }));
  fireEvent.click(screen.getByText(s("blockedGroup")));
  expect(screen.queryByText("Agent 0")).not.toBeInTheDocument();
  fireEvent.click(screen.getByLabelText(s("pickAll")));
  expect(screen.getByLabelText(s("pick", { person: "Bo" }))).toBeChecked();
  fireEvent.change(screen.getByLabelText(s("team")), { target: { value: "dev" } });
  expect(screen.getByLabelText(s("pickAll"))).not.toBeChecked();
  fireEvent.change(screen.getByLabelText(s("optionScope")), { target: { value: "B" } });
  fireEvent.change(screen.getByLabelText(s("byDetail")), { target: { value: "member" } });
  expect(screen.queryByText("Bo")).not.toBeInTheDocument();
  expect(screen.queryByLabelText(s("pick", { person: "Lee" }))).not.toBeInTheDocument();
  fireEvent.click(screen.getByLabelText(s("pickAll")));
  const retry = screen.getByRole("button", { name: s("retry") });
  expect(retry).toBeDisabled();
  fireEvent.change(screen.getByLabelText(s("reason")), { target: { value: "Access restored" } });
  fireEvent.click(retry);
  await waitFor(() =>
    expect(api.operate).toHaveBeenCalledWith(
      "sample",
      expect.objectContaining({ action: "retry", tokens: ["one"], reason: "Access restored" }),
    ),
  );
  await waitFor(() => expect(screen.getByLabelText(s("pickAll"))).not.toBeChecked());
});

/** 过往已绑定的草稿改到下个时间段，需要保留模板和表单版本。手动填写的新时间不得直接改写表单。用内存样本，卸载后清理。 */
it("moves a linked draft to the explicitly chosen window without publishing", async () => {
  const next = { start: "2099-01-01T00:00:00Z", end: "2099-02-01T00:00:00Z" };
  const s = mountTask(
    "collection",
    {
      windows: [{ start, end }, next],
      templates: [{ id: "tpl", name: "Standard", kind: "plan", version: 1, spec: { options: issuedForm.options } }],
    },
    "en",
    {
      permissions: ["cycle.confirm"],
      form: { ...issuedForm, status: "draft", permissions: ["cycle.confirm"], template_id: "tpl" },
    },
  );
  fireEvent.click(await screen.findByText(s("changeBinding")));
  fireEvent.change(await screen.findByLabelText(s("credits.dateIssue")), { target: { value: "2099-01-01T08:00" } });
  fireEvent.change(screen.getByLabelText(s("credits.dateEnd")), { target: { value: "2099-02-01T08:00" } });
  expect(api.operate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: s("relinkDates") }));
  await waitFor(() =>
    expect(api.operate).toHaveBeenCalledWith(
      "sample",
      expect.objectContaining({
        action: "bind",
        version: 4,
        template: "tpl",
        form: "f1",
        direct_window: true,
        start: new Date(next.start).toISOString(),
        until: null,
      }),
    ),
  );
});

/** 大名单翻页和按补录来源导出。核实筛选导出只传可见用户，切到全部再搜索应还原安全范围。仅模拟文件下载，公共钩子清理。 */
it("resets the full export preference on every roster change and never sends hidden employees by default", async () => {
  const rows = Array.from({ length: 27 }, (_, i) => ({
    ...baseRow,
    token: "token-" + i,
    name: "Worker " + i,
    user: "u-" + i,
    source: i === 0 ? "supplement" : "self",
    granted: i > 0,
    state: i === 0 ? "waiting" : "applied",
    limit: i === 1 ? 700 : undefined,
  }));
  api.entries.mockResolvedValue({
    entries: rows.map((r, i) => ({
      form_id: r.form,
      user_id: r.user,
      team_name: r.team_name,
      team_id: r.team,
      name: r.name,
      email: r.user + "@example.invalid",
      source: r.source,
      option_id: i === 1 ? "A" : "B",
      effective_option_id: i === 1 ? "A" : "B",
      revision: 3,
      updated_at: start,
      original_option: i === 0 ? "C" : undefined,
      can_supplement: i === 0,
    })),
  });
  const go = vi.fn();
  api.fetch.mockResolvedValue({ name: "Test.xlsx" });
  const s = mountTask("collection", { rows }, "en", {
    form: issuedForm,
    permissions: ["entry.read", "entry.supplement", "entry.export", "usage.export"],
    closed: true,
    go,
  });
  fireEvent.click(await screen.findByRole("button", { name: s("next") }));
  expect(screen.getByText("Worker 26")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: s("back") }));
  fireEvent.click(screen.getByRole("button", { name: new RegExp(s("supplemented")) }));
  expect(screen.queryByText("Worker 1")).not.toBeInTheDocument();
  const choices = screen.getByRole("button", { name: translate("en", "monthlyForms.exportChoices") });
  fireEvent.click(choices);
  await waitFor(() =>
    expect(api.fetch).toHaveBeenCalledWith("sample", "f1", "choices", { locale: "en", members: ["u-0"] }),
  );
  await waitFor(() => expect(api.download).toHaveBeenCalledOnce());
  const subset = s("exportSubset", { n: 1 });
  fireEvent.change(screen.getByLabelText(subset), { target: { value: "all" } });
  fireEvent.click(screen.getByRole("button", { name: translate("en", "monthlyForms.exportUsage") }));
  await waitFor(() => expect(api.fetch).toHaveBeenLastCalledWith("sample", "f1", "usage", "en"));
  await waitFor(() => expect(api.download).toHaveBeenCalledTimes(2));
  const search = screen.getByLabelText(s("entrySearch"));
  fireEvent.change(search, { target: { value: "Worker 0" } });
  expect(screen.getByLabelText(subset)).toHaveValue("scope");
  fireEvent.click(screen.getByRole("button", { name: new RegExp(s("openCheck")) }));
  expect(go).toHaveBeenCalledWith("dev");
  fireEvent.change(search, { target: { value: "missing" } });
  expect(screen.queryByRole("button", { name: translate("en", "monthlyForms.exportChoices") })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: s("clearRoster") }));
  expect(search).toHaveValue("");
  fireEvent.click(screen.getByRole("button", { name: s("refreshRoster") }));
  await waitFor(() => expect(api.entries).toHaveBeenCalledTimes(2));
  expect(api.operate).not.toHaveBeenCalled();
});

/** 截止后仅有补录权的 HR 不得用同一选择覆盖原记录。改选必须携带原修订号，核对后只改答卷，未触发发放命令。 */
it("corrects a closed response with a revision and mandatory note but never issues funds", async () => {
  api.entries.mockResolvedValue({
    entries: [
      {
        form_id: "f1",
        user_id: "Ada",
        team_name: "Engineering",
        team_id: "dev",
        name: "Ada",
        email: "ada@example.invalid",
        source: "self",
        option_id: "B",
        effective_option_id: "B",
        revision: 4,
        updated_at: start,
        can_supplement: true,
      },
    ],
  });
  api.supplement.mockResolvedValue({});
  const s = mountTask("collection", { rows: [baseRow] }, "en", {
    form: issuedForm,
    permissions: ["entry.read", "entry.supplement"],
    closed: true,
  });
  fireEvent.click(await screen.findByRole("button", { name: s("editEntry") }));
  const modal = within(screen.getByRole("dialog"));
  const save = modal.getByRole("button", { name: s("editEntry") });
  expect(save).toBeDisabled();
  fireEvent.change(modal.getByLabelText(s("afterChoice")), { target: { value: "A" } });
  fireEvent.click(save);
  expect(api.supplement).not.toHaveBeenCalled();
  fireEvent.change(modal.getByLabelText(translate("en", "monthlyForms.reason")), {
    target: { value: " Correct survey " },
  });
  fireEvent.click(save);
  await waitFor(() =>
    expect(api.supplement).toHaveBeenCalledWith(
      "sample",
      "f1",
      "Ada",
      expect.objectContaining({ option_id: "A", reason: "Correct survey", revision: 4 }),
    ),
  );
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(api.operate).not.toHaveBeenCalled();
});

/** 独立问卷截止后只保留答卷与补录，包含旧审批标记时也不再送审。组件内存由公共钩子清理。 */
it("shows survey responses without archive approvals or credit controls", async () => {
  const row = { ...baseRow, linked: false, approval: true, confirm: false, state: "warning" };
  const s = mountTask(
    "collection",
    { rows: [row, { ...row, name: "Lee", user: "Lee", token: "other", option: "", source: "unfilled" }] },
    "en",
    {
      form: { ...issuedForm, linked: false, default_option_id: "" },
      closed: true,
      permissions: ["entry.verify"],
    },
  );
  fireEvent.change(await screen.findByLabelText(s("entrySearch")), { target: { value: "Ada" } });
  expect(screen.queryByRole("button", { name: s("archive") })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: s("preflight") })).not.toBeInTheDocument();
  expect(api.operate).not.toHaveBeenCalled();
});

/** 验证成功回执准确指出操作对象，缺失类型及个人审批不误报为团队上限已变动。纯函数无需清理。 */
it("separates request receipts from completed configuration changes", () => {
  expect(operationNotice({ action: "template", kind: "audience" })).toBe("audienceSaved");
  expect(operationNotice({ action: "template", kind: "plan" })).toBe("groupSaved");
  expect(operationNotice({ action: "template", kind: "flow" })).toBe("flowSaved");
  expect(operationNotice({ action: "remove_template" })).toBe("presetDeleted");
  expect(operationNotice({ action: "submit", kind: "department" })).toBe("teamSubmitted");
  expect(operationNotice({ action: "pool_policy" })).toBe("ceilingSaved");
  expect(operationNotice({ action: "submit", kind: "increase" })).toBe("credits.requestDone");
  expect(operationNotice({ action: "grant" })).toBe("credits.assigned");
  expect(operationNotice({ action: "enable_monthly" })).toBe("credits.activated");
  expect(operationNotice({})).toBe("saved");
});

/** 只有团队申请权时，检查可发起和暂停两种入口，禁止看到金额或请求趋势。只替换网络响应，统一卸载工作区。 */
it("offers increases without querying team balances or trends", async () => {
  const s = mountTask(
    "pools",
    {
      request_routes: { personal: false, department: ["dev", "ops"] },
      pool_requests: [
        { team: "dev", name: "Engineering", request_block: "" },
        { team: "ops", name: "Operations", request_block: "inactive" },
      ],
    },
    "en",
    {
      org: { ...org, permissions: ["pool.request"], grants: [{ action: "pool.request", team_ids: [] }] },
    },
  );
  const choose = await screen.findByRole("combobox", { name: s("team") });
  expect(screen.getByText(s("requestOnly"))).toBeVisible();
  const request = screen.getByRole("button", { name: s("requestTeam") });
  expect(request).toBeEnabled();
  expect(screen.queryByText(s("trend_available"))).not.toBeInTheDocument();
  fireEvent.change(choose, { target: { value: "ops" } });
  // 切换团队会卸载旧对话框，以免误用上一团队的金额或备注。重新查找当前按钮。
  expect(screen.getByRole("button", { name: s("requestTeam") })).toBeDisabled();
  expect(screen.getByText(s("raiseNoPlan"))).toBeVisible();
  expect(api.poolHistory).not.toHaveBeenCalled();
});

/** 空周期内只有固定配置，未生效不得标作可分配金额。空历史不显示趋势图，测试结束后清理查询。 */
it("keeps a future ceiling distinct from spendable balance", async () => {
  api.poolHistory.mockResolvedValue({ trend: [] });
  const s = mountTask(
    "pools",
    {
      pools: [
        {
          team: "dev",
          name: "Engineering",
          mode: "fixed",
          active: false,
          count: 0,
          assigned: 0,
          available: 300,
          fixed: 300,
          base: 300,
          extra: 0,
          end,
        },
      ],
    },
    "zh-CN",
  );
  expect(await screen.findByText(s("fixedPending", { n: "$300" }))).toBeVisible();
  expect(screen.queryByText(s("trend_available"))).not.toBeInTheDocument();
  await waitFor(() => expect(screen.queryByText(s("poolTrend"))).not.toBeInTheDocument());
});

/** 模拟平台本人尚未轮到的单据。双语下需独立选择决定、填写理由，撤销弹窗不可写入，确认只发送原版本。统一卸载并清空请求替身。 */
it.each(["zh-CN", "en"] as const)(
  "confirms a platform override independently of a regular vote in %s",
  async (locale) => {
    const t = {
      ...ticket,
      can_vote: false,
      can_override: true,
      can_manage: true,
      mine: true,
      payload: { ...ticket.payload, monthly: true },
    };
    const s = mountTask("approvals", { tickets: [t] }, locale);
    const open = await screen.findByRole("button", { name: s("override") });
    expect(screen.queryByRole("button", { name: s("approve") })).not.toBeInTheDocument();
    fireEvent.click(open);
    const box = within(await screen.findByRole("dialog", { name: s("override") }));
    expect(box.getByText(s("overrideOwn"))).toBeVisible();
    fireEvent.click(box.getByRole("button", { name: s("overrideDeny") }));
    expect(box.getByRole("button", { name: s("overrideStop") })).toBeDisabled();
    fireEvent.click(box.getByRole("button", { name: s("credits.cancel") }));
    expect(api.operate).not.toHaveBeenCalled();
    fireEvent.click(open);
    const again = within(await screen.findByRole("dialog", { name: s("override") }));
    fireEvent.click(again.getByRole("button", { name: s("overridePass") }));
    const confirm = again.getByRole("button", { name: s("overrideConfirm") });
    fireEvent.change(again.getByLabelText(s("overrideReason")), { target: { value: "  " } });
    expect(confirm).toBeDisabled();
    fireEvent.change(again.getByLabelText(s("overrideReason")), { target: { value: "Urgent 紧急" } });
    fireEvent.click(confirm);
    await waitFor(() => expect(api.operate).toHaveBeenCalledTimes(1));
    expect(api.operate.mock.calls[0][1]).toMatchObject({
      action: "override_approve",
      id: t.id,
      version: t.revision,
      reason: "Urgent 紧急",
    });
    expect(api.operate.mock.calls[0][1]).not.toHaveProperty("amount");
  },
);

/** 对照平台否决历史与普通待办，验证经办人、跳过的后续步骤和无审批权用户的按钮隔离。用例不写外部数据。 */
it("keeps override history visible without granting special actions", async () => {
  const t = {
    ...ticket,
    can_vote: false,
    state: "rejected",
    payload: {
      ...ticket.payload,
      monthly: true,
      steps: [...ticket.payload.steps!, { ...ticket.payload.steps![0], name: "Budget" }],
      votes: [
        { step: 0, by: "admin", operator: "Platform test", action: "override_reject", reason: "理由 A", at: start },
      ],
    },
  };
  const s = mountTask("approvals", {
    tickets: [t, { ...ticket, id: "regular", payload: { ...ticket.payload, monthly: true } }],
  });
  fireEvent.click(await screen.findByRole("button", { name: s("total") }));
  expect(screen.queryByRole("button", { name: s("override") })).not.toBeInTheDocument();
  expect(screen.getByText("Platform test")).toBeInTheDocument();
  expect(screen.getByText(s("overrideSkip"))).toBeInTheDocument();
  expect(screen.getByText("理由 A")).toBeInTheDocument();
  expect(operationNotice({ action: "override_reject" })).toBe("overrideSubmitted");
  expect(api.operate).not.toHaveBeenCalled();
});

/** 同时能审批和特批时，修改部分金额后不能用原金额特批。恢复后再次出现入口，整个过程不写入，公共钩子卸载。 */
it("keeps draft partial amounts out of final platform decisions", async () => {
  const s = mountTask(
    "approvals",
    { tickets: [{ ...ticket, can_override: true, payload: { ...ticket.payload, monthly: true } }] },
    "zh-CN",
  );
  const amount = await screen.findByLabelText(s("partial"));
  expect(screen.getByRole("button", { name: s("override") })).toBeVisible();
  fireEvent.change(amount, { target: { value: "60" } });
  expect(screen.queryByRole("button", { name: s("override") })).not.toBeInTheDocument();
  expect(screen.getByText(s("overridePartial"))).toBeVisible();
  fireEvent.change(amount, { target: { value: "" } });
  expect(screen.getByRole("button", { name: s("override") })).toBeVisible();
  expect(api.operate).not.toHaveBeenCalled();
});

/** 平台管理员在混合列表查看在审改选单。双语核对筛选、会签人数与特批快照，
 * 取消后恢复历史且不提交任何操作。每例由公共钩子销毁查询缓存和界面。 */
it.each(["zh-CN", "en"] as const)("filters pending changes and previews their override in %s", async (locale) => {
  const pending = {
    ...ticket,
    kind: "change",
    can_vote: false,
    can_override: true,
    before_plan: "Gateway B",
    after_plan: "Gateway C",
    payload: {
      ...ticket.payload,
      title: "AI tools",
      monthly: true,
      delta: -500,
      accepted: -500,
      steps: [{ ...ticket.payload.steps![0], mode: "all" as const, reviewers: ["Lee", "Jo"] }],
    },
  };
  const history = {
    ...ticket,
    id: "old",
    can_vote: false,
    state: "transferred",
    payload: { ...ticket.payload, applicant: "Previous member" },
  };
  const s = mountTask("approvals", { tickets: [history, pending] }, locale);
  fireEvent.click(await screen.findByRole("button", { name: s("total") }));
  const filter = screen.getByLabelText(s("allPending"));
  expect(screen.getByText(/Previous member/)).toBeInTheDocument();
  fireEvent.click(filter);
  expect(screen.queryByText(/Previous member/)).not.toBeInTheDocument();
  expect(screen.getByText(s("votedCount", { n: 0, total: 2 }))).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: s("override") }));
  const dialog = within(await screen.findByRole("dialog", { name: s("override") }));
  expect(dialog.getByText("Gateway B → Gateway C")).toBeVisible();
  fireEvent.click(dialog.getByRole("button", { name: s("credits.cancel") }));
  fireEvent.click(filter);
  expect(screen.getByText(/Previous member/)).toBeInTheDocument();
  expect(api.operate).not.toHaveBeenCalled();
});

/** 复现旧表只有个人结转、未消费时按 $0 改选。无匹配流程时不展示入口；有流程时检查零额度预览可用。
 * 仅使用临时查询缓存，不提交审批。每例由公共钩子销毁页面与缓存。 */
it.each([false, true])("checks the carried form against actual credit and matched route (%s)", async (enabled) => {
  const s = mountTask(
    "mine",
    {
      rows: [{ ...current, amount: 1000, option: "A", own: { total: 1000, spend: 0 } }],
      wallet: {
        month: "2026-12",
        team: "dev",
        requestable: 0,
        available: 1000,
        spent: 0,
        admin: false,
        system: false,
        ends: end,
        mine: [],
      },
      request_routes: { personal: false, change: [enabled ? "f1" : "other"] },
    },
    "zh-CN",
    {
      user: "Ada",
      form: { ...issuedForm, options: issuedForm.options.map((o) => ({ ...o, pool_usd: o.id === "C" ? 0 : 1500 })) },
    },
  );
  await screen.findByText(issuedForm.title);
  if (!enabled) {
    expect(screen.queryByText(s("credits.confirmChange"))).not.toBeInTheDocument();
    return;
  }
  fireEvent.click(screen.getByText(s("credits.confirmChange")));
  fireEvent.click(screen.getByRole("radio", { name: /No gateway/ }));
  expect(screen.getByRole("button", { name: s("flowPreview") })).toBeEnabled();
  expect(screen.queryByText(/还差/)).not.toBeInTheDocument();
  expect(api.operate).not.toHaveBeenCalled();
});

/** 在内存中用六份本人可审批的申请验证每页上限、翻页、切换标签回首页和消息定位，结束由公共钩子清空查询。 */
it.each(["zh-CN","en"] as const)("paginates scoped approvals and resets on tab changes in %s", async (locale) => {
  const tickets = Array.from({length:6},(_,i)=>({...ticket,id:String(i),mine:i===0,payload:{...ticket.payload,applicant:"Reviewer "+i}}));
  const s=mountTask("approvals",{tickets},locale,{requestID:"5"});
  const next=await screen.findByRole("button",{name:s("nextPage")});
  expect(screen.getByText("Reviewer 5")).toBeVisible();
  expect(screen.queryByText("Reviewer 4")).not.toBeInTheDocument();
  fireEvent.click(next);
  expect(next).toBeDisabled();
  expect(screen.getByText("Reviewer 4")).toBeVisible();
  fireEvent.click(screen.getByRole("button",{name:s("mine")}));
  expect(screen.getByText("Reviewer 0")).toBeVisible();
  expect(screen.queryByRole("button",{name:s("nextPage")})).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button",{name:s("vote")}));
  expect(screen.getByRole("button",{name:s("previousPage")})).toBeDisabled();
});
