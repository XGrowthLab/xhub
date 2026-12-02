import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
import { translate } from "@/i18n/translate";
import { ApiError } from "@/lib/http/client";
import { ccSwitchModels } from "@/lib/http/ccSwitchModels";
import { CcSwitchImportButton } from "./CcSwitchImportButton";

vi.mock("@/components/networking", () => ({ getProxyBaseUrl: () => "https://gateway.example.test/proxy" }));
vi.mock("@/lib/http/ccSwitchModels", () => ({ ccSwitchModels: vi.fn() }));
afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

/** 两语分别验证已有和新建密钥入口；已有错贴密钥被拒绝，新建不需重新输入。捕获临时链接后恢复本地处理程序替身。 */
it.each(["zh-CN", "en"] as const)("validates a key and launches the selected model in %s", async (locale) => {
  const tr = (key: string) => translate(locale, key);
  const user = userEvent.setup();
  const initialSecret = locale === "en" ? "sk-fixture" : undefined;
  const mockedModels = vi.mocked(ccSwitchModels);
  mockedModels.mockResolvedValue([{ id: "allowed-model", endpoints: [{ endpoint_id: "responses" }] }]);
  let href = "";
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    href = this.href;
  });
  render(<I18nProvider initialLocale={locale}>
    <CcSwitchImportButton alias="Key A" keyId="key-a" initialSecret={initialSecret} />
  </I18nProvider>);
  await user.click(screen.getByRole("button", { name: translate(locale, "ccSwitch.importKey", { name: "Key A" }) }));
  const dialog = within(await screen.findByRole("dialog", { name: tr("ccSwitch.import") }));
  if (!initialSecret) {
    mockedModels.mockRejectedValueOnce(new ApiError("invalid", 401, null));
    const input = dialog.getByLabelText(tr("ccSwitch.savedKey"));
    await user.type(input, "sk-incorrect");
    await user.click(dialog.getByRole("button", { name: tr("ccSwitch.check") }));
    expect(await dialog.findByRole("alert")).toHaveTextContent(tr("ccSwitch.invalidKey"));
    expect(dialog.queryByRole("button", { name: tr("ccSwitch.open") })).not.toBeInTheDocument();
    await user.clear(input);
    expect(dialog.queryByRole("alert")).not.toBeInTheDocument();
    await user.type(input, "sk-fixture");
    await user.click(dialog.getByRole("button", { name: tr("ccSwitch.check") }));
  }
  expect(await dialog.findByLabelText(tr("ccSwitch.model"))).toHaveValue("allowed-model");
  expect(dialog.queryByLabelText(tr("ccSwitch.savedKey"))).not.toBeInTheDocument();
  expect(mockedModels).toHaveBeenLastCalledWith("https://gateway.example.test/proxy", "key-a", "sk-fixture", expect.any(AbortSignal));
  expect(dialog.queryByRole("link", { name: tr("ccSwitch.open") })).not.toBeInTheDocument();
  await user.click(dialog.getByRole("button", { name: tr("ccSwitch.open") }));
  expect(new URL(href).searchParams.get("endpoint")).toBe("https://gateway.example.test/proxy/v1");
  expect(new URL(href).searchParams.get("model")).toBe("allowed-model");
  expect(new URL(href).searchParams.get("apiKey")).toBe("sk-fixture");
});

/** 前置有效密钥但无兼容端点，验证空态不会生成外部导入链接；测试卸载弹窗，无持久数据。 */
it("keeps import unavailable when no compatible model exists", async () => {
  const user = userEvent.setup();
  vi.mocked(ccSwitchModels).mockResolvedValueOnce([]);
  render(<I18nProvider initialLocale="en"><CcSwitchImportButton alias="Empty" keyId="empty" initialSecret="sk-fixture" /></I18nProvider>);
  await user.click(screen.getByRole("button", { name: "Import Empty to CC Switch" }));
  expect(await screen.findByRole("status")).toHaveTextContent(translate("en", "ccSwitch.noModels"));
  expect(screen.queryByRole("button", { name: "Open CC Switch" })).not.toBeInTheDocument();
});

/** 两语验证同步交接失败提示与安装指引独立；前置有效新密钥，异常不泄漏密钥，afterEach 恢复 click 替身。 */
it.each(["zh-CN", "en"] as const)("explains synchronous handoff failure in %s", async (locale) => {
  const tr = (key: string) => translate(locale, key);
  const user = userEvent.setup();
  vi.mocked(ccSwitchModels).mockResolvedValueOnce([{ id: "allowed", endpoints: [{ endpoint_id: "responses" }] }]);
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => { throw new Error("private-fixture"); });
  render(<I18nProvider initialLocale={locale}><CcSwitchImportButton alias="Failure" keyId="key-failure" initialSecret="sk-fixture" /></I18nProvider>);
  await user.click(screen.getByRole("button", { name: translate(locale, "ccSwitch.importKey", { name: "Failure" }) }));
  await user.click(await screen.findByRole("button", { name: tr("ccSwitch.open") }));
  expect(screen.getByRole("alert")).toHaveTextContent(tr("ccSwitch.launchFailed"));
  expect(screen.getByRole("alert")).not.toHaveTextContent("private-fixture");
  expect(screen.getByRole("link", { name: tr("ccSwitch.download") })).toBeVisible();
});
