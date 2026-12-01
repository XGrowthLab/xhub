import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "@/i18n";
import { ApiError } from "@/lib/http/client";
import ReconciliationResolution, { type ResolutionEvent } from "./ReconciliationResolution";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/components/networking", () => ({
  getProxyBaseUrl: () => "",
  getGlobalLitellmHeaderName: () => "Authorization",
}));
vi.mock("@/lib/http/client", async (original) => ({
  ...(await original<typeof import("@/lib/http/client")>()),
  createApiClient: () => api,
}));
const event: ResolutionEvent = {
  id: "event-a",
  run_id: "run-a",
  finding_id: "finding-a",
  revision: 1,
  action: "accept_difference",
  previous_state: "open",
  state: "accepted",
  reason: "用户原始说明",
  actor: { id: "admin-a", kind: "session", name: "管理员原名" },
  created_at: "2026-12-01T12:00:00Z",
};
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
});
afterEach(cleanup);
/** 通过真实语言上下文切换，确保人工输入内容不被翻译。 */
function LanguageSwitch() {
  const { setLocale } = useI18n();
  return <button onClick={() => setLocale("en")}>EN</button>;
}

/** 验证初始读取、追加事件、版本和冻结身份显示；组件模拟接口边界，真实持久化另由 E2E 验证。 */
it("appends a reviewed explanation without changing original evidence", async () => {
  api.get.mockResolvedValue({ latest: null, data: [], next_before_revision: 0 });
  api.post.mockResolvedValue(event);
  const user = userEvent.setup();
  render(
    <I18nProvider initialLocale="zh-CN">
      <LanguageSwitch />
      <ReconciliationResolution accessToken="session" runId="run-a" findingId="finding-a" onClose={vi.fn()} />
    </I18nProvider>,
  );
  expect(await screen.findByText("尚无人工处理记录。")).toBeVisible();
  expect(screen.getByRole("option", { name: "重新打开" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "追加处理记录" })).toBeDisabled();
  await user.type(screen.getByLabelText("理由与依据"), "用户原始说明");
  await user.click(screen.getByRole("button", { name: "追加处理记录" }));
  expect(await screen.findByText("处理记录和审计已一并保存。")).toBeVisible();
  expect(api.post).toHaveBeenCalledWith("/reconciliation/runs/run-a/resolutions", {
    accessToken: "session",
    body: { finding_id: "finding-a", action: "accept_difference", reason: "用户原始说明", expected_revision: 0 },
  });
  await user.click(screen.getByRole("button", { name: "EN", exact: true }));
  expect(screen.getByText("Review state: Difference accepted · Revision 1")).toBeVisible();
  expect(screen.getByText("用户原始说明")).toBeVisible();
  expect(screen.getByText(/管理员原名 · 2026/)).toBeVisible();
  expect(screen.getByRole("option", { name: "Reopen review" })).not.toBeDisabled();
});

/** 验证并发版本冲突保留理由并读取新版本，审计失败不显示成功；未知内部错误正文永不显示。 */
it("refreshes conflicts and retains input on atomic storage failure", async () => {
  api.get
    .mockResolvedValueOnce({ latest: null, data: [], next_before_revision: 0 })
    .mockResolvedValue({ latest: event, data: [event], next_before_revision: 0 });
  api.post
    .mockRejectedValueOnce(
      new ApiError("private database error", 409, { error: { code: "reconciliation_resolution_conflict" } }),
    )
    .mockRejectedValueOnce(new ApiError("private audit error", 500, { error: { type: "reconciliation_storage" } }));
  const user = userEvent.setup();
  render(
    <I18nProvider initialLocale="en">
      <ReconciliationResolution accessToken="session" runId="run-a" findingId="finding-a" onClose={vi.fn()} />
    </I18nProvider>,
  );
  await screen.findByText("No manual review records yet.");
  await user.type(screen.getByLabelText("Reason and evidence"), "Keep this input");
  await user.click(screen.getByRole("button", { name: "Append review record" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Another administrator changed this review");
  await waitFor(() => expect(screen.getByText("Review state: Difference accepted · Revision 1")).toBeVisible());
  expect(screen.getByLabelText("Reason and evidence")).toHaveValue("Keep this input");
  await user.click(screen.getByRole("button", { name: "Append review record" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Review storage or audit logging failed");
  expect(api.post.mock.calls[1][1].body.expected_revision).toBe(1);
  expect(screen.queryByText(/private audit/)).not.toBeInTheDocument();
  expect(screen.queryByText("Review record saved with an audit entry.")).not.toBeInTheDocument();
});

/** 验证历史读取失败不允许提交，重试成功后分页保持最新版本；测试只清理 DOM，不创建账单。 */
it("fails closed when history is unreadable and loads bounded earlier pages", async () => {
  api.get
    .mockRejectedValueOnce(new ApiError("hidden", 403, {}))
    .mockResolvedValueOnce({
      latest: { ...event, revision: 2 },
      data: [{ ...event, id: "event-b", revision: 2 }],
      next_before_revision: 2,
    })
    .mockResolvedValueOnce({ latest: { ...event, revision: 2 }, data: [event], next_before_revision: 0 });
  const user = userEvent.setup();
  render(
    <I18nProvider initialLocale="en">
      <ReconciliationResolution accessToken="session" runId="run-a" findingId="finding-a" onClose={vi.fn()} />
    </I18nProvider>,
  );
  expect(await screen.findByRole("alert")).toHaveTextContent("Only platform administrators");
  expect(screen.queryByRole("button", { name: "Append review record" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Refresh review history" }));
  await user.click(await screen.findByRole("button", { name: "Load earlier records" }));
  await waitFor(() => expect(screen.getAllByText("用户原始说明")).toHaveLength(2));
  expect(api.get.mock.calls[2][1].query.before_revision).toBe(2);
  expect(screen.getByText("Review state: Difference accepted · Revision 2")).toBeVisible();
});
