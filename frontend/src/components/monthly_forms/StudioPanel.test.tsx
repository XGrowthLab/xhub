import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
import { translate, type Locale } from "@/i18n/translate";
import StudioPanel from "./StudioPanel";
import type { Dispatch, Ticket, Workspace } from "./studio";
import type { MonthlyOrganization } from "./types";

const api = vi.hoisted(() => ({ studio: vi.fn(), operate: vi.fn(), poolHistory: vi.fn() }));
vi.mock("@/lib/http/monthlyForms", () => ({ monthlyAPI: api }));

const start = "2020-01-01T00:00:00Z",
  end = "2099-01-01T00:00:00Z";
const org: MonthlyOrganization = {
  id: "org",
  name: "Example",
  permissions: ["cycle.confirm", "entry.read", "quota.review", "workflow.manage", "pool.read"],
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
  copied: false,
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
        cc: ["Jo"],
        notify: "enter",
        threshold: 0,
        reimbursement: false,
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
) {
  const data: Workspace = { rows: [], templates: [], links: [], tickets: [], history: [], pools: [], ...changes };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(client);
  api.studio.mockResolvedValue(data);
  api.operate.mockResolvedValue({ id: "receipt-2" });
  render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale={locale}>
        <StudioPanel accessToken="sample" org={org} mode={mode} />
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

/** 提额待审项必须填写原因且金额不超过申请，部分批准带上实际金额和版本。对同一收件箱切到抄送后不再允许表决。 */
it("limits the first approval to the requested increase and keeps copied summaries read-only", async () => {
  const copied = {
    ...ticket,
    id: "cc",
    copied: true,
    can_vote: false,
    payload: { ...ticket.payload, steps: undefined },
  };
  const s = mountTask("approvals", { tickets: [ticket, copied] }, "zh-CN");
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
  const cc = screen.getByRole("button", { name: s("cc") });
  await waitFor(() => expect(cc).toBeEnabled());
  fireEvent.click(cc);
  expect(screen.queryByRole("button", { name: s("approve") })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: s("reject") })).not.toBeInTheDocument();
});

/** 发放记录含失败、补发和个人提额。检查按类型和表单筛选不修改历史、不把抄送当成新的提额。 */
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

/** 一个审批人不能完成会签。补全第二人和办结抄送后，验证模板提交的三类数据各自独立，不产生审批实例。 */
it("requires a second signer and an explicit recipient before saving a countersignature", async () => {
  const s = mountTask("flow", {});
  fireEvent.click(await screen.findByRole("button", { name: s("newflow") }));
  const save = screen.getByRole("button", { name: s("saveConfig") });
  fireEvent.change(screen.getByLabelText(s("name")), { target: { value: "Release checks" } });
  fireEvent.change(screen.getByLabelText(s("node")), { target: { value: "Finance review" } });
  fireEvent.change(screen.getByLabelText(s("mode")), { target: { value: "all" } });
  const group = within(screen.getByRole("group", { name: s("reviewers") }));
  fireEvent.click(group.getByRole("checkbox", { name: /Lee/ }));
  expect(save).toBeDisabled();
  fireEvent.click(group.getByRole("checkbox", { name: /Jo/ }));
  expect(save).toBeEnabled();
  fireEvent.change(screen.getByLabelText(s("notify")), { target: { value: "finish" } });
  expect(save).toBeDisabled();
  fireEvent.click(within(screen.getByRole("group", { name: s("cc") })).getByRole("checkbox", { name: /Ada/ }));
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
              cc: ["Ada"],
              notify: "finish",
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
