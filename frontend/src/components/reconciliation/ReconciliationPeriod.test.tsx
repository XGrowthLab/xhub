import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "@/i18n";
import { ApiError } from "@/lib/http/client";
import ReconciliationPeriod from "./ReconciliationPeriod";
import { defaultPeriodDate } from "./period";
import type { PeriodGranularity, PeriodSnapshot } from "./period";
import type { Run, Source } from "./types";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/components/networking", () => ({
  getProxyBaseUrl: () => "",
  getGlobalLitellmHeaderName: () => "Authorization",
}));
vi.mock("@/lib/http/client", async (original) => ({
  ...(await original<typeof import("@/lib/http/client")>()),
  createApiClient: () => api,
}));
vi.mock("./ReconciliationResults", () => ({
  /** 账期组件只验证交付给结果视图的唯一 Run；结果表、双语和原值由独立组件及真实 E2E 验证。 */
  default: ({ detail, onExport }: { detail: Run; onExport: () => void }) => (
    <div data-testid="period-run">
      {detail.id}
      <button onClick={onExport}>Export fixture</button>
    </div>
  ),
}));
const source: Source = {
  id: "source",
  name: "用户来源",
  platform: "newapi",
  base_url: "https://example.invalid",
  account_id: "7",
  supplier_ids: ["supplier"],
  upstream_key_ids: ["3"],
  timezone: "UTC",
  has_credential: true,
};
const yesterday = defaultPeriodDate(source.timezone);

/** 构造完整后台契约；日期仅作请求锚点，精确窗口完全由夹具后端提供，测试不访问真实账本。 */
function snapshot(date = yesterday, granularity: PeriodGranularity = "day", hasRun = false): PeriodSnapshot {
  const from = date + "T00:00:00Z",
    to = date + "T23:59:59Z";
  return {
    source_id: source.id,
    scope_revision: "scope",
    period: { granularity, date, timezone: source.timezone, from, to, state: "closed" },
    coverage: hasRun ? "complete" : "collection_required",
    collected_at: hasRun ? to : null,
    run: hasRun
      ? ({ id: granularity + "-" + date, source_id: source.id, from, to, collection_complete: true } as Run)
      : null,
    collection_input: { from, to },
    can_collect: true,
    reasons: hasRun ? [] : ["period_snapshot_required"],
  };
}
/** 提供真实语言切换入口，验证状态/错误随语言更新且用户原始日期不改变；无业务写入。 */
function LanguageSwitch() {
  const { setLocale } = useI18n();
  return <button onClick={() => setLocale("en")}>EN</button>;
}
/** 挂载账期工作台并返回回调；测试结束由 cleanup 卸载，观察定时器由组件清理。 */
function mount(locale: "en" | "zh-CN" = "en") {
  const onChanged = vi.fn(),
    onExport = vi.fn();
  render(
    <I18nProvider initialLocale={locale}>
      <LanguageSwitch />
      <ReconciliationPeriod
        source={source}
        accessToken="fixture"
        refreshVersion={0}
        busy={false}
        onChanged={onChanged}
        onExport={onExport}
      />
    </I18nProvider>,
  );
  return { onChanged, onExport };
}
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
  api.get.mockImplementation(async (_path, options) => snapshot(options.query.date, options.query.granularity));
});
afterEach(cleanup);

/** 验证无采集时不显示零金额，日/周/月按服务端窗口读取且不会自动写入；双语状态和用户日期均保留。 */
it.each(["en", "zh-CN"] as const)("loads natural periods without inventing totals in %s", async (locale) => {
  const user = userEvent.setup();
  mount(locale);
  const en = locale === "en";
  await screen.findByText(en ? /No snapshot covers this full period/ : /本期尚无完整范围/);
  expect(screen.queryByTestId("period-run")).not.toBeInTheDocument();
  expect(api.post).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: en ? "Week" : "周", exact: true }));
  await waitFor(() =>
    expect(api.get).toHaveBeenLastCalledWith(
      "/reconciliation/sources/source/period",
      expect.objectContaining({ query: { granularity: "week", date: yesterday } }),
    ),
  );
  await user.click(screen.getByRole("button", { name: en ? "Month" : "月", exact: true }));
  await waitFor(() =>
    expect(api.get).toHaveBeenLastCalledWith(
      "/reconciliation/sources/source/period",
      expect.objectContaining({ query: { granularity: "month", date: yesterday } }),
    ),
  );
  await user.click(screen.getByRole("button", { name: "EN", exact: true }));
  expect(screen.getByLabelText("Billing period date")).toHaveValue(yesterday);
  expect(await screen.findByText(/No snapshot covers this full period/)).toBeVisible();
});

/** 验证已有一份快照直接交给结果与导出，不拼接旧批次；切粒度立即移除旧结果，失败后可重试且不泄露原文。 */
it("exports exactly one period and recovers failed reads without stale totals", async () => {
  let fail = false;
  api.get.mockImplementation(async (_path, options) => {
    if (fail) throw new ApiError("private billing response", 500, {});
    return snapshot(options.query.date, options.query.granularity, true);
  });
  const user = userEvent.setup();
  const { onExport } = mount();
  expect(await screen.findByTestId("period-run")).toHaveTextContent("day-" + yesterday);
  await user.click(screen.getByRole("button", { name: "Export fixture" }));
  expect(onExport).toHaveBeenCalledWith(snapshot(yesterday, "day", true).run);
  fail = true;
  await user.click(screen.getByRole("button", { name: "Week", exact: true }));
  expect(await screen.findByRole("alert")).not.toHaveTextContent("private billing response");
  expect(screen.queryByTestId("period-run")).not.toBeInTheDocument();
  fail = false;
  await user.click(screen.getByRole("button", { name: "Reload period" }));
  expect(await screen.findByTestId("period-run")).toHaveTextContent("week-" + yesterday);
});

/** 验证迟到日账期响应不覆盖已切到月的结果，错误来源响应也必须拒绝；受控 Promise 在测试内释放。 */
it("ignores late period responses and rejects another source's evidence", async () => {
  let release: (value: PeriodSnapshot) => void = () => {};
  api.get.mockImplementation(async (_path, options) =>
    options.query.granularity === "day"
      ? new Promise((resolve) => {
          release = resolve;
        })
      : snapshot(options.query.date, options.query.granularity, true),
  );
  const user = userEvent.setup();
  mount();
  await waitFor(() => expect(api.get).toHaveBeenCalled());
  await user.click(screen.getByRole("button", { name: "Month", exact: true }));
  expect(await screen.findByTestId("period-run")).toHaveTextContent("month-" + yesterday);
  await act(async () => release(snapshot(yesterday, "day", true)));
  expect(screen.getByTestId("period-run")).toHaveTextContent("month-" + yesterday);
  api.get.mockResolvedValue({ ...snapshot(yesterday, "week", true), source_id: "other" });
  await user.click(screen.getByRole("button", { name: "Week", exact: true }));
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(screen.queryByTestId("period-run")).not.toBeInTheDocument();
});

/** 验证显式采集提交原样精确窗口、观察持久化任务后才重新读取快照；金额视图不直接采用任务 Run ID。 */
it("submits the server window and refreshes only after the job succeeds", async () => {
  let complete = false;
  api.get.mockImplementation(async (path, options) => {
    if (path === "/reconciliation/jobs/job") {
      complete = true;
      return { id: "job", source_id: source.id, state: "succeeded" };
    }
    return snapshot(options.query.date, options.query.granularity, complete);
  });
  api.post.mockResolvedValue({ id: "job", source_id: source.id, state: "queued" });
  const user = userEvent.setup();
  const { onChanged } = mount();
  await screen.findByText(/No snapshot covers/);
  await user.click(screen.getByRole("button", { name: "Sync this period" }));
  expect(api.post).toHaveBeenCalledWith("/reconciliation/sources/source/jobs", {
    accessToken: "fixture",
    body: snapshot().collection_input,
  });
  expect(await screen.findByTestId("period-run")).toHaveTextContent("day-" + yesterday);
  expect(onChanged).toHaveBeenCalledOnce();
  expect(api.get.mock.calls.filter(([path]) => path.endsWith("/period"))).toHaveLength(2);
});

/** 验证排队失败可重试、任务失败不发布成功或金额，未来/无凭据由后台禁用同步；异常不会作为成功消失。 */
it("keeps collection errors visible and cannot collect future periods", async () => {
  const user = userEvent.setup();
  const { onChanged } = mount("zh-CN");
  await screen.findByText(/本期尚无完整范围/);
  api.post.mockRejectedValueOnce(new ApiError("private response", 502, { error: { type: "reconciliation_upstream" } }));
  await user.click(screen.getByRole("button", { name: "同步本期账单" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("无法完整读取上游账单");
  await user.click(screen.getByRole("button", { name: "EN", exact: true }));
  expect(screen.getByRole("alert")).toHaveTextContent("Cannot read upstream bills");
  api.post.mockResolvedValue({ id: "job", source_id: source.id, state: "queued" });
  api.get.mockResolvedValueOnce({ id: "job", source_id: source.id, state: "failed", last_error: "private-code" });
  await user.click(screen.getByRole("button", { name: "Sync this period" }));
  expect(await screen.findByText(/This sync: Collection failed/)).not.toHaveTextContent("private-code");
  expect(onChanged).not.toHaveBeenCalled();
  const future = snapshot(yesterday, "week");
  api.get.mockResolvedValue({
    ...future,
    period: { ...future.period, state: "future" },
    can_collect: false,
    reasons: ["period_not_started"],
  });
  await user.click(screen.getByRole("button", { name: "Week", exact: true }));
  await screen.findByText(/This period has not started/);
  expect(screen.getByRole("button", { name: "Sync this period" })).toBeDisabled();
  expect(screen.queryByTestId("period-run")).not.toBeInTheDocument();
});
