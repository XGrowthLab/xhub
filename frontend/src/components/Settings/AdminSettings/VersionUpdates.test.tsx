import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
import { ApiError } from "@/lib/http/client";
import { submitVersionUpdate, versionUpdateStatus, type VersionUpdateStatus } from "@/lib/http/versionUpdates";
import VersionUpdates from "./VersionUpdates";

vi.mock("@/lib/http/versionUpdates", () => ({
  versionUpdateStatus: vi.fn(),
  submitVersionUpdate: vi.fn(),
}));
beforeEach(() => {
  vi.resetAllMocks();
  window.localStorage.clear();
});
afterEach(cleanup);

const target = { version: "v0.1.0-beta.2", revision: "a".repeat(40), compatible: true, prerelease: true, notes: "" };
const installed: VersionUpdateStatus = { enabled: true, stage: "idle", channel: "beta", current: "v0.1.0-beta.1", candidate: target };

/** 未启用时只展示说明；禁止用户误以为可以升级，卸载后清理轮询。 */
it("keeps the disabled installation read only", async () => {
  vi.mocked(versionUpdateStatus).mockResolvedValue({ enabled: false });
  render(<I18nProvider initialLocale="en"><VersionUpdates /></I18nProvider>);
  expect(await screen.findByText("The host update service is not enabled for this installation.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Check for updates" })).not.toBeInTheDocument();
  expect(submitVersionUpdate).not.toHaveBeenCalled();
});

/** 主机允许后从中文界面提交测试渠道并展示新状态，刷新间隔和模拟调用在卸载时清理。 */
it("switches to the beta channel with an authorized host", async () => {
  const stable: VersionUpdateStatus = { enabled: true, stage: "idle", channel: "stable", channel_switch_enabled: true };
  vi.mocked(versionUpdateStatus).mockResolvedValue(stable);
  vi.mocked(submitVersionUpdate).mockResolvedValueOnce({ ...stable, channel: "beta" });
  const user = userEvent.setup();
  render(<I18nProvider initialLocale="zh-CN"><VersionUpdates /></I18nProvider>);
  await user.click(await screen.findByRole("button", { name: "切换到测试版渠道" }));
  expect(await screen.findByText("测试版渠道", { exact: true })).toBeVisible();
  expect(screen.getByRole("button", { name: "切换到正式版渠道" })).toBeEnabled();
  expect(submitVersionUpdate).toHaveBeenCalledExactlyOnceWith("channel", { channel: "beta" });
});

/** 英文界面在主机锁定时不展示按钮，策略变更导致的拒绝会给出明确提示，结束停止轮询。 */
it("reports a host that locks the release channel", async () => {
  vi.mocked(versionUpdateStatus).mockResolvedValueOnce(installed);
  const user = userEvent.setup();
  const first = render(<I18nProvider initialLocale="en"><VersionUpdates /></I18nProvider>);
  expect(await screen.findByText("Beta channel", { exact: true })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Switch to stable channel" })).not.toBeInTheDocument();
  first.unmount();

  vi.mocked(versionUpdateStatus).mockResolvedValue({ ...installed, channel_switch_enabled: true });
  vi.mocked(submitVersionUpdate).mockRejectedValueOnce(new ApiError("host policy changed", 403, { error: { type: "update_channel_locked" } }));
  render(<I18nProvider initialLocale="en"><VersionUpdates /></I18nProvider>);
  await user.click(await screen.findByRole("button", { name: "Switch to stable channel" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("The host configuration controls this instance’s release channel.");
  expect(screen.getByText("Beta channel", { exact: true })).toBeVisible();
});

/** 中文确认框传递当前已选版本和摘要。主机返回冲突时显示翻译，按钮不自动重试。 */
it("submits the selected revision once and shows a localized conflict", async () => {
  vi.mocked(versionUpdateStatus).mockResolvedValue(installed);
  vi.mocked(submitVersionUpdate).mockRejectedValueOnce(new ApiError("internal detail", 409, {}));
  const user = userEvent.setup();
  render(<I18nProvider initialLocale="zh-CN"><VersionUpdates /></I18nProvider>);
  await user.click(await screen.findByRole("button", { name: "立即更新" }));
  const dialog = screen.getByRole("dialog", { name: "更新到 v0.1.0-beta.2" });
  await user.click(within(dialog).getByRole("button", { name: "确认执行" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("正在执行其他操作，或目标版本已变化");
  expect(submitVersionUpdate).toHaveBeenCalledExactlyOnceWith("apply", { version: target.version, revision: target.revision });
});

/** 数据库标识不匹配时候选说明可见，升级按钮不可操作；卸载清理读状态。 */
it("renders a blocked candidate without an actionable update", async () => {
  const blocked = { ...installed, candidate: { ...target, compatible: false, notes: "Changes the database schema." } };
  vi.mocked(versionUpdateStatus).mockResolvedValue(blocked);
  const user = userEvent.setup();
  render(<I18nProvider initialLocale="en"><VersionUpdates /></I18nProvider>);
  expect(await screen.findByText(/Automatic migration has not been verified/)).toHaveTextContent("v0.1.0-beta.1 to v0.1.0-beta.2");
  expect(screen.getByRole("heading", { name: /New release v0.1.0-beta.2/ })).toBeVisible();
  expect(screen.getByText(/Back up the database/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Update now" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Update now" })).toHaveAccessibleDescription(/Automatic migration has not been verified/);
  await user.click(screen.getByText("View release notes"));
  expect(screen.getByText(blocked.candidate.notes)).toBeVisible();
});

/** 有运行构建且缺发布基线时，两种语言展示最新发布和真实限制，结束后卸载并停止轮询。 */
it.each([
  ["zh-CN", "渠道最新发布 v0.1.0-beta.2", "立即更新", /当前部署缺少可回退的发布版本/, /的数据库迁移/],
  ["en", "Latest channel release v0.1.0-beta.2", "Update now", /needs a release to roll back to/, /Automatic migration has not been verified/],
] as const)("shows the main commit and correct blocking reason in %s", async (...scenario) => {
  const [locale, heading, update, reason, wrongReason] = scenario;
  const revision = "e107582706b4fd37f299c48a7af0da593b2c2bfb";
  const untagged = {
    ...installed, current: undefined, current_build: { main: true, revision },
    candidate: { ...target, compatible: false },
  };
  vi.mocked(versionUpdateStatus).mockResolvedValue(untagged);
  render(<I18nProvider initialLocale={locale}><VersionUpdates /></I18nProvider>);
  expect(await screen.findByText("main · e107582")).toHaveAttribute("title", revision);
  expect(screen.getByRole("heading", { name: new RegExp(heading) })).toBeVisible();
  const button = screen.getByRole("button", { name: update });
  expect(button).toBeDisabled();
  expect(button).toHaveAccessibleDescription(reason);
  expect(screen.queryByText(wrongReason)).not.toBeInTheDocument();
});

/** 注入两种语言和两份镜像的失败状态，验证原因、处理建议和仍在运行的版本，避免误导回退。卸载后清除轮询。 */
it.each([
  ["zh-CN", "gateway", "registry_auth", "镜像仓库拒绝拉取网关镜像", "Docker 登录凭据"],
  ["en", "console", "registry_auth", "The registry denied access to the console image", "can pull this image"],
  ["zh-CN", "console", "disk_full", "准备控制台镜像时存储空间不足", "保留当前版本和回退镜像"],
  ["en", "gateway", "registry_missing", "requested gateway image", "digest"],
  ["zh-CN", "gateway", "registry_network", "无法连接仓库", "域名解析"],
  ["en", "console", "pull_timeout", "console image pull timed out", "download speed"],
  ["zh-CN", "console", "docker_unavailable", "无法通过 Docker 准备控制台镜像", "有权访问"],
  ["en", "console", "image_mismatch", "console image does not match", "database compatibility"],
  ["zh-CN", "gateway", "local_missing", "本机缺少所需的网关镜像", "可以回退"],
] as const)("explains the %s %s failure %s without switching", async (...scenario) => {
  const [locale, service, reason, title, action] = scenario;
  const failed: VersionUpdateStatus = {
    ...installed, stage: "failed", error: "prepare_failed", preparation: { service, reason },
  };
  vi.mocked(versionUpdateStatus).mockResolvedValue(failed);
  render(<I18nProvider initialLocale={locale}><VersionUpdates /></I18nProvider>);
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(title);
  expect(alert).toHaveTextContent(action);
  expect(alert).toHaveTextContent(installed.current!);
  expect(alert).not.toHaveTextContent("versionUpdates.");
  expect(submitVersionUpdate).not.toHaveBeenCalled();
});

/** 模拟旧执行器或未识别的主机值，验证不拼接未知翻译键，不回显路径或猜测权限，重查后清除提示。卸载时回收定时器。 */
it.each([undefined, { service: "gateway", reason: "private-text" }, { service: "private-path", reason: "disk_full" }])(
  "uses the safe preparation fallback for %j",
  async (preparation) => {
    const user = userEvent.setup();
    const failed: VersionUpdateStatus = {
      ...installed, current: undefined, stage: "failed", error: "prepare_failed",
      preparation: preparation as VersionUpdateStatus["preparation"],
    };
    vi.mocked(versionUpdateStatus).mockResolvedValue(failed);
    vi.mocked(submitVersionUpdate).mockResolvedValueOnce(installed);
    render(<I18nProvider initialLocale="en"><VersionUpdates /></I18nProvider>);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("No version change");
    expect(alert).toHaveTextContent("xhub-updater logs");
    expect(alert).not.toHaveTextContent(/private-|versionUpdates\.|credentials/);
    await user.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  },
);

/** 读取有未恢复事务的状态时展示故障及版本，阻止检查、更新和回退。卸载后停止轮询。 */
it("prevents new operations while an incomplete deployment requires recovery", async () => {
  const failed: VersionUpdateStatus = {
    ...installed, stage: "failed", previous: "v0.0.9", error: "recovery_required", recovery_required: true, channel_switch_enabled: true,
  };
  vi.mocked(versionUpdateStatus).mockResolvedValue(failed);
  render(<I18nProvider initialLocale="en"><VersionUpdates /></I18nProvider>);
  expect(await screen.findByRole("alert")).toHaveTextContent("The original version could not be restored.");
  for (const name of ["Check for updates", "Update now", "Roll back", "Switch to stable channel"]) {
    expect(screen.getByRole("button", { name })).toBeDisabled();
  }
});

/** 两种语言都需在提交前说明单向扩展和备份要求，取消不发请求，确认只提交已预览的版本与提交号。卸载后清除轮询。 */
it.each([
  ["zh-CN", "立即更新", "取消", "确认执行", /成功后无法在此回退/, /可恢复的数据库备份/],
  ["en", "Update now", "Cancel", "Confirm", /cannot roll back/, /restorable database backup/],
] as const)("explains the one-way expansion before confirmation in %s", async (...scenario) => {
  const [locale, apply, cancel, confirm, limit, backup] = scenario;
  const user = userEvent.setup();
  vi.mocked(versionUpdateStatus).mockResolvedValue({ ...installed, candidate: { ...target, database_expansion: true } });
  vi.mocked(submitVersionUpdate).mockResolvedValueOnce({ ...installed, stage: "pulling" });
  render(<I18nProvider initialLocale={locale}><VersionUpdates /></I18nProvider>);
  const update = await screen.findByRole("button", { name: apply });
  expect(update).toHaveAccessibleDescription(limit);
  await user.click(update);
  expect(screen.getByRole("dialog")).toHaveAccessibleDescription(backup);
  await user.click(screen.getByRole("button", { name: cancel }));
  expect(submitVersionUpdate).not.toHaveBeenCalled();
  await user.click(update);
  await user.click(screen.getByRole("button", { name: confirm }));
  expect(submitVersionUpdate).toHaveBeenCalledExactlyOnceWith("apply", { version: target.version, revision: target.revision });
});

/** 以双语候选版本验证 GitHub 默认发布说明的层级、原文和短链接。
 * 危险协议、外站、图片和原始 HTML 均不加载；仅在本机展开，卸载即停止轮询。 */
it.each([
  ["zh-CN","查看发布说明","本次更新","查看合并请求 #431","查看完整变更"],
  ["en","View release notes","What’s changed","View pull request #431","View full changelog"],
] as const)("presents safe structured release notes in %s", async (...scenario) => {
  const [locale, label, heading, pr, changelog] = scenario;
  const url = "https://github.com/XGrowthLab/xhub";
  const notes = [
    "## What's Changed",
    "* 修复 Usage **计费** by @tester in " + url + "/pull/431",
    "* Preserve `code` exactly",
    "",
    "**Full Changelog**: " + url + "/compare/v0.1.0-beta.1...v0.1.0-beta.2",
    "",
    "[unsafe](javascript:alert) [outside](https://example.invalid) ![tracker](https://example.invalid/img)",
    '<img src="https://example.invalid/evil"><script>alert(1)</script>',
  ].join("\n");
  vi.mocked(versionUpdateStatus).mockResolvedValue({...installed, candidate:{...target,notes}});
  render(<I18nProvider initialLocale={locale}><VersionUpdates /></I18nProvider>);
  await userEvent.setup().click(await screen.findByText(label));
  expect(screen.getByRole("heading", {name:heading})).toBeVisible();
  const rows = screen.getAllByRole("listitem");
  expect(rows).toHaveLength(2);
  expect(rows[0]).toHaveTextContent("修复 Usage 计费 @tester #431");
  expect(rows[1]).toHaveTextContent("Preserve code exactly");
  expect(screen.getByRole("link",{name:pr})).toHaveAttribute("href",url + "/pull/431");
  expect(screen.getByRole("link",{name:changelog})).toHaveAttribute("rel","noopener noreferrer");
  expect(screen.getAllByRole("link")).toHaveLength(2);
  expect(screen.queryByRole("img", {hidden:true})).not.toBeInTheDocument();
  expect(screen.queryByText("alert(1)")).not.toBeInTheDocument();
  expect(rows[1]).not.toHaveTextContent(changelog);
  expect(submitVersionUpdate).not.toHaveBeenCalled();
});

/** 无说明时验证不会出现空折叠控件，兼容版本保留原有更新入口。隔离组件测试，卸载并取消轮询。 */
it("omits an empty disclosure and keeps compatible updates actionable", async () => {
  vi.mocked(versionUpdateStatus).mockResolvedValue({...installed, candidate:{...target,notes:"  "}});
  render(<I18nProvider initialLocale="zh-CN"><VersionUpdates /></I18nProvider>);
  expect(await screen.findByRole("button",{name:"立即更新"})).toBeEnabled();
  expect(screen.queryByText("查看发布说明")).not.toBeInTheDocument();
});
