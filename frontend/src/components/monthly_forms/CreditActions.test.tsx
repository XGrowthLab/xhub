import { afterEach, expect, it, vi } from "vitest";
import { render, screen, within, fireEvent, cleanup, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@/i18n";
import { translate, type Locale } from "@/i18n/translate";
import { ApiError } from "@/lib/http/client";
import { MonthDates, IssueDates, CreditMonth } from "./CreditMonth";
import { TemplateLibrary } from "./TemplateLibrary";
import { SourceList, TeamWallet, PersonalWallet, OrganizationSummary } from "./MonthlyWallet";
import { ActivateWallet, IssueCredits, RaiseRequest, ReviewPath, type WalletOps } from "./CreditActions";
import type { CreditLine } from "./credit";
import { GrantEstimate, GrantSwitches, GrantTiming } from "./PlanTerms";
import { TeamPlanBalances } from "./TeamPlanBalances";
import type { MonthlyForm } from "./types";
import { MyPlan } from "./MyPlan";
import { SubmissionTasks } from "./SubmissionTasks";
import { groupRoleGrants } from "./MonthlyRoles";

const api = vi.hoisted(() => ({ preview: vi.fn() }));
vi.mock("@/lib/http/monthlyForms", () => ({ monthlyAPI: api }));
const clients = new Set<QueryClient>();
const starts = "2026-12-31T16:00:00Z",
  ends = "2027-01-31T16:00:00Z";
const line: CreditLine = {
  id: "id",
  name: "小周",
  team: "team",
  team_name: "研发",
  member: "member",
  amount: 80,
  personal: 80,
  spent: 15,
  starts,
  ends,
  kind: "direct",
  funding: "new",
  state: "applied",
};
const route = {
  id: "flow",
  flow_name: "项目审批",
  path: [{ name: "Leader", mode: "single", reviewers: 1, approver_names: ["Alex"], self: true }],
};

/** 创建已授权的组织和两团队快照，返回独立操作对象。预览只读，提交由测试决定成败，不改数据库。 */
function fixture(): WalletOps {
  const wallet: WalletOps["wallet"] = {
    month: "2027-01",
    ends,
    team: "team",
    team_name: "研发",
    admin: true,
    system: true,
    requestable: 20,
    available: 65,
    spent: 15,
    totals: [{ month: "2027-01", added: 100, scheduled: 0 }],
    mine: [line],
    records: [line],
    recipients: [{ id: "member", name: "小周", team_id: "team" }],
  };
  const org: WalletOps["org"] = {
    id: "org",
    name: "Organization",
    monthly_credits: true,
    teams: [
      { id: "team", name: "研发" },
      { id: "ops", name: "运营" },
    ],
    can_manage_roles: true,
    permissions: ["pool.allocate", "pool.read", "cycle.read", "pool.request"],
  };
  org.grants = org.permissions.map((action) => ({ action, team_ids: [] }));
  const data: WalletOps["data"] = {
    wallet,
    rows: [],
    links: [],
    tickets: [],
    templates: [],
    history: [],
    observedAt: Date.parse(starts),
    pools: org.teams.map((t, i) => ({
      team: t.id,
      name: t.name,
      mode: "monthly",
      count: i ? 0 : 1,
      assigned: i ? 0 : 80,
      base: i ? 0 : 100,
      extra: 0,
      available: i ? 0 : 20,
      used: i ? 0 : 15,
      end: ends,
    })),
  };
  return {
    org,
    wallet,
    data,
    forms: [],
    accessToken: "session",
    refresh: vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockResolvedValue(true),
  };
}

/** 以目标语言挂载给定界面并提供独立查询缓存。返回可访问文案查询器，公共收尾逐例销毁 DOM、语言偏好与缓存。 */
function show(content: React.ReactNode, locale: Locale = "zh-CN") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(client);
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
  render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale={locale}>{content}</I18nProvider>
    </QueryClientProvider>,
  );
  return (key: string) => translate(locale, "monthlyForms.studio.credits." + key);
}
afterEach(() => {
  cleanup();
  clients.forEach((client) => client.clear());
  clients.clear();
  vi.resetAllMocks();
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
});

/** 以年末时间验证中英两种月份快捷按钮、禁止过去月份的提示、同一时刻合并，以及预约发放分列。无外部调用，统一卸载。 */
it.each(["zh-CN", "en"] as const)("shows the actual month dates only once in %s", async (locale) => {
  const pick = vi.fn();
  const f = {
    quota_month: "2027-01",
    opens_at: "2026-12-20T03:00:00Z",
    closes_at: starts,
    period_start: starts,
    period_end: ends,
  };
  const t = show(
    <>
      <CreditMonth current="2026-12" value="2026-11" change={pick} />
      <MonthDates form={f} />
    </>,
    locale,
  );
  expect(screen.getByRole("alert")).toHaveTextContent(t("pastMonth"));
  await userEvent.click(screen.getByRole("button", { name: t("nextMonth") }));
  expect(pick).toHaveBeenCalledWith("2027-01");
  expect(screen.getByText(t("closesAndIssues"))).toBeVisible();
  expect(screen.queryByText(t("dateIssue"))).not.toBeInTheDocument();
  expect(screen.getAllByText(t("dateEnd"))).toHaveLength(1);
});

/** 显示提前填报、下月发放与截止时间的差异，检查直发预约和未启用预警的空分支。仅挂载内存视图，收尾清除。 */
it("separates future dates and shows no false threshold warning", () => {
  const t = show(
    <>
      <MonthDates
        form={{
          quota_month: "2027-01",
          opens_at: "2026-12-01",
          closes_at: "2026-12-11",
          period_start: starts,
          period_end: ends,
        }}
      />
      <IssueDates start={starts} end={ends} />
    </>,
  );
  expect(screen.getByText(t("closesAt"))).toBeVisible();
  expect(screen.getAllByText(t("dateIssue"))).toHaveLength(2);
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
});

/** 按月度角色与归属检查个人页。无可申请字段不显示提额，不会泄露组织/同事，只有自己可以展开历史。公共钩子清理。 */
it("limits the personal card to own balances and supports refresh without a request grant", async () => {
  const ops = fixture();
  delete ops.wallet.requestable;
  const t = show(<PersonalWallet {...ops} />);
  expect(screen.queryByRole("button", { name: t("requestMine") })).not.toBeInTheDocument();
  expect(screen.getByText(t("remaining"))).toBeVisible();
  expect(screen.getByRole("definition", { name: t("remaining") })).toHaveTextContent("$65");
  await userEvent.click(screen.getByText(t("details")));
  expect(screen.getByText(t("adminGrant"))).toBeVisible();
  expect(screen.queryByText("小周")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: t("refresh") }));
  expect(ops.refresh).toHaveBeenCalledOnce();
});

/** 核对中英文可申请额度与申请上限一致。员工填入超额时不查询审批人。真实限额过期导致提交被拒时，保留输入，改小后只带核验过的审批模板。预览模拟由公共钩子清理。 */
it.each(["zh-CN", "en"] as const)("keeps holds private and submits a valid request in %s", async (locale) => {
  const ops = fixture();
  const close = vi.fn();
  vi.mocked(ops.send).mockResolvedValueOnce(false);
  api.preview.mockResolvedValue(route);
  const t = show(<RaiseRequest ops={ops} close={close} />, locale);
  const limit = locale === "zh-CN" ? "可申请额度" : "Available to request";
  expect(screen.getByText(limit)).toBeVisible();
  expect(screen.getByText("$20")).toBeVisible();
  expect(screen.getByText(t("reviewAt"))).toBeVisible();
  expect(screen.getByRole("spinbutton")).toHaveAttribute("max", "20");
  const submit = screen.getByRole("button", { name: t("submit") });
  const input = screen.getByRole("spinbutton");
  fireEvent.change(input, { target: { value: "21" } });
  expect(screen.getByRole("alert")).toHaveTextContent("$1");
  expect(submit).toBeDisabled();
  expect(api.preview).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "20" } });
  expect(await screen.findByText(t("self"))).toBeVisible();
  expect(screen.getByText("Alex")).toBeVisible();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "  用户原文  " } });
  await userEvent.click(submit);
  expect(ops.send).toHaveBeenCalledWith({
    action: "submit",
    team: "team",
    kind: "increase",
    amount: 20,
    reason: "用户原文",
    template: "flow",
  });
  expect(close).not.toHaveBeenCalled();
  expect(screen.getByRole("textbox")).toHaveValue("  用户原文  ");
  await userEvent.click(submit);
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
});

/** 校验零余额参与者不能提交，后台预演无可用审批人时以可理解的提示拦截，未授权审批人不显示姓名，公共钩子回收。 */
it("blocks empty balances and respects redacted reviewers", async () => {
  const ops = fixture();
  ops.wallet.requestable = 0;
  const t = show(
    <>
      <RaiseRequest ops={ops} close={vi.fn()} />
      <ReviewPath route={{ ...route, path: [{ ...route.path[0], approver_names: [] }] }} />
    </>,
  );
  expect(screen.getByText(t("requestable"))).toBeVisible();
  expect(screen.getByText("$0")).toBeVisible();
  expect(screen.getByText(t("noAvailable"))).toBeInTheDocument();
  expect(screen.queryByText("Alex")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: t("submit") })).toBeDisabled();
  expect(api.preview).not.toHaveBeenCalled();
});

/** 团队没有历史额度也能申请。无审批人时不允许提交或误用别的团队的缓存；错误按语言展示，公共钩子清理。 */
it("denies submission without a valid organization review route", async () => {
  const ops = fixture();
  api.preview.mockRejectedValue(
    new ApiError("unavailable", 400, { error: { code: "quota_approval_no_approver", param: "reviewers" } }),
  );
  const t = show(<RaiseRequest ops={ops} close={vi.fn()} teams={ops.data.pools} initial="ops" />);
  expect(screen.queryByText(t("requestable"))).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "50" } });
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "test" } });
  expect(await screen.findByRole("alert")).toHaveTextContent("审批人");
  expect(screen.getByRole("alert")).not.toHaveTextContent("reviewers");
  expect(screen.getByRole("button", { name: t("submit") })).toBeDisabled();
  expect(ops.send).not.toHaveBeenCalled();
});

/** 验证仅有团队分配权的人只能从本团队现有余额发给本人范围内的成员，超额无提交，合法发放不允许延长月份。模拟写入由公共钩子清理。 */
it("restricts a delegated allocator to the assigned team, month and balance", async () => {
  const ops = fixture();
  ops.wallet.admin = ops.wallet.system = false;
  ops.org.grants = [{ action: "pool.allocate", team_ids: ["team"] }];
  const close = vi.fn(),
    t = show(<IssueCredits ops={ops} initial="ops" close={close} />);
  const person = screen.getByRole("combobox", { name: t("member") });
  expect(screen.queryByRole("option", { name: "运营" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: t("nextMonth") })).not.toBeInTheDocument();
  await userEvent.selectOptions(person, "member");
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "临时开发" } });
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "21" } });
  expect(screen.getByRole("alert")).toHaveTextContent("$20");
  const confirm = screen.getByRole("button", { name: t("issueNow") });
  expect(confirm).toBeDisabled();
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "20" } });
  await userEvent.click(confirm);
  expect(ops.send).toHaveBeenCalledWith({
    action: "grant",
    funding: "team",
    team: "team",
    member: "member",
    amount: 20,
    month: "2027-01",
    reason: "临时开发",
  });
  expect(close).toHaveBeenCalledOnce();
});

/** 平台管理员也只能选团队或个人。模拟向个人分配和次月团队预约，验证来源切换、不再预警及清除旧成员。统一卸载，无真实流水。 */
it("skips retired alerts and never carries a member into a scheduled team issuance", async () => {
  const ops = fixture();
  const t = show(<IssueCredits ops={ops} close={vi.fn()} />, "en");
  const target = within(screen.getByRole("group", { name: t("newTarget") }));
  expect(target.getAllByRole("button").map((el) => el.textContent)).toEqual([t("team"), t("person")]);
  expect(screen.queryByRole("combobox", { name: t("funding") })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: t("person") }));
  await userEvent.selectOptions(screen.getByRole("combobox", { name: t("member") }), "member");
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "100" } });
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  const funding = screen.getByRole("combobox", { name: t("funding") });
  expect(
    within(funding)
      .getAllByRole("option")
      .map((el) => el.textContent),
  ).toEqual([t("creditNew"), t("creditTeam")]);
  await userEvent.selectOptions(funding, "team");
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent("$20");
  await userEvent.click(screen.getByRole("button", { name: t("team") }));
  await userEvent.click(screen.getByRole("button", { name: t("nextMonth") }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Review" } });
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: t("queue") }));
  expect(ops.send).toHaveBeenCalledWith(
    expect.objectContaining({ team: "team", member: "", month: "2027-02", funding: "new" }),
  );
});

/** 以两种语言查看两团队，切到单团队核对多方案叠加、通用入账和暂占。消费已计入分配，空团队为零。测试只改内存快照，公共钩子负责卸载。 */
it.each(["zh-CN", "en"] as const)(
  "reads the live total independently of holds, spending and selection in %s",
  async (locale) => {
    const ops = fixture();
    const a = {
      form: "first",
      title: "A",
      start: starts,
      end: ends,
      incoming: 1500,
      assigned: 500,
      held: 300,
      available: 700,
      used: 75,
      unused: 425,
    };
    Object.assign(ops.data.pools[0], {
      base: 3100,
      assigned: 1000,
      used: 150,
      available: 1800,
      unscoped: 100,
      plans: [a, { ...a, title: "B", form: "second", held: 0, available: 1000 }],
    });
    const t = show(<TeamWallet {...ops} />, locale);
    expect(screen.getAllByRole("definition", { name: t("teamTotal") })).toHaveLength(1);
    expect(screen.getByRole("definition", { name: t("teamTotal") })).toHaveTextContent("$3,100");
    const select = screen.getByRole("combobox", { name: t("selectTeam") });
    await userEvent.selectOptions(select, "team");
    expect(
      ["teamTotal", "issued", "available", "spent"].map(
        (key) => screen.getByRole("definition", { name: t(key) }).textContent,
      ),
    ).toEqual(["$3,100.00", "$1,000.00", "$1,800.00", "$150.00"]);
    expect(screen.getByText("$300.00", { selector: "dd span" })).toBeVisible();
    expect(screen.getAllByText(t("planTotal"))).toHaveLength(2);
    await userEvent.selectOptions(select, "ops");
    expect(screen.getByRole("definition", { name: t("teamTotal") })).toHaveTextContent("$0");
    expect(screen.queryByText(t("onHold"))).not.toBeInTheDocument();
    expect(ops.send).not.toHaveBeenCalled();
  },
);

/** 仅用通用入账复现暂占差额，验证无方案时也显示已冻结金额，小数尾差或错位数据不显示负暂占。内存测试由公共钩子卸载。 */
it.each([
  [1600, 860, 540, "$200.00"],
  [0.8, 0.1, 0.7, null],
  [90, 100, 0, null],
] as const)("explains unscoped holds on a team total of %s", (base, assigned, available, expected) => {
  const ops = fixture();
  Object.assign(ops.data.pools[0], { base, assigned, available, unscoped: available, used: 0 });
  const t = show(<TeamWallet {...ops} initialTeam="team" />);
  if (expected) {
    expect(screen.getByText(t("onHold"))).toBeVisible();
    expect(screen.getByText(expected)).toBeVisible();
  } else expect(screen.queryByText(t("onHold"))).not.toBeInTheDocument();
});

/** 模拟发放专员没有团队查账权限，验证仅保留可分配金额，不能从总额或方案明细获取其他数据。内存挂载后统一卸载。 */
it("never shows team totals for allocation-only access", () => {
  const ops = fixture();
  ops.wallet.admin = ops.wallet.system = false;
  ops.org.permissions = ["pool.allocate"];
  ops.org.grants = [{ action: "pool.allocate", team_ids: ["team"] }];
  ops.data.pools = ops.data.pools.slice(0, 1);
  const t = show(<TeamWallet {...ops} />);
  expect(screen.getByText("$20.00")).toBeVisible();
  expect(screen.queryByText(t("teamTotal"))).not.toBeInTheDocument();
  expect(screen.queryByText("$100")).not.toBeInTheDocument();
  expect(screen.queryByText(t("spent"))).not.toBeInTheDocument();
});

/** 对照新旧发放记录。管理员选择全部团队时只展示归属明确的记录，历史组织入账在源数据中仍保留。统一卸载。 */
it("limits all-team history to team-owned issues without mutating old records", async () => {
  const ops = fixture();
  ops.wallet.records = [
    line,
    { ...line, id: "old", member: "", name: "", team: "", team_name: "", title: "Prior deposit" },
  ];
  const t = show(<TeamWallet {...ops} />);
  await userEvent.click(screen.getByRole("button", { name: t("records") }));
  expect(screen.getByText(line.name!)).toBeVisible();
  expect(screen.queryByText("Prior deposit")).not.toBeInTheDocument();
  expect(ops.wallet.records).toHaveLength(2);
});

/** 检查管理员没有可选团队时不会退回到给组织发放，也不在团队页显示组织预警设置。使用空快照，公共钩子回收。 */
it("keeps organization settings and unscoped grants out of team wallets", () => {
  const ops = fixture();
  ops.org.teams = [];
  ops.data.pools = [];
  const t = show(<TeamWallet {...ops} />);
  expect(screen.getByText(t("noPool"))).toBeVisible();
  expect(screen.queryByRole("button", { name: t("direct") })).not.toBeInTheDocument();
  expect(screen.queryByText(t("monthTotal"))).not.toBeInTheDocument();
});

/** 在两种语言的组织信息页检查仅展示本月已生效金额。无权或无数据时不显示，收尾销毁测试树，不产生写入。 */
it.each(["zh-CN", "en"] as const)("keeps a read-only organization total without alert actions in %s", (locale) => {
  const ops = fixture();
  ops.wallet.totals = [
    { month: "2027-01", added: 100, scheduled: 1000 },
    { month: "2027-02", added: 300, scheduled: 0 },
  ];
  const t = show(
    <>
      <OrganizationSummary {...ops} />
      <OrganizationSummary {...ops} wallet={{ ...ops.wallet, admin: false }} />
      <OrganizationSummary {...ops} wallet={{ ...ops.wallet, totals: [] }} />
    </>,
    locale,
  );
  expect(screen.getByText(t("monthTotal"))).toBeVisible();
  expect(screen.getByText("$100")).toBeVisible();
  expect(screen.queryByText("$300")).not.toBeInTheDocument();
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
  expect(ops.send).not.toHaveBeenCalled();
});

/** 显式开户必须二次确认，后端拒绝时说明原因，保留原对话框可取消，不将内部字段带到界面。公共卸载清理。 */
it("requires confirmation and keeps a failed activation open", async () => {
  const ops = fixture();
  ops.error = new ApiError("hold", 409, { error: { code: "credit_migration_busy", param: "in_flight" } });
  vi.mocked(ops.send).mockResolvedValue(false);
  const t = show(<ActivateWallet ops={ops} />);
  await userEvent.click(screen.getByRole("button", { name: t("activate") }));
  const dialog = screen.getByRole("dialog");
  expect(ops.send).not.toHaveBeenCalled();
  expect(within(dialog).getByRole("alert")).not.toHaveTextContent("in_flight");
  await userEvent.click(within(dialog).getByRole("button", { name: t("activate") }));
  expect(ops.send).toHaveBeenCalledWith({ action: "enable_monthly" });
  expect(dialog).toBeVisible();
  await userEvent.click(within(dialog).getByRole("button", { name: t("cancel") }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

/** 仅授予团队查看和明细权限。验证团队筛选、成员搜索、组织预警与动作隔离，发放历史切换不泄露预留明细。无网络调用，公共钩子清理。 */
it("shows scoped member usage and sources without exposing other controls", async () => {
  const ops = fixture();
  ops.wallet.admin = ops.wallet.system = false;
  ops.org.permissions = ["pool.read", "cycle.read"];
  ops.org.grants = ops.org.permissions.map((action) => ({ action, team_ids: ["team", "ops"] }));
  ops.wallet.records = [line, { ...line, id: "other", member: "peer", name: "员工 B", funding: "team" }];
  const t = show(<TeamWallet {...ops} />);
  expect(screen.queryByRole("button", { name: t("direct") })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: t("requestTeam") })).not.toBeInTheDocument();
  await userEvent.selectOptions(screen.getByRole("combobox", { name: t("selectTeam") }), "ops");
  expect(screen.getByText(t("nothingUsed"))).toBeVisible();
  await userEvent.selectOptions(screen.getByRole("combobox", { name: t("selectTeam") }), "team");
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "Nobody" } });
  expect(screen.getByText(t("noMatch"))).toBeVisible();
  fireEvent.change(search, { target: { value: "员工" } });
  expect(screen.queryByText("小周")).not.toBeInTheDocument();
  await userEvent.click(screen.getByText("员工 B"));
  expect(screen.getByText(t("fromTeam"))).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: t("records") }));
  expect(screen.getByText(t("adminGrant"))).toBeVisible();
});

/** 验证历史月份筛选、到账、预约、到期作废和长列表分页。未使用金额与消费分开；没有真实存储，无需额外清理。 */
it("paginates and filters source records without mixing expiration with usage", async () => {
  const lines: CreditLine[] = Array.from({ length: 11 }, (_, i) => ({ ...line, id: String(i), name: "Member " + i }));
  lines.push({
    ...line,
    id: "expired",
    starts: "2026-12-01T05:00Z",
    state: "expired",
    funding: "legacy",
    kind: "legacy",
    personal: 40,
    spent: 9,
  });
  const t = show(<SourceList lines={lines} />);
  expect(screen.getAllByRole("listitem")).toHaveLength(10);
  await userEvent.click(screen.getByRole("button", { name: "下一页" }));
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(screen.getByRole("button", { name: "下一页" })).toBeDisabled();
  await userEvent.selectOptions(screen.getByRole("combobox", { name: t("totalMonths") }), "2026-12");
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  expect(screen.getByText(t("legacy"))).toBeVisible();
  expect(screen.getByText(t("expiredAmount"))).toBeVisible();
  expect(screen.getByText("$31")).toBeVisible();
  expect(screen.getByText("$9")).toBeVisible();
});

/** 财务只有研发的发放明细权，不能借切换组织或团队读取运营数据、团队余额或创建申请。使用页面夹具，结束卸载。 */
it("opens the monthly member report with only a scoped ledger permission", () => {
  const ops = fixture();
  ops.org.permissions = ["cycle.read"];
  ops.org.grants = [{ action: "cycle.read", team_ids: ["team"] }];
  ops.org.can_manage_roles = false;
  ops.wallet.admin = ops.wallet.system = false;
  ops.data.pools = [];
  const t = show(<TeamWallet {...ops} initialTeam="ops" />);
  expect(screen.getByText("小周")).toBeVisible();
  expect(screen.getByRole("heading", { name: /研发/ })).toBeVisible();
  expect(screen.queryByText("运营")).not.toBeInTheDocument();
  expect(screen.queryByText(t("available"))).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: t("requestTeam") })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: t("direct") })).not.toBeInTheDocument();
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
});

/** 迁移前两笔不同日期的余额与本月额度并存时，个人卡应提示仍有可用金额的最早到期日，不包含已耗尽或预约中的记录。测试仅挂载内存组件，公共收尾清理。 */
it("shows the first real expiry of a carried plan alongside monthly credits", async () => {
  const ops = fixture();
  ops.wallet.mine = [
    line,
    { ...line, id: "earlier", kind: "carried", ends: "2027-01-15T16:00:00Z" },
    { ...line, id: "empty", personal: 15, ends: "2027-01-12T16:00:00Z" },
  ];
  const t = show(<PersonalWallet {...ops} />);
  expect(screen.getByRole("definition", { name: t("expiresFirst") })).toHaveTextContent("1月16日");
  await userEvent.click(screen.getByText(t("details")));
  expect(screen.getByText(t("carried"))).toBeVisible();
});

/** 在月度工作区装入一份真实形态的方案和模板。切换两个提额事项后不能按单份方案指定审批人。
 * 只为允许改选的新方案和旧表显示改选覆盖，切换类型清除旧选择，不发送变更。测试只读内存数据，组件和缓存由公共收尾移除。 */
it("offers plan-level routing only for changes in a monthly organization", async () => {
  const ops = fixture();
  ops.forms = [
    { id: "f", title: "设计工具", studio: true, linked: true, month: "2027-04" } as WalletOps["forms"][number],
  ];
  ops.forms.push(
    { ...ops.forms[0], id: "enabled", title: "已允许调整", plan_scoped: true, allow_change: true },
    { ...ops.forms[0], id: "locked", title: "已关闭调整", plan_scoped: true, allow_change: false },
  );
  ops.data.templates = [
    {
      id: "r",
      kind: "flow",
      name: "审批人",
      version: 1,
      spec: { steps: [{ name: "Review", mode: "single", org_admin: true, lead: false, reviewers: [] }] },
    },
  ];
  const t = show(<TemplateLibrary {...ops} kind="flow" />);
  expect(screen.getByText(t("flowMonthly"))).toBeVisible();
  const form = screen.getByRole("combobox", { name: "适用范围" });
  const trigger = screen.getByRole("combobox", { name: "申请类型" });
  expect(within(form).getByRole("option", { name: /已允许调整/ })).toHaveValue("form:enabled");
  expect(within(form).queryByRole("option", { name: /已关闭调整/ })).not.toBeInTheDocument();
  await userEvent.selectOptions(form, "form:f");
  expect(form).toHaveValue("form:f");
  for (const kind of ["increase", "department"]) {
    await userEvent.selectOptions(trigger, kind);
    expect(form).toHaveValue("org");
    expect(within(form).queryByRole("option", { name: /设计工具/ })).not.toBeInTheDocument();
  }
  expect(ops.send).not.toHaveBeenCalled();
});

/** 新建方案的时间、申请开关和发布摘要共用同一组数据。切换语言后原选项、报销说明、用户名称不变，非法日期清楚显示。
 * 入参为语言，操纵受控组件只核对回调参数。每例结束由统一钩子清理 DOM、查询与语言状态。 */
it.each(["zh-CN", "en"] as const)(
  "keeps plan timing, audience and independent switches clear in %s",
  async (locale) => {
    const { org } = fixture();
    const choose = vi.fn(),
      select = vi.fn();
    const form = {
      custom_window: true,
      plan_scoped: true,
      quota_month: "2027-01",
      opens_at: "2026-12-01T01:00:00Z",
      closes_at: starts,
      period_start: starts,
      period_end: ends,
      options: [{ id: "B", label: "例会选项", amount_usd: 500, pool_usd: 1500 }],
      default_option_id: "B",
      allow_zero_increase: true,
      allow_change: false,
      preview: [
        { id: "M", name: "User", email: "user@example.invalid", team_id: "team" },
        { id: "V", name: "Jess", email: "v@example.invalid" },
      ],
    } as MonthlyForm;
    const t = show(
      <>
        <GrantTiming
          dates={{ custom: true, start: "2027-01-02T12:00", end: "" }}
          current="2027-01"
          month="2027-01"
          chooseMonth={vi.fn()}
          choose={choose}
          invalid
        />
        <GrantSwitches
          rules={{ zero: false, change: false }}
          choose={select}
          until=""
          setUntil={vi.fn()}
          invalid={false}
        />
        <GrantEstimate form={form} org={org} />
        <MonthDates form={form} showRules />
      </>,
      locale,
    );
    expect(screen.getByText(t("dateError"))).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: t("wholeMonth") }));
    expect(choose).toHaveBeenCalledWith(expect.objectContaining({ custom: false }));
    const change = screen.getByRole("switch", { name: t("allowChange") }),
      zero = screen.getByRole("switch", { name: t("allowZero") });
    expect(change).not.toBeChecked();
    expect(zero).not.toBeChecked();
    await userEvent.click(zero);
    expect(select).toHaveBeenLastCalledWith({ change: false, zero: true });
    await userEvent.click(change);
    expect(select).toHaveBeenLastCalledWith({ change: true, zero: false });
    expect(screen.getByText(t("enabledRule"))).toBeVisible();
    expect(screen.getByText(t("disabledRule"))).toBeVisible();
    const table = within(screen.getByRole("region", { name: t("estimate") }));
    expect(table.getByRole("alert")).toHaveTextContent("Jess");
    expect(table.getByText("例会选项")).toBeVisible();
    expect(table.getByRole("row", { name: /研发/ })).toHaveTextContent("$500$1,000$1,500");
  },
);

/** 按团队余额展示最早到期和暂占，展开分项后只允许有申请权的特定团队，七份时能加载更多。双语言复用，统一卸载。 */
it.each(["zh-CN", "en"] as const)("ties an expiry reminder to the authorized team and plan in %s", async (locale) => {
  const ask = vi.fn();
  const plans = Array.from({ length: 7 }, (_, i) => ({
    team: i ? "ops" : "team",
    name: i ? "运营" : "研发",
    form: "plan-" + i,
    title: "工具 " + i,
    start: starts,
    end: i ? "2027-03-01T00:00:00Z" : ends,
    incoming: 1500,
    assigned: 500,
    used: 100,
    unused: 400,
    held: 300,
    available: 700,
  }));
  const t = show(
    <TeamPlanBalances plans={plans} now={Date.parse(starts)} common={10} requests={["team"]} onRequest={ask} />,
    locale,
  );
  expect(screen.getByText("$1,400.00")).toBeVisible();
  await userEvent.click(screen.getByText(t("soonest")));
  expect(screen.getByText("$400.00")).toBeVisible();
  expect(screen.getAllByText(t("onHold")).length).toBeGreaterThan(1);
  expect(screen.queryByText("工具 6")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: t("more") }));
  expect(screen.getByText("工具 6")).toBeVisible();
  const request = screen.getByRole("button", { name: /研发.*工具 0/ });
  expect(request).toHaveTextContent(t("raiseThisPlan"));
  await userEvent.click(request);
  expect(ask).toHaveBeenCalledWith(expect.objectContaining({ team: "team", form: "plan-0" }));
  expect(screen.queryByRole("button", { name: /运营/ })).not.toBeInTheDocument();
});

/** 本人申请必须使用选择的余额来源。切换目标清除旧金额，预览和提交均带表单标识，超出第二份额度时不得借用第一份。 */
it("resets the amount and submits a scoped raise only after selecting a source", async () => {
  const ops = fixture();
  ops.wallet.mine = [
    { ...line, kind: "plan", title: "工具", plan_available: 7, form: "grant", plan_scoped: true, can_increase: true },
  ];
  api.preview.mockResolvedValue(route);
  const t = show(<RaiseRequest ops={ops} close={vi.fn()} />);
  const pick = screen.getByRole("combobox", { name: t("planPicker") });
  const amount = screen.getByRole("spinbutton");
  expect(amount).toBeDisabled();
  fireEvent.change(pick, { target: { value: "common" } });
  fireEvent.change(amount, { target: { value: "18" } });
  fireEvent.change(pick, { target: { value: "grant" } });
  expect(amount).toHaveValue(null);
  expect(amount).toHaveAttribute("max", "7");
  fireEvent.change(amount, { target: { value: "18" } });
  expect(screen.getByRole("alert")).toHaveTextContent("$11");
  expect(ops.send).not.toHaveBeenCalled();
  fireEvent.change(amount, { target: { value: "5" } });
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "增加测试额度" } });
  const submit = screen.getByRole("button", { name: t("submit") });
  await waitFor(() => expect(submit).toBeEnabled());
  expect(api.preview).toHaveBeenLastCalledWith(
    "session",
    expect.objectContaining({ form: "grant", kind: "increase", amount: 5 }),
  );
  await userEvent.click(submit);
  expect(ops.send).toHaveBeenCalledWith(
    expect.objectContaining({ form: "grant", team: "team", amount: 5, reason: "增加测试额度" }),
  );
});

/** 输入下拉框里已经撤销的来源，禁止静默切换至通用额度。用户界面反馈失效，预览不执行，无外部数据。 */
it("blocks a stale plan and never silently falls back to general credits", () => {
  const ops = fixture();
  const t = show(<RaiseRequest ops={ops} initialForm="removed" close={vi.fn()} />);
  expect(screen.getByRole("alert")).toHaveTextContent(t("staleSource"));
  expect(screen.getByRole("button", { name: t("submit") })).toBeDisabled();
  expect(api.preview).not.toHaveBeenCalled();
});

/** 两个定向方案共用同一个自然月。菜单只把已有本人真实入账的方案标记为已生效，不能依赖时间推断发放成功。 */
it("distinguishes a verified receipt from a future custom start in the task picker", () => {
  const a = {
    id: "a",
    title: "文档任务",
    linked: true,
    plan_scoped: true,
    custom_window: true,
    automatic: true,
    status: "published",
    opens_at: "2026-12-01T00:00:00Z",
    closes_at: starts,
    period_start: starts,
    period_end: ends,
  } as MonthlyForm;
  const b = { ...a, id: "b", title: "翻译任务", period_start: "2027-01-09T20:00:00Z" };
  const issued: CreditLine[] = [{ ...line, form: "a", kind: "plan", plan_scoped: true }];
  const choose = vi.fn();
  const t = show(
    <SubmissionTasks
      forms={[a, b]}
      selected={a}
      issued={issued}
      choose={choose}
      now={Date.parse("2027-01-08T09:00:00Z")}
    />,
  );
  expect(screen.getByRole("button", { name: /文档任务/ })).toHaveTextContent(t("taskLive"));
  const second = screen.getByRole("button", { name: /翻译任务/ });
  expect(second).toHaveTextContent(t("taskWaiting"));
  expect(second).toHaveTextContent("2027-01-10");
  fireEvent.click(second);
  expect(choose).toHaveBeenCalledWith("b");
});

/** 角色卡只有完全相同团队范围才合并操作，忽略顺序差别且原授权不能重排。无授权时列表留空，无需外部清理。 */
it("combines equal action scopes without collapsing overlapping grants", () => {
  const ids = ["ops", "dev"];
  const result = groupRoleGrants([
    { action: "pool.read", team_ids: ids },
    { action: "pool.request", team_ids: ["dev", "ops"] },
    { action: "form.read", team_ids: ["dev"] },
    { action: "usage.export", team_ids: [] },
  ]);
  expect(result).toHaveLength(3);
  expect(result[0].actions).toEqual(["pool.read", "pool.request"]);
  expect(result[1].teams).toEqual(["dev"]);
  expect(result[2].teams).toEqual([]);
  expect(ids).toEqual(["ops", "dev"]);
  expect(groupRoleGrants([])).toEqual([]);
});

/** 向有申请权限的账号返回未配置流程的快照，校验两个全局提额入口隐藏且金额按美分展示。用例结束卸载页面。 */
it("hides unbound requests and rounds overview amounts without mutating the ledger", () => {
  const ops = fixture();
  ops.data.pools[0].base = 355903.6688;
  const t = show(
    <>
      <TeamWallet {...ops} />
      <PersonalWallet {...ops} />
    </>,
  );
  expect(screen.queryByRole("button", { name: t("requestTeam") })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: t("requestMine") })).not.toBeInTheDocument();
  expect(screen.getByRole("definition", { name: t("teamTotal") })).toHaveTextContent("$355,903.67");
  expect(ops.data.pools[0].base).toBe(355903.6688);
});

/** 个人明细四条只展示三条，最后一页允许回退，按月切换后页码不能停在空页。仅用内存数据，公共清理卸载组件。 */
it("limits personal credit history and resets the page after filtering", async () => {
  const rows=Array.from({length:4},(_,i)=>({...line,id:String(i),starts:i===3?"2027-02-01T10:00Z":"2027-01-01T10:00Z"}));
  const t=show(<SourceList lines={rows} personal/>,"en");
  expect(screen.getAllByRole("listitem")).toHaveLength(3);
  await userEvent.click(screen.getByRole("button",{name:"Next"}));
  expect(screen.getAllByRole("listitem")).toHaveLength(1);
  await userEvent.selectOptions(screen.getByRole("combobox",{name:t("totalMonths")}),"2027-01");
  expect(screen.getAllByRole("listitem")).toHaveLength(3);
  expect(screen.queryByRole("button",{name:"Next"})).not.toBeInTheDocument();
});

/** 用同一员工的两份生效方案与通用余额构造独立快照。返回测试操作与目标表单，数据仅在当前用例使用。 */
function overlappingPlans() {
  const ops = fixture();
  const form = { id: "alpha", title: "方案 Alpha", linked: true, options: [], plan_scoped: true } as MonthlyForm;
  ops.forms = [form, { ...form, id: "beta", title: "方案 Beta" }];
  ops.data.request_routes = { personal: true };
  ops.wallet.mine = ops.forms.map((item, index) => ({
    ...line,
    kind: "plan",
    form: item.id,
    title: item.title,
    plan_scoped: true,
    can_increase: true,
    plan_available: index ? 18 : 7,
  }));
  ops.data.rows = ops.forms.map(
    (item) =>
      ({
        form: item.id,
        title: item.title,
        team: line.team,
        user: "member",
        state: "applied",
        start: starts,
        end: ends,
        amount: 80,
        own: { total: 80, spend: 15 },
      }) as WalletOps["data"]["rows"][number],
  );
  return { ops, form };
}

/** 两份方案和通用额度共存时，汇总区不提供申请。点选第一份方案只能预览并提交其额度，不可改选来源。
 * 使用独立缓存和模拟提交验证中英文，公共钩子清除所有状态。 */
it.each(["en", "zh-CN"] as const)("locks the personal increase to the displayed plan in %s", async (locale) => {
  const { ops, form } = overlappingPlans();
  api.preview.mockResolvedValue(route);
  const t = show(
    <>
      <PersonalWallet {...ops} />
      <MyPlan {...ops} form={form} user="member" />
    </>,
    locale,
  );
  expect(screen.queryByRole("button", { name: t("requestMine") })).not.toBeInTheDocument();
  const card = screen.getByRole("region", { name: form.title });
  await userEvent.click(within(card).getByRole("button", { name: t("planRequest") }));
  const dialog = screen.getByRole("dialog");
  expect(within(dialog).queryByRole("combobox")).not.toBeInTheDocument();
  const input = within(dialog).getByRole("spinbutton");
  expect(input).toHaveAttribute("max", "7");
  fireEvent.change(input, { target: { value: "6" } });
  fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "项目 A" } });
  const submit = within(dialog).getByRole("button", { name: t("submit") });
  await waitFor(() => expect(submit).toBeEnabled());
  await userEvent.click(submit);
  expect(api.preview).toHaveBeenCalledWith("session", expect.objectContaining({ form: "alpha", amount: 6 }));
  expect(ops.send).toHaveBeenCalledWith(expect.objectContaining({ form: "alpha", amount: 6, team: "team" }));
});

/** 到期、未配流程、无余额快照或转组时，任何入口都不能借用另一个来源。仅挂载内存视图，公共钩子清理。 */
it.each(["expired", "unbound", "missing", "transfer", "inactive", "pending"])(
  "blocks invalid personal requests for %s",
  (reason) => {
    const { ops, form } = overlappingPlans();
    if (reason === "expired") ops.wallet.mine[0].ends = starts;
    if (reason === "unbound") delete ops.data.request_routes;
    if (reason === "missing") delete ops.wallet.mine[0].plan_available;
    if (reason === "transfer") ops.wallet.team = "ops";
    if (reason === "inactive") ops.wallet.mine = [];
    if (reason === "pending")
      ops.data.tickets.push({
        kind: "increase",
        mine: true,
        form: form.id,
        state: "pending",
      } as WalletOps["data"]["tickets"][number]);
    const t = show(
      <>
        <PersonalWallet {...ops} />
        <MyPlan {...ops} form={form} user="member" />
      </>,
    );
    expect(screen.queryByRole("button", { name: t("requestMine") })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: t("planRequest") })).not.toBeInTheDocument();
    expect(ops.send).not.toHaveBeenCalled();
  },
);

/** 无关联方案时兼容原通用额度用户。入口独立于汇总卡，额度为零不能提交，公共钩子清理弹窗，无后台写入。 */
it("keeps the standalone general credit action outside the wallet when no plan exists", async () => {
  const ops = fixture();
  ops.data.request_routes = { personal: true };
  ops.wallet.requestable = 0;
  const t = show(<PersonalWallet {...ops} />);
  expect(
    within(screen.getByRole("region", { name: t("wallet") })).queryByRole("button", { name: t("requestMine") }),
  ).not.toBeInTheDocument();
  await userEvent.click(
    within(screen.getByRole("region", { name: t("common") })).getByRole("button", { name: t("requestMine") }),
  );
  expect(screen.getByRole("spinbutton")).toHaveAttribute("max", "0");
  expect(screen.getByRole("button", { name: t("submit") })).toBeDisabled();
  expect(ops.send).not.toHaveBeenCalled();
});

/** 四项任务使用统一菜单。检查中英文分组、预约和已到账标签、原始标题与选择的任务编号；测试在内存中完成并卸载。 */
it.each(["en", "zh-CN"] as const)("keeps grouped task selection and receipt labels in %s", async (locale) => {
  const { ops, form } = overlappingPlans();
  const active = {
    ...form,
    automatic: true,
    status: "published",
    opens_at: "2026-12-01",
    closes_at: starts,
    period_start: starts,
    period_end: ends,
    month: "2027-01",
  } as MonthlyForm;
  const next = { ...active, id: "later", title: "Later", period_start: "2027-01-09" };
  const old = { ...active, id: "old", title: "Past", period_end: "2027-01-02" };
  const choose = vi.fn();
  const t = show(
    <SubmissionTasks
      forms={[old, next, active, { ...old, id: "void", voided: true }]}
      selected={active}
      issued={ops.wallet.mine}
      choose={choose}
      now={Date.parse("2027-01-06")}
    />,
    locale,
  );
  const menu = screen.getByRole("combobox");
  expect(within(menu).getAllByRole("group")).toHaveLength(2);
  expect(within(menu).getAllByRole("option")).toHaveLength(4);
  expect(screen.getByRole("option", { name: /方案 Alpha/ })).toHaveTextContent(t("taskLive"));
  expect(screen.getByRole("option", { name: /Later/ })).toHaveTextContent(t("taskWaiting"));
  await userEvent.selectOptions(menu, "old");
  expect(choose).toHaveBeenCalledWith("old");
});
