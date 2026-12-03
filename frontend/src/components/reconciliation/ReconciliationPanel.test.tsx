import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "@/i18n";
import { ApiError } from "@/lib/http/client";
import ReconciliationPanel from "./ReconciliationPanel";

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
const source = {
  id: "source-a",
  name: "Supplier A",
  platform: "newapi",
  base_url: "https://billing.example",
  account_id: "account-a",
  upstream_key_ids: ["1"],
  supplier_ids: ["connection-a"],
  timezone: "Asia/Shanghai",
  has_credential: true,
};

/** 用实际 i18n 上下文切换页面语言；组件测试调用，不改用户表单。 */
function LanguageSwitch() {
  const { setLocale } = useI18n();
  return <button onClick={() => setLocale("en")}>EN</button>;
}

describe("对账管理工作流", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    document.cookie = "xhub_locale=; max-age=0; path=/";
    api.get.mockImplementation(async (path: string) => {
      if (path.endsWith("/schedule")) return { enabled: false, hour: 2, lookback_days: 3 };
      if (path === "/credentials") return { data: [{ id: "connection-a", credential_name: "Connection A" }] };
      return { data: path === "/reconciliation/sources" ? [source] : [] };
    });
  });
  afterEach(cleanup);

  /** 验证管理员创建来源、映射和凭据只发送一次且清空；接口模拟只测组件契约，E2E另测真实持久化。 */
  it("creates a scoped source and clears the credential", async () => {
    const user = userEvent.setup();
    api.request.mockResolvedValue(source);
    render(
      <I18nProvider initialLocale="zh-CN">
        <ReconciliationPanel accessToken="session" />
      </I18nProvider>,
    );
    await user.click(screen.getByRole("button", { name: "新增数据源" }));
    await user.type(screen.getByLabelText("名称"), "用户账单源");
    await user.type(screen.getByLabelText("平台用户 ID"), "account-a");
    await user.type(screen.getByLabelText(/账单访问凭据/), "fixture-secret");
    await user.click(await screen.findByLabelText("Connection A"));
    await user.click(screen.getByRole("button", { name: "保存数据源" }));
    await waitFor(() =>
      expect(api.request).toHaveBeenCalledWith(
        "POST",
        "/reconciliation/sources",
        expect.objectContaining({
          body: expect.objectContaining({
            name: "用户账单源",
            supplier_ids: ["connection-a"],
            credential: "fixture-secret",
          }),
        }),
      ),
    );
    await waitFor(() => expect(screen.queryByLabelText(/账单访问凭据/)).not.toBeInTheDocument());
    await user.click(screen.getByRole("tab", { name: "数据源", exact: true }));
    await user.click(screen.getByRole("button", { name: "编辑" }));
    expect(screen.getByLabelText(/账单访问凭据/)).toHaveValue("");
  });

  /** 验证服务错误随语言切换且表单用户内容不翻译；输入保留，测试结束清理 DOM 和 locale。 */
  it("translates failures and keeps user input when switching language", async () => {
    const user = userEvent.setup();
    api.request.mockRejectedValue(
      new ApiError("private upstream body", 502, { error: { type: "reconciliation_upstream" } }),
    );
    render(
      <I18nProvider initialLocale="zh-CN">
        <LanguageSwitch />
        <ReconciliationPanel accessToken="session" />
      </I18nProvider>,
    );
    await user.click(screen.getByRole("button", { name: "新增数据源" }));
    await user.type(screen.getByLabelText("名称"), "用户原文");
    await user.type(screen.getByLabelText("平台用户 ID"), "account-a");
    await user.click(screen.getByRole("button", { name: "保存数据源" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("无法完整读取上游账单");
    expect(screen.queryByText("private upstream body")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "EN", hidden: true }));
    expect(screen.getByLabelText("Source", { exact: true })).toHaveRole("combobox");
    expect(screen.getByRole("alert")).toHaveTextContent("Cannot read upstream bills");
    expect(screen.getByLabelText("Name")).toHaveValue("用户原文");
  });

  /** 验证账号无凭据只开放文件导入，不能触发假同步；后续真实接口覆盖保留在E2E。 */
  it("does not enable synchronization without a billing credential", async () => {
    const user = userEvent.setup();
    api.get.mockImplementation(async (path: string) => ({
      data: path === "/reconciliation/sources" ? [{ ...source, has_credential: false }] : [],
    }));
    render(
      <I18nProvider initialLocale="en">
        <ReconciliationPanel accessToken="session" />
      </I18nProvider>,
    );
    await user.selectOptions(
      screen.getByLabelText("Source"),
      await screen.findByRole("option", { name: "Supplier A" }),
    );
    await user.click(screen.getByRole("tab", { name: "Collection & schedule" }));
    expect(screen.getByRole("button", { name: "Sync and reconcile" })).toBeDisabled();
    expect(screen.getByText(/No billing credential configured/)).toBeVisible();
  });
});
