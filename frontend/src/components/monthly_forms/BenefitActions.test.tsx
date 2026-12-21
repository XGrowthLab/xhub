import { cleanup, fireEvent, screen, within, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clients, period, policy, show, view } from "../../../tests/budgetCycleFixtures";
import { BridgePanel, TeamLimits } from "../budget_cycles/Launch";
import Capacity from "../budget_cycles/Capacity";
import BenefitPanel from "./BenefitPanel";
import { MyFormPermissions } from "./OrganizationRoles";
import { LifecycleActions, AudiencePreview } from "./Lifecycle";
import type { BenefitRow, MonthlyForm } from "./types";

const api = vi.hoisted(() => ({
  benefits: vi.fn(),
  changeBenefits: vi.fn(),
  lifecycle: vi.fn(),
  bridge: vi.fn(),
  teamLimit: vi.fn(),
}));
vi.mock("@/lib/http/monthlyForms", () => ({ monthlyAPI: api }));
vi.mock("@/lib/http/budgetCycles", () => ({ budgetCycleAPI: api }));
const form: MonthlyForm = {
  id: "form",
  organization_id: "org",
  title: "Choose 方案",
  description: "One month",
  month: "2099-01",
  timezone: "UTC",
  opens_at: "2098-12-01T00:00:00Z",
  closes_at: "2098-12-25T00:00:00Z",
  period_start: "2099-01-01T00:00:00Z",
  period_end: "2099-02-01T00:00:00Z",
  options: [
    { id: "a", label: "Standard", amount_usd: 1000 },
    { id: "b", label: "Hybrid", amount_usd: 500, reimbursement_usd: 20 },
  ],
  default_option_id: "a",
  team_ids: ["t"],
  user_ids: ["u"],
  status: "published",
  revision: 3,
  linked: true,
};
const row: BenefitRow = {
  user_id: "u",
  name: "Alice",
  team: "Growth",
  choice: "b",
  source: "unfilled",
  base: 1000,
  extra: 50,
  total: 550,
  held: 25,
  spend: 15,
  balance: 510,
  version: "v1",
  state: "review",
  override: true,
  can_decide: true,
};
const props = { organizationID: "org", accessToken: "session", currentUserID: "approver", refresh: vi.fn() };
beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
});
afterEach(() => {
  cleanup();
  clients.splice(0).forEach((c) => c.clear());
});

/** 预览只展示授权名单，团队额外金额不含个人份额。关闭时校验理由及版本，失败保留输入。真实对话框由公共钩子清理。 */
it("scopes the preview and requires a reason before closing", async () => {
  api.lifecycle.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({});
  show(
    <>
      <AudiencePreview
        form={{ ...form, options: [{ ...form.options[0], pool_usd: 1300 }, form.options[1]] }}
        organization={{
          id: "org",
          name: "Example",
          can_manage_roles: true,
          teams: [],
          permissions: [],
          members: [
            { id: "u", name: "Alice", email: "a@example.com", team_id: "t" },
            { id: "v", name: "Bob", email: "b@example.com", team_id: "t" },
          ],
        }}
      />
      <LifecycleActions form={form} accessToken="session" now={Date.parse("2098-12-02")} refresh={props.refresh} />
    </>,
  );
  expect(screen.getByText("Option preview")).toBeVisible();
  expect(screen.getByText("Extra team credits")).toBeVisible();
  expect(screen.getByText("$300")).toBeVisible();
  expect(screen.queryByText("$1,300")).not.toBeInTheDocument();
  expect(screen.queryByText(/Bob/)).not.toBeInTheDocument();
  expect(screen.getByText(/Expected participants.*1/)).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Return to draft" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Close now" }));
  const modal = within(await screen.findByRole("dialog"));
  const close = modal.getByRole("button", { name: "Close now" });
  expect(close).toBeDisabled();
  fireEvent.change(modal.getByRole("textbox"), { target: { value: "Closed with approval" } });
  fireEvent.click(close);
  await waitFor(() => expect(close).toBeEnabled());
  expect(modal.getByRole("textbox")).toHaveValue("Closed with approval");
  fireEvent.click(close);
  await waitFor(() => expect(props.refresh).toHaveBeenCalledOnce());
  expect(api.lifecycle).toHaveBeenCalledWith("session", "form", {
    revision: 3,
    action: "close",
    reason: "Closed with approval",
  });
});

/** 核对批量确认只包含当前筛选中的合法版本，核减已用与报销分列，并覆盖异常审批；确认后清理 React 查询。 */
it("confirms only eligible versions in the visible result", async () => {
  api.benefits.mockResolvedValue({
    admin: true,
    rows: [
      row,
      {
        ...row,
        user_id: "b",
        name: "Bob",
        version: "blocked",
        state: "exception",
        balance: -10,
        request: "a",
        reason: "More capacity",
      },
    ],
  });
  show(<BenefitPanel form={form} accessToken="session" />);
  expect(await screen.findByRole("button", { name: "Approve change" })).toBeDisabled();
  expect(screen.getByText(/Over target by/)).toBeVisible();
  expect(screen.getByText("Members · 2")).toBeVisible();
  fireEvent.click(screen.getByLabelText("Changes only"));
  fireEvent.change(screen.getByPlaceholderText("Find a person or team"), { target: { value: "alice" } });
  expect(screen.queryByText("Bob")).not.toBeInTheDocument();
  fireEvent.click(screen.getByLabelText("Select all eligible results"));
  fireEvent.click(screen.getByRole("button", { name: /Confirm plans.*1/ }));
  const modal = within(screen.getByRole("dialog"));
  fireEvent.change(modal.getByRole("textbox"), { target: { value: "Monthly check" } });
  fireEvent.click(modal.getByRole("button", { name: "Confirm plans" }));
  expect(await screen.findByText(/Saved. Check the delivery status/)).toBeVisible();
  expect(api.changeBenefits).toHaveBeenCalledWith("session", "form", {
    action: "confirm",
    versions: { u: "v1" },
    reason: "Monthly check",
  });
});

/** 员工视角即便是管理员也只列出本人，不能看到批量发放；申请须选择另一方案和理由，清理由 afterEach 完成。 */
it("keeps personal change requests separate from administrator controls", async () => {
  api.benefits.mockResolvedValue({ admin: true, rows: [row, { ...row, user_id: "x", name: "Bob" }] });
  show(<BenefitPanel form={form} mine currentUserID="u" accessToken="session" />);
  fireEvent.click(await screen.findByRole("button", { name: "Request a change" }));
  const modal = within(screen.getByRole("dialog"));
  expect(screen.queryByText("Bob")).not.toBeInTheDocument();
  expect(screen.queryByText("Select all eligible results")).not.toBeInTheDocument();
  const send = modal.getByRole("button", { name: "Request a change" });
  expect(send).toBeDisabled();
  fireEvent.change(modal.getByRole("combobox"), { target: { value: "a" } });
  fireEvent.change(modal.getByRole("textbox"), { target: { value: "Full allowance" } });
  fireEvent.click(send);
  await waitFor(() =>
    expect(api.changeBenefits).toHaveBeenCalledWith("session", "form", {
      action: "request",
      versions: { u: "v1" },
      reason: "Full allowance",
      option: "a",
    }),
  );
});

/** 过渡预览选中并核对上级缺口，修改名单使旧凭据失效，确认提交新令牌；真实表单交互后统一销毁。 */
it("invalidates the transition preview on roster changes", async () => {
  const early = {
    periods: [period({ spend: 0 })],
    capacity: [{ id: "org", gap: 10, limit: 90, available: 90, reserved: 100 }],
    token: "prior",
    applied: false,
  };
  api.bridge
    .mockResolvedValueOnce(early)
    .mockResolvedValueOnce({ ...early, capacity: [], token: "final" })
    .mockResolvedValueOnce({ applied: true });
  show(<BridgePanel {...props} view={view({ policy: policy() })} />);
  fireEvent.click(screen.getByText("Start a transition period"));
  const member = screen.getByRole("checkbox");
  const preview = screen.getByRole("button", { name: "Preview transition" });
  expect(preview).toBeDisabled();
  fireEvent.click(member);
  fireEvent.click(preview);
  expect(await screen.findByRole("alert")).toBeVisible();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Start today" } });
  expect(screen.getByRole("button", { name: "Confirm early start" })).toBeDisabled();
  fireEvent.click(member);
  expect(screen.queryByText("Confirm early start")).not.toBeInTheDocument();
  fireEvent.click(member);
  fireEvent.click(preview);
  fireEvent.click(await screen.findByRole("button", { name: "Confirm early start" }));
  expect(await screen.findByText("Transition period active")).toBeVisible();
  expect(api.bridge).toHaveBeenLastCalledWith("session", {
    organization_id: "org",
    revision: 2,
    user_ids: ["u1"],
    token: "final",
    reason: "Start today",
  });
});

/** 团队负责人不能自审，申请只传目标金额；上级只能按编号和理由批准，隔离接口桩与界面缓存。 */
it("uses a team target on request and a frozen id on approval", async () => {
  const limits = [{ id: "team", name: "Team Growth", limit: 100 }];
  const request = {
    id: "r",
    team_id: "team",
    requester: "other",
    original: 100,
    target: 120,
    status: "pending" as const,
    reason: "New hires",
    note: "",
  };
  show(
    <TeamLimits
      {...props}
      view={view({
        limit_teams: limits,
        request_teams: ["team"],
        limit_requests: [request, { ...request, id: "own", requester: "approver" }],
      })}
    />,
  );
  const send = screen.getByRole("button", { name: "Request higher limit" });
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "team" } });
  fireEvent.change(screen.getAllByRole("textbox")[0], { target: { value: "New team member" } });
  expect(send).toBeDisabled();
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "200" } });
  fireEvent.click(send);
  await waitFor(() => expect(props.refresh).toHaveBeenCalledOnce());
  expect(api.teamLimit).toHaveBeenCalledWith("session", {
    organization_id: "org",
    action: "request",
    team_id: "team",
    target: 200,
    reason: "New team member",
  });
  const approve = screen.getByRole("button", { name: "Approve limit" });
  expect(approve).toBeDisabled();
  fireEvent.change(screen.getAllByRole("textbox")[1], { target: { value: "Checked" } });
  fireEvent.click(approve);
  await waitFor(() => expect(props.refresh).toHaveBeenCalledTimes(2));
  expect(api.teamLimit).toHaveBeenLastCalledWith("session", {
    organization_id: "org",
    action: "approve",
    id: "r",
    reason: "Checked",
  });
});

/** 验证员工只能看到各动作自己的团队范围，缺失授权数据不升级到全组织，真实翻译和 DOM 由统一钩子清理。 */
it("keeps personal grants scoped to their own teams", () => {
  show(
    <MyFormPermissions
      organization={{
        id: "org",
        name: "Example",
        can_manage_roles: false,
        teams: [
          { id: "a", name: "Alpha" },
          { id: "b", name: "Beta" },
        ],
        permissions: ["entry.read", "usage.export", "entry.supplement"],
        grants: [
          { action: "entry.read", team_ids: ["a"] },
          { action: "usage.export", team_ids: [] },
        ],
      }}
    />,
  );
  fireEvent.click(screen.getByText("My form permissions"));
  const descriptions = screen.getAllByRole("definition");
  expect(descriptions).toHaveLength(3);
  expect(descriptions[0]).toHaveTextContent("Alpha");
  expect(descriptions[1]).toHaveTextContent(/all teams/i);
  expect(descriptions[2]).toHaveTextContent(/Check the scope/);
  expect(screen.queryByText("Beta")).not.toBeInTheDocument();
});

/** 在超额预览中核对组织和团队的跳转、参数转义及缺失标识的降级；不实际打开窗口，统一卸载测试视图。 */
it("links only known budget owners and preserves the review tab", () => {
  const common = { gap: 10, limit: 50, available: 30, reserved: 40 };
  show(
    <Capacity
      rows={[
        { ...common, id: "org/1" },
        { ...common, id: "team & 2", team: "研发" },
        { ...common, id: "", team: "Missing" },
      ]}
    />,
  );
  const org = screen.getByRole("link", { name: "Open organization details in a new tab" });
  const team = screen.getByRole("link", { name: "Open team 研发 in a new tab" });
  expect(org).toHaveAttribute("href", "/ui/organizations?org=org%2F1");
  expect(team).toHaveAttribute("href", "/ui/teams?team=team%20%26%202");
  expect(team).toHaveAttribute("target", "_blank");
  expect(org).toHaveAttribute("rel", "noopener noreferrer");
  expect(screen.getByText("Missing")).toBeVisible();
  expect(screen.queryByRole("link", { name: /Missing/ })).not.toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent(/affected limit/);
});

/** 模拟缺默认项的历史纯问卷，验证显式授权、确认和提交字段。组件卸载由 afterEach 统一清理，不写业务库。 */
it("offers a one-time fallback on an editable open survey with no default", async () => {
  const survey = { ...form, studio: true, linked: false, default_option_id: "" };
  const input = { accessToken: "session", now: Date.parse("2098-12-02"), refresh: props.refresh };
  show(
    <>
      <LifecycleActions form={survey} {...input} />
      <LifecycleActions form={{ ...survey, linked: true }} canEdit {...input} />
      <LifecycleActions form={{ ...survey, default_option_id: "a" }} canEdit {...input} />
      <LifecycleActions form={survey} canEdit {...input} />
    </>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Set default option" }));
  const d = within(await screen.findByRole("dialog"));
  const save = d.getByRole("button", { name: "Set default option" });
  fireEvent.change(d.getByRole("textbox"), { target: { value: "Survey fallback" } });
  expect(save).toBeDisabled();
  fireEvent.click(d.getByRole("radio", { name: "Hybrid" }));
  fireEvent.click(save);
  await waitFor(() => expect(props.refresh).toHaveBeenCalledOnce());
  const repair = {
    action: "set_default",
    revision: 3,
    reason: "Survey fallback",
    default_option_id: "b",
  };
  expect(api.lifecycle).toHaveBeenCalledWith("session", "form", repair);
});
