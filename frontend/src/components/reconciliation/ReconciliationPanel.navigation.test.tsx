import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
import ReconciliationPanel from "./ReconciliationPanel";
import { defaultPeriodDate } from "./period";
import type { Source } from "./types";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), request: vi.fn(), delete: vi.fn() }));
vi.mock("@/components/networking", () => ({
  getProxyBaseUrl: () => "",
  getGlobalLitellmHeaderName: () => "Authorization",
}));
vi.mock("@/lib/http/client", async (original) => ({
  ...(await original<typeof import("@/lib/http/client")>()),
  createApiClient: () => api,
}));

const sources: Source[] = ["a", "b"].map((id) => ({
  id,
  name: `Supplier ${id}`,
  platform: "newapi",
  base_url: "https://example.invalid",
  account_id: "7",
  supplier_ids: [id],
  upstream_key_ids: ["3"],
  timezone: "UTC",
  has_credential: true,
}));

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
  api.get.mockImplementation(async (path: string, options?: { query?: { date: string; granularity: string } }) => {
    if (path === "/reconciliation/sources") return { data: sources };
    if (path.endsWith("/schedule")) return { enabled: false, hour: 2, lookback_days: 3 };
    if (path.endsWith("/period")) {
      const query = options!.query!;
      const from = query.date + "T00:00:00Z";
      const to = query.date + "T23:59:59Z";
      return {
        source_id: path.split("/")[3],
        scope_revision: "fixture",
        period: { ...query, timezone: "UTC", from, to, state: "closed" },
        coverage: "collection_required",
        collected_at: null,
        run: null,
        collection_input: { from, to },
        can_collect: true,
        reasons: ["period_snapshot_required"],
      };
    }
    return { data: [] };
  });
});
afterEach(cleanup);

/** 验证真实账期组件在配置页签往返后保留用户日期/周粒度，切换供应商则重新选择独立账期。
 * 前置为两份只读来源和无采集快照；中英文均验证不产生写请求，结束卸载组件并清理定时器。 */
it.each(["zh-CN", "en"] as const)("retains the selected period across tabs in %s", async (locale) => {
  const user = userEvent.setup();
  const en = locale === "en";
  render(
    <I18nProvider initialLocale={locale}>
      <ReconciliationPanel accessToken="fixture-session" />
    </I18nProvider>,
  );
  const selector = screen.getByRole("combobox", { name: en ? "Source" : "数据源", exact: true });
  await user.selectOptions(selector, await screen.findByRole("option", { name: "Supplier a" }));
  const dateLabel = en ? "Billing period date" : "账期日期";
  const date = await screen.findByLabelText(dateLabel, { exact: true });
  const selectedDate = "2025-05-13";
  fireEvent.change(date, { target: { value: selectedDate } });
  await user.click(screen.getByRole("button", { name: en ? "Week" : "周", exact: true }));
  await waitFor(() =>
    expect(api.get).toHaveBeenCalledWith("/reconciliation/sources/a/period", {
      accessToken: "fixture-session",
      query: { date: selectedDate, granularity: "week" },
    }),
  );
  for (const tab of en ? ["Collection & schedule", "Source"] : ["采集与计划", "数据源"]) {
    await user.click(screen.getByRole("tab", { name: tab, exact: true }));
    expect(date).not.toBeVisible();
    await user.click(screen.getByRole("tab", { name: en ? "Results" : "核对结果", exact: true }));
    expect(screen.getByLabelText(dateLabel, { exact: true })).toHaveValue(selectedDate);
    expect(screen.getByRole("button", { name: en ? "Week" : "周", exact: true })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  }
  await user.selectOptions(selector, "b");
  expect(await screen.findByLabelText(dateLabel, { exact: true })).toHaveValue(defaultPeriodDate("UTC"));
  expect(screen.getByRole("button", { name: en ? "Day" : "日", exact: true })).toHaveAttribute("aria-pressed", "true");
  expect(api.post).not.toHaveBeenCalled();
  expect(api.request).not.toHaveBeenCalled();
});
