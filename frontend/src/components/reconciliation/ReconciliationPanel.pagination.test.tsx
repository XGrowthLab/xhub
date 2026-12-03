import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
import { ApiError } from "@/lib/http/client";
import ReconciliationPanel from "./ReconciliationPanel";
import type { Run } from "./types";
// 本文件隔离表单/历史行为；自然账期读取由 ReconciliationPeriod.test.tsx 与真实 E2E 验证。
vi.mock("./ReconciliationPeriod", () => ({ default: () => null }));
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), request: vi.fn(), delete: vi.fn() }));
vi.mock("@/components/networking", () => ({
  getProxyBaseUrl: () => "",
  getGlobalLitellmHeaderName: () => "Authorization",
}));
vi.mock("@/lib/http/client", async (original) => ({
  ...(await original<typeof import("@/lib/http/client")>()),
  createApiClient: () => api,
}));
const jobCallbacks = vi.hoisted(() => ({ onRun: (_run: Run) => {}, onStart: () => {} }));
vi.mock("./ReconciliationJobs", () => ({
  /** 捕获采集回调供历史选择测试触发，不运行轮询；真实队列由Jobs与E2E单独验证。 */
  default: (callbacks: typeof jobCallbacks) => {
    Object.assign(jobCallbacks, callbacks);
    return null;
  },
}));
vi.mock("./PricingCoveragePanel", () => ({ default: () => null }));
const sources = ["a", "b"].map((id) => ({
  id,
  name: "Supplier " + id,
  platform: "newapi",
  base_url: "https://example.invalid",
  account_id: "7",
  supplier_ids: [id],
  upstream_key_ids: [],
  timezone: "UTC",
  has_credential: false,
}));
const first = {
  totals: { xhub_usd: "0", supplier_usd: "0", difference_usd: "0", unknown_amounts: 0 },
  findings: [],
  id: "first",
  created_at: "first",
  source_id: "a",
  from: "first",
  to: "end",
  record_count: 1,
};
const older = { id: "older", created_at: "older", source_id: "a", from: "older", to: "end", record_count: 1 };
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
});
afterEach(cleanup);

/** 验证采集记录通过显式弹窗翻页；首页不预读完整批次，分页失败保留选择与可重试，结束清理DOM。 */
it.each(["zh-CN", "en"] as const)(
  "loads saved summaries without eager evidence and retries paging in %s",
  async (locale) => {
    let fails = true;
    const en = locale === "en";
    api.get.mockImplementation(async (path: string, options: { query?: { cursor?: string } }) => {
      if (path.endsWith("/review-summary")) return { run_id: path.split("/")[3], resolutions: {}, scope_reasons: {} };
      if (path === "/reconciliation/sources") return { data: sources };
      if (path === "/credentials") return { data: [] };
      if (path === "/reconciliation/runs/first") return first;
      if (!options.query?.cursor) return { data: [first], next_cursor: "cursor-a" };
      if (fails) throw new ApiError("storage", 500, { error: { type: "reconciliation_storage" } });
      return { data: [first, older] };
    });
    const user = userEvent.setup();
    render(
      <I18nProvider initialLocale={locale}>
        <ReconciliationPanel accessToken="fixture" />
      </I18nProvider>,
    );
    await screen.findByRole("option", { name: "Supplier a" });
    expect(screen.queryByRole("combobox", { name: en ? "Reconciliation runs" : "对账批次" })).not.toBeInTheDocument();
    expect(api.get.mock.calls.some(([path]) => path === "/reconciliation/runs/first")).toBe(false);
    await user.click(screen.getByRole("button", { name: en ? "Saved collections" : "采集记录" }));
    const more = en ? "Load more runs" : "加载更多批次";
    await user.click(await screen.findByRole("button", { name: more }));
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.getByRole("option", { name: /first/ })).toBeVisible();
    fails = false;
    await user.click(screen.getByRole("button", { name: more }));
    expect(await screen.findByRole("option", { name: /older/ })).toBeVisible();
    expect(screen.getAllByRole("option", { name: /first/ })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: more })).not.toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith(
      "/reconciliation/runs",
      expect.objectContaining({ query: { source_id: "a", cursor: "cursor-a" } }),
    );
    await user.click(screen.getByRole("button", { name: en ? "View selected snapshot" : "查看所选记录" }));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith("/reconciliation/runs/first", expect.anything()));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  },
);

/** 关闭历史弹窗后切换供应商，迟到分页响应不得污染新来源；受控Promise释放后清理DOM。 */
it("ignores an older page after switching supplier", async () => {
  let release: (value: unknown) => void = () => {};
  api.get.mockImplementation(async (path: string, options: { query?: { source_id?: string; cursor?: string } }) => {
    if (path === "/reconciliation/sources") return { data: sources };
    if (path === "/credentials") return { data: [] };
    if (options.query?.cursor)
      return new Promise((resolve) => {
        release = resolve;
      });
    return options.query?.source_id === "a" ? { data: [first], next_cursor: "cursor-a" } : { data: [] };
  });
  const user = userEvent.setup();
  render(
    <I18nProvider initialLocale="en">
      <ReconciliationPanel accessToken="fixture" />
    </I18nProvider>,
  );
  await user.click(await screen.findByRole("button", { name: "Saved collections" }));
  await user.click(await screen.findByRole("button", { name: "Load more runs" }));
  await user.keyboard("{Escape}");
  await user.selectOptions(screen.getByRole("combobox", { name: "Source" }), "b");
  await user.click(screen.getByRole("button", { name: "Saved collections" }));
  await waitFor(() => expect(screen.getByText("No runs for this source yet.", { selector: "p" })).toBeVisible());
  await act(async () => {
    release({ data: [older], next_cursor: "cursor-old" });
  });
  const history = screen.getByRole("region", { name: "Reconciliation runs" });
  expect(within(history).queryByRole("button", { name: "Load more runs" })).not.toBeInTheDocument();
  expect(within(history).queryByRole("option", { name: /older/ })).not.toBeInTheDocument();
});

/** 手动读取第二页历史后刷新首屏仍保留固定证据和新游标；新采集不覆盖阅读位置，显式采集才跟随。 */
it("preserves a pinned second-page record and refreshed pagination cursor", async () => {
  const historic = { ...first, ...older };
  const latest = { ...first, id: "latest", created_at: "latest" };
  let refreshing = false;
  let finishRefresh: (value: unknown) => void = () => {};
  api.get.mockImplementation(async (path: string, options: { query?: { cursor?: string } }) => {
    if (path.endsWith("/review-summary")) return { run_id: path.split("/")[3], resolutions: {}, scope_reasons: {} };
    if (path === "/reconciliation/sources") return { data: [sources[0]] };
    if (path === "/credentials") return { data: [] };
    if (path === "/reconciliation/runs/older") return historic;
    if (options.query?.cursor) return { data: [historic], next_cursor: "old-page-cursor" };
    if (refreshing)
      return new Promise((resolve) => {
        finishRefresh = resolve;
      });
    return { data: [first], next_cursor: "first-page-cursor" };
  });
  const user = userEvent.setup();
  render(
    <I18nProvider initialLocale="en">
      <ReconciliationPanel accessToken="fixture" />
    </I18nProvider>,
  );
  await user.click(await screen.findByRole("button", { name: "Saved collections" }));
  await user.click(await screen.findByRole("button", { name: "Load more runs" }));
  await user.selectOptions(screen.getByRole("combobox", { name: "Reconciliation runs" }), "older");
  expect(api.get.mock.calls.some(([path]) => path === "/reconciliation/runs/older")).toBe(false);
  await user.click(screen.getByRole("button", { name: "View selected snapshot" }));
  await waitFor(() => expect(api.get).toHaveBeenCalledWith("/reconciliation/runs/older", expect.anything()));
  refreshing = true;
  act(() => jobCallbacks.onRun(latest as Run));
  await user.click(screen.getByRole("button", { name: "Saved collections" }));
  expect(screen.getByRole("button", { name: "Load more runs" })).toBeDisabled();
  await act(async () => finishRefresh({ data: [latest, first], next_cursor: "new-page-cursor" }));
  const selector = screen.getByRole("combobox", { name: "Reconciliation runs" });
  await waitFor(() => expect(selector).toBeEnabled());
  expect(selector).toHaveValue("older");
  await user.click(screen.getByRole("button", { name: "Load more runs" }));
  expect(api.get).toHaveBeenLastCalledWith(
    "/reconciliation/runs",
    expect.objectContaining({ query: { source_id: "a", cursor: "new-page-cursor" } }),
  );
  await user.keyboard("{Escape}");
  act(() => {
    jobCallbacks.onStart();
    jobCallbacks.onRun(latest as Run);
  });
  await user.click(screen.getByRole("button", { name: "Saved collections" }));
  // 新任务只改变当前结果，用户仍可用同一弹窗选择旧项；最新摘要必须可定位。
  expect(screen.getByRole("option", { name: /Created latest/ })).toBeInTheDocument();
});
