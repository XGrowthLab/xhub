import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/http/client";
import { clients, period, policy, preview, show, view } from "../../../tests/budgetCycleFixtures";
import BudgetCyclesPanel from "./BudgetCyclesPanel";
import AdjustmentDialog from "./AdjustmentDialog";
import ReleaseDialog from "./ReleaseDialog";
import BudgetCycleSettings from "./Settings";
import PeriodTable, { statusKey } from "./PeriodTable";
import { periodWindows, personalPeriods } from "./Overview";
import { reportWindow } from "./Export";
import { BudgetCycleError, BudgetCycleIssues } from "./Feedback";
import FormCycleReuse from "./FormCycleReuse";
import { makeFormDraft } from "@/components/monthly_forms/formState";

const api = vi.hoisted(() => ({
  view: vi.fn(),
  preview: vi.fn(),
  save: vi.fn(),
  periods: vi.fn(),
  adjust: vi.fn(),
  release: vi.fn(),
}));
const reports = vi.hoisted(() => ({ fetch: vi.fn(), save: vi.fn() }));
vi.mock("@/lib/http/budgetCycles", () => ({ budgetCycleAPI: api, fetchBudgetCycleReport: reports.fetch }));
vi.mock("@/components/monthly_forms/MonthlyControls", async (original) => ({
  ...(await original<typeof import("@/components/monthly_forms/MonthlyControls")>()),
  saveMonthlyDownload: reports.save,
}));

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
  api.view.mockResolvedValue(view());
  api.preview.mockResolvedValue(preview());
  api.save.mockResolvedValue(view({ policy: policy() }));
  api.periods.mockResolvedValue({ periods: [] });
  api.adjust.mockResolvedValue({ period: period({ total_budget: 125 }) });
  api.release.mockResolvedValue({ user_id: "u1", max_budget: 200, spend: 20 });
  reports.fetch.mockResolvedValue({
    blob: new Blob(["xlsx"]),
    filename: "budget-cycles.xlsx",
    id: "export-1",
    version: "3",
    createdAt: "2099-01-01T00:00:00Z",
  });
});
afterEach(() => {
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
});

/** 打开组织设置；真实组件和查询缓存参与，只模拟HTTP边界；afterEach清理DOM与缓存。 */
async function settings() {
  show(<BudgetCyclesPanel accessToken="session" organizationID="org" currentUserID="u1" />);
  await userEvent.click(await screen.findByRole("tab", { name: "Cycle settings" }));
}

/** 配置首次无自动纳入/无即时清零，预览后可保存，任意编辑使预览失效；语言切换保留草稿。 */
it("requires a fresh server preview and saves explicit zero overrides", async () => {
  api.view.mockResolvedValueOnce(view({ policy: policy({ user_ids: ["u1"], revision: 0, overrides: [] }) }));
  await settings();
  await userEvent.click(screen.getByText(/Existing fixed renewals/));
  expect(screen.getByRole("button", { name: "Save cycle settings" })).toBeDisabled();
  fireEvent.change(screen.getByRole("spinbutton", { name: "Personal allowance for 员工 Alpha (USD)" }), {
    target: { value: "0" },
  });
  fireEvent.change(screen.getByLabelText("Monthly renewal day"), { target: { value: "0" } });
  fireEvent.change(screen.getByLabelText("Renewal time"), { target: { value: "23:15" } });
  expect(screen.getByRole("radio", { name: /Renewal time zone/ })).toBeChecked();
  await userEvent.click(screen.getByRole("button", { name: "Preview cycle" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Save cycle settings" })).toBeEnabled());
  expect(api.preview).toHaveBeenLastCalledWith(
    "session",
    "org",
    expect.objectContaining({
      schedule: { day: 0, hour: 23, minute: 15, timezone: "Asia/Shanghai" },
      overrides: [{ user_id: "u1", budget: 0 }],
    }),
  );
  fireEvent.change(screen.getByRole("spinbutton", { name: "Default personal allowance (USD)" }), {
    target: { value: "200" },
  });
  expect(screen.getByRole("button", { name: "Save cycle settings" })).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "中文" }));
  expect(screen.getByRole("spinbutton", { name: "默认个人额度（USD）" })).toHaveValue(200);
  expect(screen.getByRole("checkbox", { name: "纳入 员工 Alpha" })).toBeChecked();
  await userEvent.click(screen.getByRole("button", { name: "预览周期" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "保存周期设置" })).toBeEnabled());
  await userEvent.click(screen.getByRole("button", { name: "保存周期设置" }));
  expect(await screen.findByText("周期设置已保存。")).toBeInTheDocument();
  expect(api.save).toHaveBeenCalledWith(
    "session",
    "org",
    expect.objectContaining({ default_budget: 200, user_ids: ["u1"], revision: 0 }),
  );
});

/** 无配置管理员的概览只显示一份上级说明，保留独立诊断。点击设置只切换视图，没有保存、导出或历史读取。
 * 用隔离的组织视图触发，结束后公共钩子卸载组件并清除查询缓存。 */
it("offers setup without writes and keeps unrelated warnings visible", async () => {
  api.view.mockResolvedValue(view({ warnings: ["budget_cycle_parent_modes", "future_warning"] }));
  show(<BudgetCyclesPanel accessToken="session" organizationID="org" />);
  expect(await screen.findByRole("tablist", { name: "Budget cycles" })).toBeVisible();
  expect(screen.getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getAllByText(/Renewing a personal allowance/)).toHaveLength(1);
  expect(screen.queryByText(/Organization and team limits remain independent/)).not.toBeInTheDocument();
  expect(screen.getByText(/future_warning/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "Export period report" })).not.toBeInTheDocument();
  await userEvent.click(await screen.findByRole("button", { name: "Set up a cycle" }));
  expect(screen.getByRole("tab", { name: "Cycle settings" })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("button", { name: "Save cycle settings" })).toBeDisabled();
  expect(api.periods).toHaveBeenCalledWith("session", "org");
  expect(api.preview).not.toHaveBeenCalled();
  expect(api.save).not.toHaveBeenCalled();
});

/** 验证历史接口也包含本期时只出现一个起止区间，显式刷新重新取数，切换语言不改变选择。公共钩子清理所有缓存及 DOM。 */
it("deduplicates the current period and keeps the same scope after refresh and locale changes", async () => {
  api.view.mockResolvedValue(view({ policy: policy(), periods: [period()] }));
  api.periods.mockResolvedValue({ periods: [period({ can_adjust: false })] });
  show(<BudgetCyclesPanel accessToken="session" organizationID="org" currentUserID="other" />);
  expect(await screen.findByText(/Next renewal .*2099/)).toBeVisible();
  expect(screen.getByText("员工 Alpha")).toBeVisible();
  const picker = screen.getByRole("combobox", { name: /Quota period/ }) as HTMLSelectElement;
  const key = picker.value;
  expect(picker.options).toHaveLength(1);
  expect(picker.options[0]).toHaveTextContent("Current");
  await userEvent.click(screen.getByRole("button", { name: "Refresh balances" }));
  await waitFor(() => expect(api.periods).toHaveBeenCalledTimes(2));
  await userEvent.click(screen.getByRole("button", { name: "中文" }));
  expect(screen.getByRole("combobox", { name: /额度周期/ })).toHaveValue(key);
  expect(screen.getAllByRole("option")).toHaveLength(1);
  expect(await screen.findByText(/下次续期 .*2099/)).toBeVisible();
});

/** 停用续期后不能显示旧的下次执行日期；空快照不提供首次设置。使用停用策略，统一清理查询和组件。 */
it("keeps a disabled policy separate from first setup and hides its old date", async () => {
  api.view.mockResolvedValue(view({ policy: policy({ enabled: false }) }));
  show(<BudgetCyclesPanel accessToken="session" organizationID="org" />);
  expect(await screen.findByRole("tab", { name: "Cycle settings" })).toBeVisible();
  expect(screen.queryByText(/Next renewal/)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Set up a cycle" })).not.toBeInTheDocument();
});

/** 预算 API 不授权管理时，即使独立导出权限存在也不显示设置或调整；查看已关闭的周期不能获得配置入口。公共钩子清理缓存。 */
it("keeps finance export separate from budget management", async () => {
  api.view.mockResolvedValue(
    view({ can_manage: false, policy: null, periods: [period({ status: "closed", can_adjust: false })], members: [] }),
  );
  show(<BudgetCyclesPanel accessToken="session" organizationID="org" currentUserID="u1" canExport />);
  expect(await screen.findByText("Closed")).toBeVisible();
  expect(screen.queryByRole("tab", { name: "Cycle settings" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Adjust this period" })).not.toBeInTheDocument();
  expect(screen.getByText("Export period report")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Set up a cycle" })).not.toBeInTheDocument();
  expect(api.periods).toHaveBeenCalledWith("session", "org");
  expect(screen.getByRole("option", { name: /Ended/ })).toBeInTheDocument();
  expect(screen.getByRole("region", { name: "Period history" })).toBeVisible();
});

/** 读接口错误不展示空态或授权操作；显式重试可恢复。预览失败同样保留具体字段。 */
it("recovers view failures without showing success or empty balances", async () => {
  api.view.mockRejectedValueOnce(new ApiError("unavailable", 503, { error: { message: "database offline" } }));
  show(<BudgetCyclesPanel accessToken="session" organizationID="org" />);
  expect(await screen.findByRole("alert")).toHaveTextContent("unavailable");
  expect(screen.queryByText(/no active budget period/i)).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("tab", { name: "Cycle settings" })).toBeInTheDocument();
});

/** 整批受阻时按需展开移除影响，切换到设置后保留成员勾选且不触发保存。使用独立视图，公共钩子回收缓存。 */
it("shows the blocking note when the current view includes a blocked member", async () => {
  api.view.mockResolvedValue(view({ policy: policy(), periods: [period({ status: "blocked" })] }));
  await settings();
  const explanation = screen.getByText(/If every member in the current batch is blocked/);
  expect(explanation).not.toBeVisible();
  await userEvent.click(screen.getByText("What happens if the whole batch is blocked?"));
  expect(explanation).toBeVisible();
  expect(screen.getByRole("checkbox", { name: "Include 员工 Alpha" })).toBeChecked();
  expect(api.save).not.toHaveBeenCalled();
});

/** 预览冲突列出具体员工和旧个人刷新原因，合并上级提示时保留其他风险且不能保存；关闭续期展示停止规则。公共钩子清理视图。 */
it("shows blocking member diagnostics and clear stop semantics", async () => {
  api.view.mockResolvedValue(view({ policy: policy() }));
  api.preview.mockResolvedValueOnce(
    preview({
      can_apply: false,
      warnings: ["budget_cycle_parent_modes", "preview_warning"],
      issues: [{ code: "budget_cycle_personal_reset", user_id: "u1" }],
    }),
  );
  await settings();
  await userEvent.click(screen.getByRole("button", { name: "Preview cycle" }));
  expect(
    await screen.findByText(/员工 Alpha: This member already has an individual reset schedule/),
  ).toBeInTheDocument();
  expect(screen.getByText(/preview_warning/)).toBeVisible();
  expect(screen.queryByText(/Organization and team limits remain independent/)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Save cycle settings" })).toBeDisabled();
  await userEvent.click(screen.getByRole("checkbox", { name: "Renew allowances every month" }));
  expect(screen.getByText(/Turning renewal off keeps the current period/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Preview cycle" }));
  expect(await screen.findByText("Review stopping future renewals")).toBeInTheDocument();
  expect(screen.queryByRole("columnheader", { name: "Next base allowance" })).not.toBeInTheDocument();
});

/** 成员筛选/批选和失效成员移除保持显式名单；取消选择同时删除覆盖，缺失成员不会隐形锁死保存。 */
it("lets administrators remove unavailable members and select filtered people", async () => {
  api.view.mockResolvedValue(
    view({ policy: policy({ user_ids: ["gone"], overrides: [{ user_id: "gone", budget: 10 }] }) }),
  );
  await settings();
  expect(screen.getByText(/Selected member gone is no longer available/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Remove unavailable member gone" }));
  const search = screen.getByRole("textbox", { name: "Search by name, email or member ID" });
  expect(search).toHaveAttribute("placeholder", "Search by name, email or member ID");
  await userEvent.type(search, "Beta");
  await userEvent.click(screen.getByRole("button", { name: "Select filtered members (1)" }));
  expect(screen.getByRole("checkbox", { name: "Include Beta" })).toBeChecked();
  await userEvent.click(screen.getByRole("button", { name: "Preview cycle" }));
  await waitFor(() =>
    expect(api.preview).toHaveBeenCalledWith(
      "session",
      "org",
      expect.objectContaining({ user_ids: ["u2"], overrides: [] }),
    ),
  );
  await userEvent.click(screen.getByRole("button", { name: "Clear selection" }));
  expect(screen.getByRole("checkbox", { name: "Include Beta" })).not.toBeChecked();
});

/** 预览网络失败保留输入和诊断，不开放保存；保存并发冲突保留页面且说明刷新。 */
it("preserves drafts on preview and save failures", async () => {
  api.view.mockResolvedValue(view({ policy: policy() }));
  api.preview.mockRejectedValueOnce(
    new ApiError("bad", 400, { error: { code: "monthly_invalid", param: "schedule.timezone" } }),
  );
  await settings();
  await userEvent.click(screen.getByRole("button", { name: "Preview cycle" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("schedule.timezone");
  expect(screen.getByRole("radio", { name: /Renewal time zone/ })).toBeChecked();
  await userEvent.click(screen.getByRole("button", { name: "Preview cycle" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Save cycle settings" })).toBeEnabled());
  api.save.mockRejectedValueOnce(
    new ApiError("conflict", 409, { error: { code: "budget_cycle_conflict", param: "revision" } }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Save cycle settings" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(/policy or period changed/);
});

/** 用户尚未获得确认时只展示一处暂停说明，不能将等待写成零额度。使用本地夹具，卸载时清理组件。 */
it("shows one confirmation notice without presenting a zero award", async () => {
  api.view.mockResolvedValue(
    view({
      can_manage: false,
      periods: [period({ status: "blocked", reason: "cycle_waiting", can_adjust: false, can_release: false })],
    }),
  );
  show(<BudgetCyclesPanel accessToken="session" organizationID="org" currentUserID="u1" />);
  expect(await screen.findAllByText(/Awaiting administrator confirmation/)).toHaveLength(1);
  expect(screen.queryByText(/\$0\.00/)).not.toBeInTheDocument();
});
/** 个人余额仅来自active；历史失败不伪造空列表，重试/刷新会重新取真实快照，调整成功才显示完成。 */
it("shows personal active balances and retries history", async () => {
  api.view.mockResolvedValue(view({ periods: [period()] }));
  api.periods.mockRejectedValueOnce(new Error("history offline")).mockResolvedValue({
    periods: [
      period({
        id: "previous",
        status: "closed",
        start_at: "2024-01-01T00:00:00Z",
        end_at: "2024-02-01T00:00:00Z",
        can_adjust: false,
      }),
    ],
  });
  show(<BudgetCyclesPanel accessToken="session" organizationID="org" currentUserID="u1" />);
  expect(await screen.findByText(/minus recorded spending/)).toBeInTheDocument();
  expect(screen.queryByText(/In-flight reservations/i)).not.toBeInTheDocument();
  expect(screen.getByText("Requests")).toBeVisible();
  expect(screen.getByText("4")).toBeVisible();
  expect(await screen.findByRole("alert")).toHaveTextContent("history offline");
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await userEvent.selectOptions(
    screen.getByRole("combobox", { name: /Quota period/ }),
    await screen.findByRole("option", { name: /Ended/ }),
  );
  expect(await screen.findByText("Closed")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Refresh balances" }));
  await waitFor(() => expect(api.view).toHaveBeenCalledTimes(2));
  await userEvent.selectOptions(
    screen.getByRole("combobox", { name: /Quota period/ }),
    screen.getByRole("option", { name: /Current/ }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Adjust this period" }));
  fireEvent.change(screen.getByRole("spinbutton", { name: "New total allowance for this period (USD)" }), {
    target: { value: "125" },
  });
  await userEvent.type(screen.getByRole("textbox", { name: "Reason for this adjustment" }), "Project work");
  await userEvent.click(screen.getByRole("button", { name: "Save period adjustment" }));
  expect(await screen.findByText("Period allowance updated.")).toBeInTheDocument();
});

/** 当期调整要求有效差额和原因；网络失败原样重试复用幂等键，更改草稿产生新键，原始原因语言不被翻译。 */
it("retries exactly the same adjustment and regenerates keys for changed input", async () => {
  api.adjust.mockRejectedValue(new Error("network interrupted"));
  const saved = vi.fn();
  show(<AdjustmentDialog period={period()} accessToken="session" onClose={vi.fn()} onSaved={saved} />);
  await userEvent.click(screen.getByRole("button", { name: "Save period adjustment" }));
  expect(screen.getByRole("alert")).toHaveTextContent("Enter a different total allowance");
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "125" } });
  await userEvent.click(screen.getByRole("button", { name: "Save period adjustment" }));
  expect(screen.getByRole("alert")).toHaveTextContent("Enter a reason");
  await userEvent.type(screen.getByRole("textbox", { name: "Reason for this adjustment" }), "中文 原因 unchanged");
  await userEvent.click(screen.getByRole("button", { name: "Save period adjustment" }));
  await screen.findByText("network interrupted");
  const first = api.adjust.mock.calls[0][3];
  expect(first).toMatchObject({ amount: 25, revision: 1, reason: "中文 原因 unchanged" });
  await userEvent.click(screen.getByRole("button", { name: "Save period adjustment" }));
  await waitFor(() => expect(api.adjust).toHaveBeenCalledTimes(2));
  expect(api.adjust.mock.calls[1][3]).toEqual(first);
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "150" } });
  fireEvent.click(screen.getByRole("button", { name: "中文", hidden: true }));
  expect(screen.getByRole("textbox", { name: "本次调整原因" })).toHaveValue("中文 原因 unchanged");
  await userEvent.click(screen.getByRole("button", { name: "保存当期调整" }));
  await waitFor(() => expect(api.adjust).toHaveBeenCalledTimes(3));
  expect(api.adjust.mock.calls[2][3].idempotency_key).not.toBe(first.idempotency_key);
  expect(saved).not.toHaveBeenCalled();
});

/** 已停止成员的累计预算不继承原值，必须明确输入上限及原因；成功保留调用方刷新，失败不关闭。 */
it("requires explicit cumulative budget and preserves errors during release", async () => {
  const saved = vi.fn();
  api.release.mockRejectedValueOnce(new Error("parent cap"));
  show(
    <ReleaseDialog
      accessToken="session"
      period={period({ status: "stopped", can_adjust: false, can_release: true })}
      onClose={vi.fn()}
      onSaved={saved}
    />,
  );
  expect(screen.getByRole("spinbutton")).toHaveValue(null);
  await userEvent.click(screen.getByRole("button", { name: "Return to cumulative budget" }));
  expect(screen.getByRole("alert")).toHaveTextContent("finite USD amount");
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "200" } });
  await userEvent.click(screen.getByRole("button", { name: "Return to cumulative budget" }));
  expect(screen.getByRole("alert")).toHaveTextContent("Enter a reason");
  await userEvent.type(screen.getByRole("textbox", { name: "Reason for this adjustment" }), "Stop monthly cycle");
  await userEvent.click(screen.getByRole("button", { name: "Return to cumulative budget" }));
  expect(await screen.findByText("parent cap")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Return to cumulative budget" }));
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(api.release).toHaveBeenLastCalledWith("session", "u1", "org", {
    max_budget: 200,
    reason: "Stop monthly cycle",
  });
});

/** 授权导出可独立于表单使用；日期非法不调用，快照版本展示且重下仍经接口验权，失败不触发空文件。 */
it("exports Beijing ranges at exact UTC instants and reauthorizes saved snapshots", async () => {
  show(<BudgetCyclesPanel accessToken="session" organizationID="org" canExport />);
  const open = await screen.findByRole("button", { name: "Export period report" });
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  await userEvent.click(open);
  expect(await screen.findByRole("dialog", { name: "Export period report" })).toBeVisible();
  fireEvent.change(screen.getByLabelText("Report start (Beijing, inclusive)"), {
    target: { value: "2099-02-01T00:00" },
  });
  fireEvent.change(screen.getByLabelText("Report end (Beijing, exclusive)"), { target: { value: "2099-01-01T00:00" } });
  await userEvent.click(screen.getByRole("button", { name: "Download Excel" }));
  expect(screen.getByRole("alert")).toHaveTextContent(/start before the end/);
  expect(reports.fetch).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText("Report start (Beijing, inclusive)"), {
    target: { value: "2098-12-01T00:00" },
  });
  await userEvent.click(screen.getByRole("button", { name: "Download Excel" }));
  expect(await screen.findByText(/Report version 3/)).toBeInTheDocument();
  expect(reports.fetch).toHaveBeenCalledWith(
    "session",
    { organization_id: "org", start: "2098-11-30T16:00:00.000Z", end: "2098-12-31T16:00:00.000Z" },
    "en",
  );
  expect(reports.save).toHaveBeenCalledOnce();
  reports.fetch.mockRejectedValueOnce(new Error("permission revoked"));
  await userEvent.click(screen.getByRole("button", { name: "Download this snapshot" }));
  expect(await screen.findByText("permission revoked")).toBeInTheDocument();
  expect(reports.save).toHaveBeenCalledOnce();
  expect(reports.fetch).toHaveBeenLastCalledWith("session", { id: "export-1" }, "en");
});

/** 已关闭的周期即使标为可调整也隐藏入口。翻页后连续搜索仍保持焦点，动效不会重建输入框；用例结束统一卸载。 */
it("paginates and filters periods while hiding non-active adjustments", async () => {
  const rows = Array.from({ length: 21 }, (_, i) =>
    period({ id: `p${i}`, user_id: `u${i}`, name: `Member ${i}`, status: "closed", can_adjust: true }),
  );
  show(<PeriodTable periods={rows} onAdjust={vi.fn()} />);
  expect(screen.queryByRole("button", { name: "Adjust this period" })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Next" }));
  expect(screen.getByText("Member 20")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Previous" }));
  const filter = screen.getByRole("textbox", { name: "Search period members" });
  await userEvent.type(filter, "absent");
  expect(filter).toHaveFocus();
  expect(filter).toHaveValue("absent");
  expect(screen.getByText(/No periods are available/)).toBeInTheDocument();
});

/** 未知服务器诊断仍可排障，已知预算/常规错误双语展示，员工编号不被猜成姓名；无实际请求。 */
it("keeps unknown diagnostic fields and localizes known failures", async () => {
  show(
    <>
      <BudgetCycleError
        error={new ApiError("upstream detail", 418, { error: { code: "future_rule", param: "special" } })}
      />
      <BudgetCycleIssues issues={[{ code: "future_code", user_id: "u-unknown" }]} />
      <BudgetCycleError
        error={
          new ApiError("scope conflict", 403, {
            error: { code: "budget_cycle_report_scope_conflict", param: "organization_id" },
          })
        }
      />
    </>,
  );
  expect(screen.getAllByRole("alert")[0]).toHaveTextContent("upstream detail");
  expect(screen.getByText("Field: special")).toBeInTheDocument();
  expect(screen.getByText(/selected range includes usage after a department transfer/)).toBeInTheDocument();
  expect(screen.getByText("u-unknown: Rule check: future_code")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "中文" }));
  expect(screen.getByText("字段：special")).toBeInTheDocument();
  expect(screen.getByText(/所选区间含跨部门调岗消费/)).toBeInTheDocument();
});

/** 表单复用只由显式按钮触发，后台管理权限/启用规则决定能否使用；失败不改草稿，成功只回填。 */
it.each(["forbidden", "disabled", "failure", "success"])(
  "reuses an organization period only explicitly: %s",
  async (mode) => {
    api.view.mockResolvedValue(
      view({ can_manage: mode !== "forbidden", policy: policy({ enabled: mode !== "disabled" }) }),
    );
    if (mode === "failure") api.preview.mockRejectedValueOnce(new Error("preview unavailable"));
    const changed = vi.fn();
    const draft = makeFormDraft(new Date("2098-12-20"), {
      title: "原文",
      company: "Company",
      reimbursement: "Reimburse",
    });
    show(
      <FormCycleReuse
        accessToken="session"
        organizationID="org"
        onBusyChange={vi.fn()}
        onChange={changed}
        disabled={false}
      />,
    );
    expect(api.view).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Use next organization period" }));
    if (mode === "success") {
      await waitFor(() => expect(changed).toHaveBeenCalledOnce());
      expect(changed.mock.calls[0][0]({ ...draft, title: "最新原文" })).toMatchObject({
        title: "最新原文",
        timezone: "Asia/Shanghai",
        period_start: "2099-01-15T09:30:00",
      });
    } else {
      await waitFor(() => expect(screen.queryByRole("button", { name: "Working…" })).not.toBeInTheDocument());
      expect(changed).not.toHaveBeenCalled();
      if (mode === "failure") expect(screen.getByRole("alert")).toHaveTextContent("preview unavailable");
      else
        expect(screen.getByRole("status")).toHaveTextContent(
          mode === "forbidden" ? /Only an organization budget administrator/ : /No enabled organization cycle/,
        );
    }
  },
);

/** 独立设置组件也防御未授权调用，普通成员即使人为挂载也不能提交预览；无后台请求。 */
it("does not submit when management permission is absent", async () => {
  show(
    <BudgetCycleSettings
      view={view({ can_manage: false, policy: policy() })}
      organizationID="org"
      accessToken="session"
      onSaved={vi.fn()}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Preview cycle" }));
  expect(api.preview).not.toHaveBeenCalled();
});

/** 全流程退出周期托管：只在服务端授权后出现按钮，明确填写后刷新显示成功，未默默恢复旧临时额度。 */
it("releases a stopped member through the overview and refreshes", async () => {
  api.view.mockResolvedValue(
    view({
      periods: [
        period({ status: "stopped", can_adjust: false, can_release: true, reason: "budget_cycle_scope_removed" }),
      ],
    }),
  );
  show(<BudgetCyclesPanel accessToken="session" organizationID="org" currentUserID="u1" />);
  await userEvent.click(await screen.findByRole("button", { name: "Return to cumulative budget" }));
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "250" } });
  await userEvent.type(screen.getByRole("textbox", { name: "Reason for this adjustment" }), "Permanent allowance");
  await userEvent.click(screen.getByRole("button", { name: "Return to cumulative budget" }));
  expect(await screen.findByText(/member now uses the specified cumulative budget/)).toBeInTheDocument();
  expect(api.view).toHaveBeenCalledTimes(2);
});

/** 大名单按页显示，跨页选择后取消会清除单独覆盖；搜索不到人给出空态，不自动扩大纳入范围。 */
it("paginates member selection and removes deselected overrides", async () => {
  const members = Array.from({ length: 21 }, (_, i) => ({
    id: `u${i}`,
    name: `Member ${i}`,
    email: `${i}@example.com`,
  }));
  api.view.mockResolvedValue(view({ members, policy: policy({ user_ids: ["u0"], overrides: [] }) }));
  await settings();
  await userEvent.click(screen.getByText(/Existing fixed renewals/));
  await userEvent.click(screen.getByRole("button", { name: "Next" }));
  await userEvent.click(screen.getByRole("checkbox", { name: "Include Member 20" }));
  fireEvent.change(screen.getByRole("spinbutton", { name: "Personal allowance for Member 20 (USD)" }), {
    target: { value: "50" },
  });
  await userEvent.click(screen.getByRole("checkbox", { name: "Include Member 20" }));
  await userEvent.click(screen.getByRole("checkbox", { name: "Include Member 20" }));
  expect(screen.getByRole("spinbutton", { name: "Personal allowance for Member 20 (USD)" })).toHaveValue(null);
  await userEvent.click(screen.getByRole("button", { name: "Previous" }));
  await userEvent.type(screen.getByRole("textbox", { name: "Search by name, email or member ID" }), "absent");
  expect(screen.getByText("No eligible members match this search.")).toBeInTheDocument();
});

/** 请求期间禁用字段并防重入，取消不会提交；无效金额不落库，后台等待由本例可控Promise解除。 */
it("locks adjustment submission and lets users cancel invalid drafts", async () => {
  const closed = vi.fn();
  show(<AdjustmentDialog period={period()} accessToken="session" onClose={closed} onSaved={vi.fn()} />);
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "" } });
  await userEvent.click(screen.getByRole("button", { name: "Save period adjustment" }));
  expect(screen.getByRole("alert")).toHaveTextContent("finite USD amount");
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(closed).toHaveBeenCalledOnce();
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "101" } });
  await userEvent.type(screen.getByRole("textbox", { name: "Reason for this adjustment" }), "reason");
  let resolve!: (value: { period: ReturnType<typeof period> }) => void;
  api.adjust.mockImplementationOnce(
    () =>
      new Promise((result) => {
        resolve = result;
      }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Save period adjustment" }));
  expect(screen.getByRole("spinbutton")).toBeDisabled();
  expect(screen.getByRole("button", { name: "Working…" })).toBeDisabled();
  resolve({ period: period() });
  await waitFor(() => expect(screen.getByRole("spinbutton")).toBeEnabled());
});

/** 验证等价时区归并、同起点不同结束日分离及历史授权收窄；纯内存样本不操作真实账本。 */
it("groups by both instants and rejects stale history permissions", () => {
  const live = period({ can_adjust: true });
  const matching = period({
    id: "other",
    start_at: "2099-01-15T09:30:00+08:00",
    can_adjust: true,
    can_release: true,
    status: "closed",
  });
  const shorter = period({ ...matching, id: "short", end_at: "2099-02-13T01:30:00Z" });
  const windows = periodWindows([live], [{ ...live, can_adjust: false }, matching, shorter]);
  expect(windows).toHaveLength(2);
  expect(windows[0].rows.map((p) => p.id)).toEqual(["p1", "other"]);
  expect(windows[0].rows[0].can_adjust).toBe(true);
  expect(windows[0].rows[1]).toMatchObject({ can_adjust: false, can_release: false });
  expect(windows[1].current).toBe(false);
  expect(periodWindows([], [])).toEqual([]);
  expect(statusKey(period({ reason: "cycle_waiting" }))).toBe("monthlyForms.studio.waiting");
  expect(statusKey(period({ reason: "cycle_failed" }))).toBe("monthlyForms.studio.failed");
  expect(statusKey(live)).toBe("budgetCycles.status.active");
});
/** 指定秒级起止与北京时间跨年边界，验证报表范围不受浏览器时区影响；测试不创建真实文件。 */
it("keeps report period boundaries in Beijing, including the December rollover", () => {
  expect(reportWindow({ start: "2026-12-15T12:28:07Z", end: "2027-01-15T12:28:03Z" })).toEqual({
    start: "2026-12-15T20:28:07",
    end: "2027-01-15T20:28:03",
  });
  expect(reportWindow(undefined, new Date("2026-12-31T16:01:00Z"))).toEqual({
    start: "2027-01-01T00:00:00",
    end: "2027-02-01T00:00:00",
  });
});

/** 预设已安排延迟停止的周期，确认进入页面不会误恢复；编辑后须预览，取消不发保存请求。使用组件测试公共钩子清理。 */
it("requires an explicit edit before resuming a scheduled stop", async () => {
  api.view.mockResolvedValue(view({ policy: policy({ stop_after: "2027-02-01T00:00:00Z" }) }));
  show(<BudgetCyclesPanel accessToken="session" organizationID="org" currentUserID="u1" task="settings" />);
  await userEvent.click(await screen.findByRole("button", { name: "Edit scheduled stop" }));
  expect(screen.getByText(/cancel the scheduled stop/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Save cycle settings" })).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "Keep scheduled stop" }));
  expect(screen.queryByRole("button", { name: "Save cycle settings" })).not.toBeInTheDocument();
  expect(api.save).not.toHaveBeenCalled();
});

/** 兼任管理员的本人账本仅展示同组织本人已有记录，去掉可操作标志且不改管理缓存，缺失身份时返回空，无外部状态。 */
it("makes a read-only personal subset without mutating administration data", () => {
  const sample = period({ can_release: true });
  const rows = [sample, period({ user_id: "other" }), period({ organization_id: "elsewhere" })];
  expect(personalPeriods(rows, "org", "u1")).toEqual([{ ...sample, can_release: false, can_adjust: false }]);
  expect(sample.can_adjust).toBe(true);
  expect(personalPeriods(rows, "org", "")).toEqual([]);
  expect(personalPeriods(rows, "", "u1")).toEqual([]);
});

/** 个人入口同时隔离当期、历史、授权名单、导出和团队设置。测试用管理员视图，卸载后清除缓存。 */
it("does not surface administrator functions or other members' period dates under My submissions", async () => {
  api.view.mockResolvedValue(
    view({ periods: [period(), period({ id: "secret", name: "Hidden user", user_id: "u2" })] }),
  );
  api.periods.mockResolvedValue({
    periods: [period({ id: "prior", status: "closed", user_id: "u2", start_at: "2080-01-01T00:00:00Z" })],
  });
  show(
    <BudgetCyclesPanel
      personal
      canExport
      task="overview"
      accessToken="session"
      organizationID="org"
      currentUserID="u1"
    />,
  );
  expect(await screen.findByText("My current period")).toBeVisible();
  await waitFor(() => expect(api.periods).toHaveBeenCalled());
  expect(screen.queryByText(/Hidden user|2080|Accessible member periods/)).not.toBeInTheDocument();
  expect(screen.getAllByRole("option")).toHaveLength(1);
  expect(
    screen.queryByRole("button", { name: /Export period report|Adjust this period|Release/ }),
  ).not.toBeInTheDocument();
  expect(screen.queryByRole("tab", { name: "Cycle settings" })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Refresh balances" }));
  await waitFor(() => expect(api.view).toHaveBeenCalledTimes(2));
});
