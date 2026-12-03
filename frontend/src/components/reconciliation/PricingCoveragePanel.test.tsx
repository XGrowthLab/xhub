import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "@/i18n";
import PricingCoveragePanel from "./PricingCoveragePanel";
const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@/components/networking", () => ({
  getProxyBaseUrl: () => "",
  getGlobalLitellmHeaderName: () => "Authorization",
}));
vi.mock("@/lib/http/client", () => ({ createApiClient: () => api }));
const profile = {
  id: "haiku",
  model_version: "claude-haiku-5-5",
  rates: { ordinary_input: "0.1", cache_read: "0.01" },
  required_context: ["standard"],
  unsupported_dimensions: ["batch"],
  threshold_exclusive: 100000,
  long_multiplier: "5",
  reference: { checked_at: "2026-12-01", source_urls: [], hash: "hash" },
};
const known = {
  id: "one",
  name: "用户部署",
  upstream_model: "claude-haiku-5-5",
  pricing_model: "",
  pricing_source: "manual",
  supplier: "supplier-a",
  disabled: false,
  status: "reference_available",
  supported_dimensions: ["ordinary_input"],
  missing_dimensions: ["cache_write_12h"],
  required_context: ["standard"],
  reasons: ["deployed_prices_not_verified"],
};
/** 根据只读端点返回固定测试快照，用于组件展示；真实API结果另由回归与E2E验证。 */
function response(path: string) {
  if (path.endsWith("profiles")) return { version: "v2", data: [profile] };
  if (path.endsWith("coverage"))
    return {
      version: "v2",
      data: [
        known,
        {
          ...known,
          id: "two",
          name: "unknown-deployment",
          upstream_model: "unknown-model",
          status: "unknown",
          disabled: true,
          reasons: ["official_model_identity_unknown"],
        },
      ],
    };
  return {
    version: "v2",
    contracts: [
      {
        id: "newapi_04dfcbb7",
        revision: "04df",
        required_fields: ["prompt_tokens"],
        limitations: ["billing_tokens_are_expression_operands"],
      },
    ],
  };
}
/** 为双语测试提供真正上下文切换，保持搜索词不变。 */
function SwitchLanguage() {
  const { setLocale } = useI18n();
  return <button onClick={() => setLocale("en")}>EN</button>;
}
beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
  api.get.mockImplementation(async (path: string) => response(path));
});
afterEach(cleanup);

/** 进入页签自动读取规则目录；主表仅状态，详情保留缺项；双语和搜索保留用户输入，结束清理DOM。 */
it("lists supported and unknown deployments and exposes profiles in both languages", async () => {
  const user = userEvent.setup();
  render(
    <I18nProvider initialLocale="zh-CN">
      <SwitchLanguage />
      <PricingCoveragePanel accessToken="admin" />
    </I18nProvider>,
  );
  expect(await screen.findByText("2 个部署 · 1 个规则已覆盖 · 1 个规则未覆盖")).toBeVisible();
  expect(screen.getByText("unknown-deployment")).toBeVisible();
  expect(screen.queryByText("标准服务等级")).not.toBeInTheDocument();
  const knownRow = within(screen.getByRole("table")).getByRole("row", { name: /用户部署/ });
  await user.click(within(knownRow).getByRole("button", { name: "查看详情" }));
  expect(within(screen.getByRole("dialog")).getByText("标准服务等级")).toBeVisible();
  expect(within(screen.getByRole("dialog")).getByText("缓存写入（12 小时）")).toBeVisible();
  await user.keyboard("{Escape}");
  expect(screen.queryByText(/reconciliation\.pricing\./)).not.toBeInTheDocument();
  await user.click(screen.getByText("精确型号参考价卡", { selector: "summary" }));
  await user.click(screen.getByText("claude-haiku-5-5", { selector: "summary" }));
  expect(screen.getByText(/超过 100000 Token/)).toBeVisible();
  await user.type(screen.getByLabelText("筛选部署、型号或供应商"), "用户部署");
  expect(within(screen.getByRole("table")).queryByText("unknown-deployment")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "EN" }));
  expect(screen.getByLabelText("Filter deployments, models or suppliers")).toHaveValue("用户部署");
  expect(screen.getByText("2 deployments · 1 covered · 1 not covered")).toBeVisible();
  await user.click(within(screen.getByRole("table")).getByRole("button", { name: "View details" }));
  expect(within(screen.getByRole("dialog")).getByText("Standard service tier")).toBeVisible();
  await user.keyboard("{Escape}");
  expect(screen.queryByText(/reconciliation\.pricing\./)).not.toBeInTheDocument();
  await user.clear(screen.getByLabelText("Filter deployments, models or suppliers"));
  await user.click(screen.getByText("Reviewed gateway contracts and limitations"));
  expect(screen.getByText("billing_tokens are billing-expression operands, not raw usage")).toBeVisible();
});

/** 请求失败及跨版本快照必须给错误；重试成功后清除错误，不把失败显示为全部支持。 */
it("shows failed or inconsistent snapshots and recovers on explicit refresh", async () => {
  const user = userEvent.setup();
  api.get.mockRejectedValue(new Error("private-body"));
  render(
    <I18nProvider initialLocale="en">
      <PricingCoveragePanel accessToken="admin" />
    </I18nProvider>,
  );
  expect(await screen.findByRole("alert")).toHaveTextContent("Cannot load pricing references");
  expect(screen.queryByText("private-body")).not.toBeInTheDocument();
  api.get.mockImplementation(async (path: string) => ({
    ...response(path),
    version: path.endsWith("profiles") ? "different" : "v2",
  }));
  await user.click(screen.getByRole("button", { name: "Refresh" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Cannot load");
  api.get.mockImplementation(async (path: string) => response(path));
  await user.click(screen.getByRole("button", { name: "Refresh" }));
  expect(await screen.findByText("unknown-deployment")).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});
