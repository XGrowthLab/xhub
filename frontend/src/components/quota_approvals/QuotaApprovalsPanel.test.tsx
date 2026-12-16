import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/http/client";
import { clients, period, show } from "../../../tests/budgetCycleFixtures";
import {
  approvalContext,
  approvalPolicy,
  approvalRequest,
  approvalDelegation,
} from "../../../tests/quotaApprovalFixtures";
import QuotaApprovalsPanel from "./QuotaApprovalsPanel";
import QuotaPolicyEditor from "./PolicyEditor";
import QuotaRequestForm from "./RequestForm";
import QuotaRequestDetail from "./RequestDetail";
import QuotaDelegations from "./Delegations";
import { QuotaError, QuotaPersonSelect, QuotaStatusBadge, quotaTime } from "./Shared";

const api = vi.hoisted(() => ({
  context: vi.fn(),
  policy: vi.fn(),
  list: vi.fn(),
  detail: vi.fn(),
  create: vi.fn(),
  command: vi.fn(),
  delegations: vi.fn(),
  saveDelegation: vi.fn(),
}));
vi.mock("@/lib/http/quotaApprovals", () => ({ quotaApprovalAPI: api }));
beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
  api.context.mockResolvedValue(approvalContext());
  api.policy.mockResolvedValue(approvalPolicy({ revision: 3 }));
  api.list.mockResolvedValue({ requests: [approvalRequest()], next_cursor: "" });
  api.detail.mockResolvedValue(approvalRequest());
  api.create.mockResolvedValue(approvalRequest());
  api.command.mockResolvedValue(approvalRequest({ status: "applied", permissions: [] }));
  api.delegations.mockResolvedValue({ delegations: [] });
  api.saveDelegation.mockResolvedValue(approvalDelegation());
});
afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
});

/** 无规则、无周期、无申请权限分别说明，管理入口裁剪；模拟HTTP，DOM和缓存结束清理。 */
it.each([
  [{ enabled: false }, "The legacy request workflow is off. Use the list above for requests in the new workflow."],
  [{ periods: [] }, "There is no active allowance period available for a request."],
  [
    { can_request: false },
    "You do not have permission to request an increase. Ask an organization administrator to assign the appropriate role.",
  ],
])("explains unavailable requests %#", async (patch, message) => {
  api.context.mockResolvedValue(
    approvalContext({ ...patch, can_request: false, can_configure: false, can_delegate: false, can_reassign: false }),
  );
  show(<QuotaApprovalsPanel accessToken="s" organizationID="org" />);
  expect(await screen.findByText(message)).toBeVisible();
  expect(screen.queryByRole("button", { name: "Request an increase" })).not.toBeInTheDocument();
  expect(screen.queryByRole("tab", { name: "Approval rules" })).not.toBeInTheDocument();
  expect(screen.queryByRole("tab", { name: "Delegations" })).not.toBeInTheDocument();
});
/** 在有权限的测试组织中按命名页签查看申请，验证分页、切换和详情重新鉴权。公共钩子清理查询与 DOM。 */
it("loads cursor pages, switches views and opens reauthorized details", async () => {
  api.list.mockImplementation(async (_token, _org, view, before) => ({
    requests: [
      approvalRequest({ id: before ? "request2" : "request1", reason: before ? "second page" : "项目需要额度" }),
    ],
    next_cursor: !before && view === "mine" ? "request1" : "",
  }));
  show(<QuotaApprovalsPanel accessToken="s" organizationID="org" />);
  expect(await screen.findByRole("tablist", { name: "Allowance requests" })).toBeVisible();
  expect(screen.getByRole("tab", { name: "My requests" })).toHaveAttribute("aria-selected", "true");
  expect(await screen.findByText("员工 Alpha")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Load more requests" }));
  expect(await screen.findByText("second page")).toBeVisible();
  expect(api.list).toHaveBeenCalledWith("s", "org", "mine", "request1");
  await userEvent.click(screen.getByRole("tab", { name: "My approvals" }));
  await waitFor(() => expect(api.list).toHaveBeenCalledWith("s", "org", "inbox", ""));
  expect(screen.queryByText("second page")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("tab", { name: "Managed requests" }));
  await waitFor(() => expect(api.list).toHaveBeenCalledWith("s", "org", "managed", ""));
  await userEvent.click(screen.getByRole("button", { name: "View request" }));
  expect(await screen.findByRole("dialog", { name: "Request details" })).toBeVisible();
  expect(api.detail).toHaveBeenCalledWith("s", "org", "request1");
  const detail = within(screen.getByRole("dialog", { name: "Request details" }));
  expect(await detail.findByText("Requested increase")).toBeVisible();
  expect(
    detail
      .getAllByRole("definition")
      .map((item) => item.textContent)
      .slice(0, 3),
  ).toEqual(["$100.00", "$200.00", "$100.00"]);
  await userEvent.click(screen.getByRole("button", { name: "Close", exact: true }));
  await userEvent.click(screen.getByRole("tab", { name: "Approval rules" }));
  expect(await screen.findByText(/policy changes affect new requests/i)).toBeVisible();
  await userEvent.click(screen.getByRole("tab", { name: "Delegations" }));
  expect(await screen.findByText("No delegations configured.")).toBeVisible();
});
/** 申请目标和原因必填；中文/英文切换保留原文，提交使用后台周期修订号，成功打开详情。 */
it("submits a bilingual request without rewriting input", async () => {
  show(<QuotaApprovalsPanel accessToken="s" organizationID="org" />);
  await userEvent.click(await screen.findByRole("button", { name: "Request an increase" }));
  expect(screen.getByRole("dialog")).toHaveTextContent("$100.00");
  await userEvent.click(screen.getByRole("button", { name: "Submit request" }));
  expect(screen.getByRole("alert")).toHaveTextContent(/greater than the current allowance/);
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "250" } });
  await userEvent.click(screen.getByRole("button", { name: "Submit request" }));
  expect(screen.getByRole("alert")).toHaveTextContent("Enter a reason.");
  fireEvent.change(screen.getByRole("textbox", { name: "Reason" }), { target: { value: "项目说明 preserve" } });
  fireEvent.click(screen.getByRole("button", { name: "中文", hidden: true }));
  expect(screen.getByRole("textbox", { name: "原因" })).toHaveValue("项目说明 preserve");
  await userEvent.click(screen.getByRole("button", { name: "提交申请" }));
  expect(await screen.findByRole("dialog", { name: "申请详情" })).toBeVisible();
  expect(api.create).toHaveBeenCalledWith(
    "s",
    "org",
    expect.objectContaining({ target_budget: 250, period_id: "p1", period_revision: 1, reason: "项目说明 preserve" }),
  );
});
/** 模拟普通 HTTP 仅能用随机字节，验证未知结果重试复用 UUID、草稿变更才换键及冲突字段；afterEach 恢复环境和缓存。 */
it("preserves failed-command idempotency and exact error fields", async () => {
  vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
  api.create.mockRejectedValue(
    new ApiError("conflict", 409, { error: { code: "quota_approval_conflict", param: "period_revision" } }),
  );
  const close = vi.fn();
  show(<QuotaRequestForm period={period()} accessToken="s" organizationID="org" onClose={close} onSaved={vi.fn()} />);
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "200" } });
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "original" } });
  await userEvent.click(screen.getByRole("button", { name: "Submit request" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("period_revision");
  const key = api.create.mock.calls[0][2].idempotency_key;
  expect(key).toMatch(approvalUUID);
  await userEvent.click(screen.getByRole("button", { name: "Submit request" }));
  expect(api.create.mock.calls[1][2].idempotency_key).toBe(key);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "changed" } });
  await userEvent.click(screen.getByRole("button", { name: "Submit request" }));
  expect(api.create.mock.calls[2][2].idempotency_key).not.toBe(key);
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(close).toHaveBeenCalledOnce();
});
const approvalUUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** 普通 HTTP 下验证多个审批节点的标识独立、条件与双语名称保留，失败不放行；afterEach 恢复浏览器环境。 */
it("edits sequential approval conditions and explicit approvers", async () => {
  vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
  const saved = vi.fn();
  show(
    <QuotaPolicyEditor
      context={approvalContext({ policy: null })}
      accessToken="s"
      organizationID="org"
      onSaved={saved}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Save approval rules" }));
  expect(screen.getByRole("alert")).toHaveTextContent(/Complete every step/);
  await userEvent.click(screen.getByRole("button", { name: "Add approval step" }));
  const first = screen.getByRole("group", { name: "Approval step 1" });
  fireEvent.change(within(first).getByLabelText("Step name"), { target: { value: "部门自定义" } });
  fireEvent.change(within(first).getByLabelText("Approver source"), { target: { value: "team_admin" } });
  await userEvent.click(screen.getByRole("button", { name: "Add approval step" }));
  const second = screen.getByRole("group", { name: "Approval step 2" });
  fireEvent.change(within(second).getByLabelText("Step name"), { target: { value: "Final" } });
  fireEvent.change(within(second).getByLabelText("When this step is required"), { target: { value: "gte" } });
  fireEvent.change(within(second).getByLabelText("Comparison"), { target: { value: "delta" } });
  fireEvent.change(within(second).getByLabelText("Threshold (USD)"), { target: { value: "2000" } });
  fireEvent.change(within(second).getByLabelText("Assigned approver"), { target: { value: "reviewer" } });
  fireEvent.click(screen.getByRole("button", { name: "中文", hidden: true }));
  expect(screen.getAllByLabelText("节点名称")[0]).toHaveValue("部门自定义");
  await userEvent.click(screen.getByRole("button", { name: "保存审批规则" }));
  expect(saved).toHaveBeenCalled();
  const ids = api.policy.mock.calls[0][2].steps.map((step: { id: string }) => step.id);
  expect(new Set(ids).size).toBe(2);
  for (const id of ids) expect(id).toMatch(approvalUUID);
  expect(api.policy).toHaveBeenCalledWith(
    "s",
    "org",
    expect.objectContaining({
      steps: [
        expect.objectContaining({ when: "always", approver_type: "team_admin" }),
        expect.objectContaining({ metric: "delta", when: "gte", threshold: 2000, approver_id: "reviewer" }),
      ],
    }),
  );
});
/** 删除第一节点后新的首节点强制always；服务器失败保留修改内容，开关不自动改变后台。 */
it("keeps failed policy drafts and retains a mandatory first step", async () => {
  api.policy.mockRejectedValue(new Error("exact backend problem"));
  const policy = approvalPolicy();
  policy.steps.push({ ...policy.steps[0], id: "s2", name: "Second", when: "gt", threshold: 2000 });
  show(
    <QuotaPolicyEditor context={approvalContext({ policy })} accessToken="s" organizationID="org" onSaved={vi.fn()} />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Remove step 1" }));
  expect(screen.getByLabelText("When this step is required")).toHaveValue("always");
  await userEvent.click(screen.getByRole("checkbox", { name: "Enable allowance requests" }));
  await userEvent.click(screen.getByRole("checkbox", { name: "Send inbox reminders and result notifications" }));
  await userEvent.click(screen.getByRole("button", { name: "Save approval rules" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("exact backend problem");
  expect(screen.getByLabelText("Step name")).toHaveValue("Second");
});
/** 普通 HTTP 下审批和改派验证幂等键，其他命令覆盖原生生成器。验证授权与原因要求，afterEach 恢复环境。 */
it.each(["approve", "reject", "withdraw", "retry", "reassign"] as const)(
  "executes only the authorized %s command",
  async (command) => {
    if (command === "approve" || command === "reassign") {
      vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
    }
    const labels = {
      approve: "Approve",
      reject: "Reject",
      withdraw: "Withdraw request",
      retry: "Retry applying allowance",
      reassign: "Reassign approver",
    };
    api.detail.mockResolvedValue(approvalRequest({ permissions: [command] }));
    const changed = vi.fn();
    show(
      <QuotaRequestDetail
        accessToken="s"
        organizationID="org"
        requestID="request1"
        context={approvalContext()}
        onClose={vi.fn()}
        onChanged={changed}
      />,
    );
    await userEvent.click(await screen.findByRole("button", { name: labels[command], exact: true }));
    if (command !== "approve") {
      await userEvent.click(screen.getByRole("button", { name: "Confirm action" }));
      expect(screen.getByRole("alert")).toBeVisible();
    }
    if (command === "reassign")
      fireEvent.change(screen.getByLabelText("Assigned approver"), { target: { value: "delegate" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Reason" }), { target: { value: "decision original" } });
    await userEvent.click(screen.getByRole("button", { name: "Confirm action" }));
    await waitFor(() => expect(changed).toHaveBeenCalledOnce());
    expect(api.command).toHaveBeenCalledWith(
      "s",
      "org",
      "request1",
      expect.objectContaining({
        command,
        idempotency_key: expect.stringMatching(approvalUUID),
        revision: 1,
        reason: "decision original",
        approver_id: command === "reassign" ? "delegate" : "",
      }),
    );
  },
);
/** 执行失败有具体预算原因，代理处理人和历史可见；失败重试不伪装成功，取消确认不产生新写入。 */
it("shows failed application and keeps detailed action failures", async () => {
  api.detail.mockResolvedValue(
    approvalRequest({
      status: "execution_failed",
      failure_code: "budget_cycle_allocation",
      permissions: ["retry"],
      steps: [
        {
          ...approvalRequest().steps[0],
          status: "approved",
          acted_by: "delegate",
          acted_name: "Delegate",
          delegation_id: "d",
          reason: "accepted",
        },
      ],
    }),
  );
  api.command.mockRejectedValue(new Error("precise failure"));
  show(
    <QuotaRequestDetail
      accessToken="s"
      organizationID="org"
      requestID="request1"
      context={approvalContext()}
      onClose={vi.fn()}
      onChanged={vi.fn()}
    />,
  );
  expect(await screen.findByText("Could not apply allowance")).toBeVisible();
  expect(screen.getByText(/exceeds existing budget allocation rules/)).toBeVisible();
  expect(screen.getByText(/Handled by: Delegate/)).toBeVisible();
  await userEvent.click(screen.getByText("Activity"));
  expect(screen.getByText("Submitted · 员工 Alpha")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Retry applying allowance" }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "retry" } });
  await userEvent.click(screen.getByRole("button", { name: "Confirm action" }));
  expect(await screen.findByText("precise failure")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
});
/** 代理创建明确北京时间、范围与双方，撤销保留记录；验证拒绝不会发送残缺命令，结束仅清理模拟缓存。 */
it("creates scoped delegations and explicitly revokes them", async () => {
  api.delegations.mockResolvedValue({ delegations: [approvalDelegation()] });
  show(<QuotaDelegations context={approvalContext()} accessToken="s" organizationID="org" />);
  await userEvent.click(screen.getByRole("button", { name: "Add delegation" }));
  await userEvent.click(screen.getByRole("button", { name: "Save delegation" }));
  expect(screen.getByRole("alert")).toHaveTextContent(/Choose different people/);
  fireEvent.change(screen.getByLabelText("Original approver"), { target: { value: "reviewer" } });
  fireEvent.change(screen.getByLabelText("Delegate"), { target: { value: "delegate" } });
  fireEvent.change(screen.getByLabelText("Starts at (Beijing time)"), { target: { value: "2099-01-01T12:30" } });
  fireEvent.change(screen.getByLabelText("Ends at (Beijing time, exclusive)"), {
    target: { value: "2099-02-01T12:30" },
  });
  await userEvent.click(screen.getByRole("checkbox", { name: "All authorized teams in this organization" }));
  await userEvent.click(screen.getByRole("checkbox", { name: "Engineering" }));
  await userEvent.click(screen.getByRole("button", { name: "Save delegation" }));
  expect(await screen.findByText("Delegation saved.")).toBeVisible();
  expect(api.saveDelegation).toHaveBeenCalledWith(
    "s",
    "org",
    null,
    expect.objectContaining({
      starts_at: "2099-01-01T04:30:00.000Z",
      ends_at: "2099-02-01T04:30:00.000Z",
      team_ids: ["team"],
    }),
  );
  await userEvent.click(screen.getByRole("button", { name: "Edit or revoke delegation" }));
  await userEvent.click(screen.getByRole("checkbox", { name: "Enable this delegation" }));
  await userEvent.click(screen.getByRole("button", { name: "Save delegation" }));
  expect(await screen.findByText("Delegation revoked.")).toBeVisible();
  expect(api.saveDelegation).toHaveBeenLastCalledWith(
    "s",
    "org",
    "delegation1",
    expect.objectContaining({ enabled: false, revision: 1 }),
  );
});
/** 局部代理管理员不能选全组织；空团队范围阻止保存，后台失败保留草稿方便纠正。 */
it("does not widen scoped delegation permission", async () => {
  api.delegations.mockResolvedValue({ delegations: [approvalDelegation()] });
  api.saveDelegation.mockRejectedValue(new Error("scope denied"));
  show(
    <QuotaDelegations
      context={approvalContext({ permissions: [{ action: "quota.delegate", team_ids: ["team"] }] })}
      accessToken="s"
      organizationID="org"
    />,
  );
  await userEvent.click(await screen.findByRole("button", { name: "Edit or revoke delegation" }));
  expect(screen.queryByRole("checkbox", { name: "All authorized teams in this organization" })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("checkbox", { name: "Engineering" }));
  await userEvent.click(screen.getByRole("button", { name: "Save delegation" }));
  expect(screen.getByRole("alert")).toHaveTextContent(/team scope/);
  await userEvent.click(screen.getByRole("checkbox", { name: "Engineering" }));
  await userEvent.click(screen.getByRole("button", { name: "Save delegation" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("scope denied");
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});
/** 旧通知链接丢失权限显示拒绝；显式刷新只请求同一资源，不从其他申请拿详情。 */
it("reauthorizes deep links and supports explicit read retry", async () => {
  api.detail
    .mockRejectedValueOnce(new ApiError("denied", 403, { error: { code: "monthly_forbidden" } }))
    .mockResolvedValue(approvalRequest({ permissions: [] }));
  show(<QuotaApprovalsPanel accessToken="s" organizationID="org" initialRequestID="request1" />);
  const dialog = await screen.findByRole("dialog", { name: "Request details" });
  expect(await within(dialog).findByRole("alert")).toHaveTextContent(/cannot perform this action/);
  await userEvent.click(within(dialog).getByRole("button", { name: "Refresh" }));
  expect(await within(dialog).findByText(/Department review/)).toBeVisible();
  expect(within(dialog).queryByRole("button", { name: "Approve" })).not.toBeInTheDocument();
});
/** 错误不等于空列表；修复读取后显示空待办，界面刷新不发送写命令。 */
it("distinguishes errors from empty inboxes", async () => {
  api.context.mockRejectedValueOnce(new Error("context unavailable")).mockResolvedValue(approvalContext());
  api.list.mockResolvedValue({ requests: [], next_cursor: "" });
  show(<QuotaApprovalsPanel accessToken="s" organizationID="org" />);
  expect(await screen.findByRole("alert")).toHaveTextContent("context unavailable");
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(await screen.findByText("No requests yet.")).toBeVisible();
  await userEvent.click(screen.getByRole("tab", { name: "My approvals" }));
  expect(await screen.findByText("No requests currently need your attention.")).toBeVisible();
});
/** 未知状态、错误保留诊断且非法时间有占位，已知状态有可见文本；不以颜色独自表达结果。 */
it("preserves unknown diagnostics and handles invalid dates", () => {
  show(
    <>
      <QuotaStatusBadge status="unknown_state" />
      <QuotaStatusBadge status="applied" />
      <QuotaError
        error={new ApiError("original unknown detail", 409, { error: { code: "unknown_code", param: "field" } })}
      />
    </>,
  );
  expect(screen.getByText("Unrecognized status: unknown_state")).toBeVisible();
  expect(screen.getByText("Applied")).toBeVisible();
  expect(screen.getByRole("alert")).toHaveTextContent("original unknown detail");
  expect(quotaTime("bad", "en", "unavailable")).toBe("unavailable");
});

/** 详情读取后实时撤权时，失败响应必须撤下旧内容及动作；不让React Query保留data泄露缓存，结束清理DOM。 */
it("hides previously loaded request details after access revocation", async () => {
  api.detail.mockResolvedValue(approvalRequest({ permissions: ["approve"] }));
  show(
    <QuotaRequestDetail
      accessToken="s"
      organizationID="org"
      requestID="request1"
      context={approvalContext()}
      onClose={vi.fn()}
      onChanged={vi.fn()}
    />,
  );
  expect(await screen.findByRole("button", { name: "Approve", exact: true })).toBeVisible();
  api.detail.mockRejectedValue(new ApiError("denied", 403, { error: { code: "monthly_forbidden" } }));
  await act(async () => {
    await clients.at(-1)!.invalidateQueries({ queryKey: ["quota-request", "s", "org", "request1"] });
  });
  expect(await screen.findByRole("alert")).toHaveTextContent("Your account cannot perform this action");
  expect(screen.queryByRole("button", { name: "Approve", exact: true })).not.toBeInTheDocument();
  expect(screen.queryByText("员工 Alpha")).not.toBeInTheDocument();
});

/** 组织角色撤销后上下文刷新失败时，规则编辑器和候选人立即撤下，不继续用旧授权操作。 */
it("removes management forms when refreshed context is denied", async () => {
  show(<QuotaApprovalsPanel accessToken="s" organizationID="org" />);
  await userEvent.click(await screen.findByRole("tab", { name: "Approval rules" }));
  expect(screen.getByRole("button", { name: "Save approval rules" })).toBeVisible();
  api.context.mockRejectedValue(new ApiError("denied", 403, { error: { code: "monthly_forbidden" } }));
  await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Your account cannot perform this action");
  expect(screen.queryByRole("button", { name: "Save approval rules" })).not.toBeInTheDocument();
});

/** 多团队负责人选择器只显示一次姓名邮箱，排除申请人仍有效；真实控件以角色标签验证，结束清理DOM。 */
it("shows each person once in scoped approver options", () => {
  const member = { id: "reviewer", name: "Reviewer", email: "reviewer@example.com", team_id: "one" };
  show(
    <QuotaPersonSelect
      label="Approver"
      value=""
      onChange={vi.fn()}
      members={[member, { ...member, team_id: "two" }, { id: "self", name: "Self", email: "self@example.com" }]}
      exclude="self"
    />,
  );
  expect(screen.getAllByRole("option", { name: "Reviewer · reviewer@example.com" })).toHaveLength(1);
  expect(screen.queryByRole("option", { name: /Self/ })).not.toBeInTheDocument();
});

/** 清空条件门槛再改为always时隐藏字段不得留下NaN；保存发送明确0，避免不可见校验阻塞正常规则。 */
it("clears an unused threshold when changing a step to always", async () => {
  const policy = approvalPolicy();
  policy.steps.push({ ...policy.steps[0], id: "s2", name: "Final", when: "gt", threshold: 2000 });
  show(
    <QuotaPolicyEditor context={approvalContext({ policy })} accessToken="s" organizationID="org" onSaved={vi.fn()} />,
  );
  const second = screen.getByRole("group", { name: "Approval step 2" });
  fireEvent.change(within(second).getByLabelText("Threshold (USD)"), { target: { value: "" } });
  fireEvent.change(within(second).getByLabelText("When this step is required"), { target: { value: "always" } });
  expect(within(second).queryByLabelText("Threshold (USD)")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Save approval rules" }));
  expect(api.policy).toHaveBeenCalledWith(
    "s",
    "org",
    expect.objectContaining({ steps: [expect.anything(), expect.objectContaining({ when: "always", threshold: 0 })] }),
  );
});
