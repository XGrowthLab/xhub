import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
import { ApiError } from "@/lib/http/client";
import ReconciliationPanel from "./ReconciliationPanel";
import type { Run } from "./types";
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
/** 验证双语显式翻页、请求游标、失败后保留第一页和可重试；组件模拟只测契约，真实PG与浏览器另测。 */
it.each(["zh-CN", "en"] as const)("loads older runs with a recoverable page failure in %s", async (locale) => {
  let fails = true;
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
  await user.selectOptions(await screen.findByRole("combobox", { name: locale === "en" ? "Source" : "数据源" }), "a");
  const label = locale === "en" ? "Load more runs" : "加载更多批次";
  await user.click(await screen.findByRole("button", { name: label }));
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(screen.getByRole("option", { name: /first/ })).toBeVisible();
  fails = false;
  await user.click(screen.getByRole("button", { name: label }));
  expect(await screen.findByRole("option", { name: /older/ })).toBeVisible();
  expect(screen.getAllByRole("option", { name: /first/ })).toHaveLength(1);
  expect(screen.queryByRole("button", { name: label })).not.toBeInTheDocument();
  expect(api.get).toHaveBeenCalledWith(
    "/reconciliation/runs",
    expect.objectContaining({ query: { source_id: "a", cursor: "cursor-a" } }),
  );
});
/** 验证切换来源后忽略迟到分页结果及其游标，不把供应商A的证据混入B；受控Promise结束后清理DOM。 */
it("ignores an older page after switching supplier", async () => {
  let release: (value: unknown) => void = () => {};
  api.get.mockImplementation(async (path: string, options: { query?: { source_id?: string; cursor?: string } }) => {
    if (path.endsWith("/review-summary")) return { run_id: path.split("/")[3], resolutions: {}, scope_reasons: {} };
    if (path === "/reconciliation/sources") return { data: sources };
    if (path === "/credentials") return { data: [] };
    if (path === "/reconciliation/runs/first") return first;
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
  const select = await screen.findByRole("combobox", { name: "Source" });
  await user.selectOptions(select, "a");
  await user.click(await screen.findByRole("button", { name: "Load more runs" }));
  await user.selectOptions(select, "b");
  await waitFor(() => expect(screen.getByText("No runs for this source yet.", { selector: "p" })).toBeVisible());
  await act(async () => {
    release({ data: [older], next_cursor: "cursor-old" });
  });
  const history = screen.getByRole("region", { name: "Reconciliation runs" });
  expect(within(history).queryByRole("button")).not.toBeInTheDocument();
});

/** 手动选定历史批次后新采集只更新下拉列表；显式再采集才跟随结果，测试结束清理DOM，无账务写入。 */
it("keeps a manually selected run until an explicit collection starts", async () => {
  const historic = { ...first, ...older };
  const collected = { ...first, id: "collected", created_at: "collected", from: "collected" };
  api.get.mockImplementation(async (path: string) => {
    if (path.endsWith("/review-summary")) return { run_id: path.split("/")[3], resolutions: {}, scope_reasons: {} };
    if (path === "/reconciliation/sources") return { data: [sources[0]] };
    if (path === "/credentials") return { data: [] };
    if (path === "/reconciliation/runs/first") return first;
    if (path === "/reconciliation/runs/older") return historic;
    return { data: [first, historic] };
  });
  const user = userEvent.setup();
  render(
    <I18nProvider initialLocale="en">
      <ReconciliationPanel accessToken="fixture" />
    </I18nProvider>,
  );
  const selector = await screen.findByRole("combobox", { name: "Reconciliation runs" });
  await waitFor(() => expect(selector).toHaveValue("first"));
  await user.selectOptions(selector, "older");
  await waitFor(() => expect(selector).toHaveValue("older"));
  act(() => jobCallbacks.onRun(collected as Run));
  expect(selector).toHaveValue("older");
  expect(screen.getByRole("option", { name: /Created collected/ })).toBeInTheDocument();
  act(() => {
    jobCallbacks.onStart();
    jobCallbacks.onRun(collected as Run);
  });
  expect(selector).toHaveValue("collected");
});
