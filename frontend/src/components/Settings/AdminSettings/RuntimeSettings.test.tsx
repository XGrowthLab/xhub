import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "@/i18n";
import { getRuntimeSettings, saveRuntimeSettings, type RuntimeSettingsState } from "@/lib/http/runtimeSettings";
import RuntimeSettings from "./RuntimeSettings";

vi.mock("@/lib/http/runtimeSettings", () => ({ getRuntimeSettings: vi.fn(), saveRuntimeSettings: vi.fn() }));
const baseline: RuntimeSettingsState = {
  settings: { retry_policy: null, usage_spool_max_bytes: null },
  stored: false,
  retry_policy: { max_attempts: 1, timeout_seconds: 600, failure_threshold: 3, cooldown_seconds: 0 },
  spool: {
    enabled: true,
    available: true,
    max_bytes: 2 ** 30,
    record_bytes: 16 * 2 ** 20,
    max_entries: 8192,
    empty_capacity: 64,
    source: "startup",
    status: null,
  },
};
beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  document.cookie = "xhub_locale=;max-age=0;path=/";
  vi.mocked(getRuntimeSettings).mockResolvedValue(baseline);
});
afterEach(cleanup);

/** Switcher 提供真实语言切换，返回设置页；不修改输入或存储配置，测试卸载清理。 */
function Switcher() {
  const { setLocale } = useI18n();
  return (
    <>
      <button onClick={() => setLocale("en")}>English</button>
      <RuntimeSettings />
    </>
  );
}

/** 前置默认快照，验证双语动态容量、未保存数字保留与保存载荷；mock 只限组件层，卸载清理。 */
it("keeps numeric drafts across language changes and saves complete overrides", async () => {
  vi.mocked(saveRuntimeSettings).mockResolvedValue(baseline);
  render(
    <I18nProvider initialLocale="zh-CN">
      <Switcher />
    </I18nProvider>,
  );
  expect(await screen.findByText("1024 MiB")).toBeVisible();
  expect(screen.getByText("64 笔")).toBeVisible();
  expect(screen.getByText("16 MiB")).toBeVisible();
  expect(screen.queryByLabelText("最大预留容量（MiB）")).not.toBeInTheDocument();
  fireEvent.click(screen.getByLabelText("继承实例启动容量"));
  fireEvent.change(screen.getByLabelText("最大预留容量（MiB）"), { target: { value: "2048" } });
  expect(screen.getByText("保存后空队列最多可预留 128 笔")).toBeVisible();
  expect(screen.getByText("64 笔")).toBeVisible();
  fireEvent.click(screen.getByLabelText("使用内置执行默认值"));
  fireEvent.change(screen.getByLabelText("单次上游超时（秒）"), { target: { value: "900" } });
  fireEvent.click(screen.getByRole("button", { name: "English" }));
  expect(screen.getByLabelText("Maximum reserved capacity (MiB)")).toHaveValue(2048);
  expect(screen.getByText(/Room for up to 128 requests/)).toBeVisible();
  expect(screen.getByLabelText("Upstream attempt timeout (seconds)")).toHaveValue(900);
  fireEvent.click(screen.getByRole("button", { name: "Save runtime settings" }));
  await waitFor(() =>
    expect(saveRuntimeSettings).toHaveBeenCalledWith({
      usage_spool_max_bytes: 2 ** 31,
      retry_policy: { ...baseline.retry_policy, timeout_seconds: 900 },
    }),
  );
  expect(await screen.findByRole("status")).toHaveTextContent("Settings saved");
});

/** 模拟真实API拒绝的组件呈现，失败不重置草稿；恢复默认发送空覆盖并展示服务端确认，无遗留状态。 */
it("preserves failed drafts and restores defaults explicitly", async () => {
  vi.mocked(saveRuntimeSettings).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(baseline);
  render(
    <I18nProvider initialLocale="en">
      <RuntimeSettings />
    </I18nProvider>,
  );
  fireEvent.click(await screen.findByLabelText("Inherit instance startup capacity"));
  fireEvent.change(screen.getByLabelText("Maximum reserved capacity (MiB)"), { target: { value: "2048" } });
  fireEvent.click(screen.getByRole("button", { name: "Save runtime settings" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Your draft is preserved");
  expect(screen.getByLabelText("Maximum reserved capacity (MiB)")).toHaveValue(2048);
  fireEvent.click(screen.getByRole("button", { name: "Restore defaults" }));
  await waitFor(() =>
    expect(saveRuntimeSettings).toHaveBeenLastCalledWith({ retry_policy: null, usage_spool_max_bytes: null }),
  );
  expect(await screen.findByRole("status")).toHaveTextContent("Settings saved");
});

/** 未启用/读取失败边界展示准确状态，失败不呈现可保存假默认；仅组件数据，无外部资源。 */
it("shows disabled persistence and loading errors without invented settings", async () => {
  vi.mocked(getRuntimeSettings)
    .mockResolvedValueOnce({ ...baseline, spool: { ...baseline.spool, enabled: false, available: false } })
    .mockRejectedValueOnce(new Error("offline"));
  const view = render(
    <I18nProvider initialLocale="en">
      <RuntimeSettings />
    </I18nProvider>,
  );
  expect(await screen.findByText(/Capacity settings have no effect/)).toBeVisible();
  view.unmount();
  render(
    <I18nProvider initialLocale="zh-CN">
      <RuntimeSettings />
    </I18nProvider>,
  );
  expect(await screen.findByRole("alert")).toHaveTextContent("无法读取运行设置");
  expect(screen.queryByRole("button", { name: "保存运行设置" })).not.toBeInTheDocument();
});

/** 前置为单笔 32 MiB、最多三条的实例。检查容量边界、非整数、条数封顶及恢复继承。
 * 非法草稿不得发出保存请求，测试后由 cleanup 卸载，不接触实际数据库。 */
it("caps estimates by entry count and rejects drafts outside the instance range", async () => {
  vi.mocked(getRuntimeSettings).mockResolvedValue({
    ...baseline,
    spool: { ...baseline.spool, record_bytes: 32 * 2 ** 20, max_entries: 3, empty_capacity: 3 },
  });
  render(
    <I18nProvider initialLocale="zh-CN">
      <RuntimeSettings />
    </I18nProvider>,
  );
  const inherit = await screen.findByRole("switch", { name: "继承实例启动容量" });
  fireEvent.click(inherit);
  const input = screen.getByLabelText("最大预留容量（MiB）");
  for (const value of ["", "31", "60.5", "1048577"]) {
    fireEvent.change(input, { target: { value } });
    expect(input).toHaveAccessibleDescription("请输入 32 至 1048576 之间的整数。");
    fireEvent.click(screen.getByRole("button", { name: "保存运行设置" }));
  }
  expect(saveRuntimeSettings).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "63" } });
  expect(input).toHaveAccessibleDescription("保存后空队列最多可预留 1 笔");
  fireEvent.change(input, { target: { value: "1048576" } });
  expect(input).toHaveAccessibleDescription("保存后空队列最多可预留 3 笔");
  fireEvent.click(inherit);
  expect(screen.queryByText(/保存后空队列/)).not.toBeInTheDocument();
});

/** 预置持久化故障及自定义策略，确认无虚假生效值，恢复内置时不会用自定义值冒充默认。
 * 切回手动后恢复草稿，组件卸载清理，不提交更改。 */
it("does not present unavailable capacity or custom policy values as active defaults", async () => {
  vi.mocked(getRuntimeSettings).mockResolvedValue({
    ...baseline,
    spool: { ...baseline.spool, available: false },
    settings: { ...baseline.settings, retry_policy: baseline.retry_policy },
  });
  render(
    <I18nProvider initialLocale="zh-CN">
      <RuntimeSettings />
    </I18nProvider>,
  );
  expect(await screen.findByRole("alert")).toHaveTextContent("存储不可用");
  expect(screen.getByText("未生效")).toBeVisible();
  expect(screen.queryByText("64 笔")).not.toBeInTheDocument();
  const builtin = screen.getByRole("switch", { name: "使用内置执行默认值" });
  fireEvent.change(screen.getByLabelText("单次上游超时（秒）"), { target: { value: "50" } });
  fireEvent.click(builtin);
  expect(screen.getByText(/保存后将恢复内置/)).toBeVisible();
  fireEvent.click(builtin);
  expect(screen.getByLabelText("单次上游超时（秒）")).toHaveValue(50);
});
