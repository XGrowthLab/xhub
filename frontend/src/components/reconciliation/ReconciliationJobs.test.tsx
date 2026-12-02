import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "@/i18n";
import { ApiError } from "@/lib/http/client";
import ReconciliationJobs from "./ReconciliationJobs";
import { reconciliationError } from "./reconciliationError";
import type { Source } from "./types";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), request: vi.fn() }));
vi.mock("@/components/networking", () => ({
  getProxyBaseUrl: () => "",
  getGlobalLitellmHeaderName: () => "Authorization",
}));
vi.mock("@/lib/http/client", async (original) => ({
  ...(await original<typeof import("@/lib/http/client")>()),
  createApiClient: () => api,
}));
const source: Source = {
  id: "source-a",
  name: "User source",
  platform: "newapi",
  base_url: "https://billing.example",
  account_id: "7",
  upstream_key_ids: [],
  supplier_ids: ["a"],
  timezone: "Asia/Shanghai",
  has_credential: true,
};

/** 测试真实翻译上下文切换，保持用户来源和账期输入不变。 */
function English() {
  const { setLocale } = useI18n();
  return <button onClick={() => setLocale("en")}>English</button>;
}

describe("异步采集管理", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    document.cookie = "xhub_locale=; max-age=0; path=/";
    api.get.mockImplementation(async (path: string) =>
      path.endsWith("/schedule") ? { enabled: false, hour: 2, lookback_days: 3 } : { data: [] },
    );
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  /** 验证后台计划错误/下次时刻持续刷新，同时保留未保存草稿；手动触发轮询，结束释放计时器。 */
  it("refreshes schedule health without overwriting an unsaved draft", async () => {
    const interval = vi.spyOn(globalThis, "setInterval");
    let serverPlan = { enabled: true, hour: 2, lookback_days: 3, next_run: "first", last_error: "", not_before: "" };
    api.get.mockImplementation(async (path: string) => (path.endsWith("/schedule") ? serverPlan : { data: [] }));
    const user = userEvent.setup();
    render(
      <I18nProvider initialLocale="en">
        <ReconciliationJobs source={source} from="2026-12-01" to="2026-12-01" accessToken="fixture" onRun={vi.fn()} />
      </I18nProvider>,
    );
    await user.click(await screen.findByText("Daily collection", { selector: "summary" }));
    const hour = await screen.findByRole("spinbutton", { name: "Collection hour (0–23)" });
    await user.clear(hour);
    await user.type(hour, "5");
    serverPlan = {
      ...serverPlan,
      enabled: false,
      hour: 9,
      next_run: "second",
      last_error: "reconciliation_source_changed",
      not_before: "",
    };
    const tick = interval.mock.calls[0][0] as () => void;
    await act(async () => {
      tick();
    });
    expect(await screen.findByText("Next collection: second")).toBeVisible();
    expect(
      screen.getByText("The source configuration changed. Submit a new job with the current scope."),
    ).toBeVisible();
    expect(
      screen.getByText(
        "The schedule is paused. Review the source, enable daily collection again, and save the schedule.",
      ),
    ).toBeVisible();
    const enabled = screen.getByRole("checkbox", { name: "Enable daily collection" });
    expect(enabled).not.toBeChecked();
    await user.click(enabled);
    await act(async () => {
      tick();
    });
    expect(enabled).toBeChecked();
    serverPlan = {
      ...serverPlan,
      enabled: true,
      last_error: "reconciliation_collection_busy",
      not_before: "retry-time",
    };
    await act(async () => {
      tick();
    });
    expect(
      await screen.findByText("Schedule retry after: retry-time. The original billing window is retained."),
    ).toBeVisible();
    expect(
      screen.queryByText(
        "The schedule is paused. Review the source, enable daily collection again, and save the schedule.",
      ),
    ).not.toBeInTheDocument();
    expect(hour).toHaveValue(5);
  });

  /** 验证计划退避在中文和英文都解释保留原窗口；使用确定接口数据，无计时等待或持久化副作用。 */
  it.each(["zh-CN", "en"] as const)("explains persisted schedule backoff in %s", async (locale) => {
    api.get.mockImplementation(async (path: string) =>
      path.endsWith("/schedule")
        ? {
            enabled: true,
            hour: 2,
            lookback_days: 3,
            not_before: "2026-12-02T02:01:00Z",
            last_error: "reconciliation_collection_busy",
          }
        : { data: [] },
    );
    render(
      <I18nProvider initialLocale={locale}>
        <ReconciliationJobs source={source} from="2026-12-01" to="2026-12-01" accessToken="fixture" onRun={vi.fn()} />
      </I18nProvider>,
    );
    const text =
      locale === "en"
        ? "Schedule retry after: 12/02/2026, 10:01:00. The original billing window is retained."
        : "计划将在 2026/12/02 10:01:00 后重试，保留原账单窗口。";
    expect(await screen.findByText(text)).toBeVisible();
  });

  /** 验证用户提交窗口、展示队列和取消，接口mock只测组件契约；E2E覆盖后台真实执行。 */
  it("queues and cancels a durable collection window", async () => {
    let state = "";
    api.get.mockImplementation(async (path: string) =>
      path.endsWith("/schedule")
        ? { enabled: false, hour: 2, lookback_days: 3 }
        : {
            data: state
              ? [
                  {
                    id: "job",
                    source_id: source.id,
                    from: "2026-12-01",
                    to: "2026-12-01",
                    state,
                    attempts: 0,
                    trigger: "manual",
                  },
                ]
              : [],
          },
    );
    api.post.mockImplementation(async (path: string) => {
      state = path.endsWith("/cancel") ? "canceled" : "queued";
      return {};
    });
    const user = userEvent.setup();
    render(
      <I18nProvider initialLocale="en">
        <ReconciliationJobs source={source} from="2026-12-01" to="2026-12-01" accessToken="fixture" onRun={vi.fn()} />
      </I18nProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Sync and reconcile" }));
    await waitFor(() =>
      expect(api.post).toHaveBeenCalledWith(
        "/reconciliation/sources/source-a/jobs",
        expect.objectContaining({ body: { from: "2026-12-01", to: "2026-12-01" } }),
      ),
    );
    expect(await screen.findByText(/Queued · 0 attempts/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Sync and reconcile" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Cancel job" }));
    expect(await screen.findByText(/Canceled · 0 attempts/)).toBeVisible();
  });

  /** 验证定时默认关闭、明确启用和中英文动态时区/成功提示；清理DOM停止轮询。 */
  it("requires explicit scheduling and translates dynamic state", async () => {
    const user = userEvent.setup();
    const scheduled = { enabled: true, hour: 2, lookback_days: 3, next_run: "2026-12-02T18:00:00Z" };
    api.request.mockResolvedValue(scheduled);
    render(
      <I18nProvider initialLocale="zh-CN">
        <English />
        <ReconciliationJobs source={source} from="2026-12-01" to="2026-12-01" accessToken="fixture" onRun={vi.fn()} />
      </I18nProvider>,
    );
    await user.click(await screen.findByText("每日采集", { selector: "summary" }));
    const enabled = await screen.findByRole("checkbox", { name: "启用每日采集" });
    expect(enabled).not.toBeChecked();
    await user.click(enabled);
    await user.click(screen.getByRole("button", { name: "保存采集计划" }));
    expect(await screen.findByRole("status")).toHaveTextContent("采集计划已保存。");
    await user.click(screen.getByRole("button", { name: "English" }));
    expect(screen.getByRole("status")).toHaveTextContent("Collection schedule saved.");
    expect(screen.getByText("Uses Asia/Shanghai; the current day is excluded.")).toBeVisible();
    expect(screen.getByRole("checkbox", { name: "Enable daily collection" })).toBeChecked();
  });

  /** 验证上游授权失败只显示翻译码，不泄漏私有响应；结束清理轮询和模拟对象。 */
  it("shows reauthorization without exposing upstream errors", async () => {
    api.post.mockRejectedValue(
      new ApiError("private token", 401, { error: { type: "reconciliation_reauthorization_required" } }),
    );
    const user = userEvent.setup();
    render(
      <I18nProvider initialLocale="en">
        <ReconciliationJobs source={source} from="2026-12-01" to="2026-12-01" accessToken="fixture" onRun={vi.fn()} />
      </I18nProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Sync and reconcile" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Save a new credential before retrying.");
    expect(screen.queryByText("private token")).not.toBeInTheDocument();
  });

  /** 首次轮询旧完成任务不覆盖历史选择；新完成批次只回调一次，卸载清理轮询，不触发账单写入。 */
  it("does not reopen an old completed run on first poll", async () => {
    const interval = vi.spyOn(globalThis, "setInterval");
    const onRun = vi.fn();
    let id = "old-run";
    api.get.mockImplementation(async (path: string) => {
      if (path.endsWith("/schedule")) return { enabled: false, hour: 2, lookback_days: 3 };
      if (path === "/reconciliation/jobs")
        return { data: [{ id: "job", state: "succeeded", run_id: id, from: "start", to: "end", attempts: 1 }] };
      return { id };
    });
    render(
      <I18nProvider initialLocale="en">
        <ReconciliationJobs source={source} from="2026-12-01" to="2026-12-01" accessToken="fixture" onRun={onRun} />
      </I18nProvider>,
    );
    await screen.findByText(/Collection completed · 1 attempts/);
    expect(onRun).not.toHaveBeenCalled();
    id = "new-run";
    const tick = interval.mock.calls[0][0] as () => void;
    await act(async () => {
      tick();
    });
    expect(onRun).toHaveBeenCalledWith({ id: "new-run" });
    await act(async () => {
      tick();
    });
    expect(onRun).toHaveBeenCalledTimes(1);
  });

  /** 验证未知异常、禁止访问和文件边界统一安全映射；纯函数无需资源清理。 */
  it("maps only registered error codes", () => {
    expect(reconciliationError(new Error("private"))).toBe("failed");
    expect(reconciliationError(new Error("invalidFile"))).toBe("invalidFile");
    expect(reconciliationError(new ApiError("private", 403, {}))).toBe("forbidden");
    expect(reconciliationError(new ApiError("private", 500, { error: { type: "secret_unknown" } }))).toBe("failed");
  });
});
