import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
import { ApiError } from "@/lib/http/client";
import ReconciliationPanel from "./ReconciliationPanel";
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), request: vi.fn(), delete: vi.fn() }));
vi.mock("@/components/networking", () => ({
  getProxyBaseUrl: () => "",
  getGlobalLitellmHeaderName: () => "Authorization",
}));
vi.mock("@/lib/http/client", async (original) => ({
  ...(await original<typeof import("@/lib/http/client")>()),
  createApiClient: () => api,
}));
vi.mock("./ReconciliationJobs", () => ({ default: () => null }));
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
const first = { id: "first", source_id: "a", from: "first", to: "end", record_count: 1 };
const older = { id: "older", source_id: "a", from: "older", to: "end", record_count: 1 };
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
    if (path === "/reconciliation/sources") return { data: sources };
    if (path === "/credentials") return { data: [] };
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
  expect(screen.getByRole("button", { name: "first – end · 1" })).toBeVisible();
  fails = false;
  await user.click(screen.getByRole("button", { name: label }));
  expect(await screen.findByRole("button", { name: "older – end · 1" })).toBeVisible();
  expect(screen.getAllByRole("button", { name: "first – end · 1" })).toHaveLength(1);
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
  const select = await screen.findByRole("combobox", { name: "Source" });
  await user.selectOptions(select, "a");
  await user.click(await screen.findByRole("button", { name: "Load more runs" }));
  await user.selectOptions(select, "b");
  await waitFor(() => expect(screen.getByText("No runs for this source yet.")).toBeVisible());
  await act(async () => {
    release({ data: [older], next_cursor: "cursor-old" });
  });
  const history = screen.getByRole("region", { name: "Reconciliation runs" });
  expect(within(history).queryByRole("button")).not.toBeInTheDocument();
});
