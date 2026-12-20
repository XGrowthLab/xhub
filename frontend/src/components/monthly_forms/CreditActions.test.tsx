import { afterEach, expect, it, vi } from "vitest";
import { render, screen, within, fireEvent, cleanup, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nProvider } from "@/i18n";
import { translate, type Locale } from "@/i18n/translate";
import { ApiError } from "@/lib/http/client";
import { CreditWarning, MonthDates, IssueDates, CreditMonth } from "./CreditMonth";
import { TemplateLibrary } from "./TemplateLibrary";
import { SourceList, TeamWallet, PersonalWallet, OrganizationWarning } from "./MonthlyWallet";
import {
  ActivateWallet,
  IssueCredits,
  RaiseRequest,
  WarningSettings,
  ReviewPath,
  type WalletOps,
} from "./CreditActions";
import type { CreditLine } from "./credit";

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
    warning: 200,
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
      <CreditWarning />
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

/** 核对中英文团队剩余可分配额度与申请上限一致。员工填入超额时不查询审批人。真实限额过期导致提交被拒时，保留输入，改小后只带核验过的审批模板。预览模拟由公共钩子清理。 */
it.each(["zh-CN", "en"] as const)("keeps holds private and submits a valid request in %s", async (locale) => {
  const ops = fixture();
  const close = vi.fn();
  vi.mocked(ops.send).mockResolvedValueOnce(false);
  api.preview.mockResolvedValue(route);
  const t = show(<RaiseRequest ops={ops} close={close} />, locale);
  const limit = locale === "zh-CN" ? "团队剩余可分配额度" : "Team credits left to allocate";
  expect(screen.getByText(limit)).toBeVisible();
  expect(screen.getByText("$20")).toBeVisible();
  expect(screen.getByText(t("reviewAt"))).toBeVisible();
  expect(screen.getByRole("spinbutton")).toHaveAttribute("max", "20");
  const submit = screen.getByRole("button", { name: t("submit") });
  const input = screen.getByRole("spinbutton");
  fireEvent.change(input, { target: { value: "21" } });
  expect(screen.getByRole("alert")).toHaveTextContent("$20");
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

/** 平台管理员也只能选团队或个人。模拟向个人分配和次月团队预约，验证来源切换、预警及清除旧成员。统一卸载，无真实流水。 */
it("warns for new issues only and never carries a member into a scheduled team issuance", async () => {
  const ops = fixture();
  const t = show(<IssueCredits ops={ops} close={vi.fn()} />, "en");
  const target = within(screen.getByRole("group", { name: t("newTarget") }));
  expect(target.getAllByRole("button").map((el) => el.textContent)).toEqual([t("team"), t("person")]);
  expect(screen.queryByRole("combobox", { name: t("funding") })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: t("person") }));
  await userEvent.selectOptions(screen.getByRole("combobox", { name: t("member") }), "member");
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "100" } });
  expect(screen.getByRole("status")).toHaveTextContent(t("warningTitle"));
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
  expect(screen.queryByRole("button", { name: t("setWarning") })).not.toBeInTheDocument();
  expect(screen.queryByText(t("monthTotal"))).not.toBeInTheDocument();
});

/** 覆盖两种语言下的预警概览和弹窗。月末预约不计入当月实发，达到预警值仍能修改阈值，模拟保存后统一卸载。 */
it.each(["zh-CN", "en"] as const)(
  "isolates the current month warning in the organization overview in %s",
  async (locale) => {
    const ops = fixture();
    ops.wallet.warning = 100;
    ops.wallet.totals?.unshift({ month: "2027-02", added: 500, scheduled: 25 });
    const t = show(<OrganizationWarning {...ops} />, locale);
    const section = screen.getByRole("region", { name: t("monthlyWarning") });
    expect(section).toHaveTextContent(t("alerts"));
    expect(section).toHaveTextContent("$100");
    expect(section).not.toHaveTextContent("$500");
    expect(section).not.toHaveTextContent("$25");
    await userEvent.click(within(section).getByRole("button", { name: t("setWarning") }));
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "250" } });
    await userEvent.click(screen.getByRole("button", { name: t("save") }));
    expect(ops.send).toHaveBeenCalledWith({ action: "set_warning", amount: 250 });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  },
);

/** 组织授权被撤销或月份缺少数据时关闭设置入口，不能将缺失金额误显示为零。使用内存快照，统一卸载。 */
it("requires fresh admin totals before exposing organization alert settings", () => {
  const ops = fixture();
  const t = show(
    <>
      <OrganizationWarning {...ops} wallet={{ ...ops.wallet, admin: false }} />
      <OrganizationWarning {...ops} wallet={{ ...ops.wallet, totals: [] }} />
    </>,
  );
  expect(screen.queryByRole("region", { name: t("monthlyWarning") })).not.toBeInTheDocument();
  expect(ops.send).not.toHaveBeenCalled();
});

/** 阈值正数时可修改，清空不能保存；关闭时发送零，禁止在界面自动发放。模拟写入后卸载。 */
it("turns off the notification threshold without issuing credits", async () => {
  const ops = fixture(),
    t = show(<WarningSettings ops={ops} close={vi.fn()} />);
  const save = screen.getByRole("button", { name: t("save") });
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "" } });
  expect(save).toBeDisabled();
  await userEvent.click(screen.getByRole("checkbox"));
  expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument();
  await userEvent.click(save);
  expect(ops.send).toHaveBeenCalledWith({ action: "set_warning", amount: 0 });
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
  expect(screen.queryByText(t("monthlyWarning"))).not.toBeInTheDocument();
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
  await userEvent.click(screen.getByRole("button", { name: t("more") }));
  expect(screen.getAllByRole("listitem")).toHaveLength(12);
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
 * 改选仍能覆盖组织规则，切换类型清除旧选择，不发送变更。测试只读内存数据，组件和缓存由公共收尾移除。 */
it("offers plan-level routing only for changes in a monthly organization", async () => {
  const ops = fixture();
  ops.forms = [
    { id: "f", title: "设计工具", studio: true, linked: true, month: "2027-04" } as WalletOps["forms"][number],
  ];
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
  await userEvent.selectOptions(form, "form:f");
  expect(form).toHaveValue("form:f");
  for (const kind of ["increase", "department"]) {
    await userEvent.selectOptions(trigger, kind);
    expect(form).toHaveValue("org");
    expect(within(form).queryByRole("option", { name: /设计工具/ })).not.toBeInTheDocument();
  }
  expect(ops.send).not.toHaveBeenCalled();
});
