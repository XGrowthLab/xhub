import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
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
  id: "source",
  name: "Example source",
  platform: "newapi",
  base_url: "https://billing.example",
  account_id: "7",
  upstream_key_ids: ["1"],
  supplier_ids: ["supplier"],
  timezone: "UTC",
  has_credential: true,
};
const run = {
  id: "run",
  source_id: "source",
  created_at: "2026-12-01T00:00:00Z",
  from: "2026-12-01",
  to: "2026-12-01",
  status: "incomplete",
  collection_complete: false,
  record_count: 0,
  matched_count: 0,
  totals: { xhub_usd: "0", supplier_usd: "0", difference_usd: "0", unknown_amounts: 0 },
  findings: [],
};

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
  api.get.mockImplementation(async (path: string) => {
    if (path === "/reconciliation/sources") return { data: [source] };
    if (path === "/credentials") return { data: [{ id: "supplier", credential_name: "Example supplier" }] };
    if (path.endsWith("/schedule")) return { enabled: false, hour: 2, lookback_days: 3, version: "1" };
    return { data: [] };
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** 在真实i18n内选中虚构来源，供组件边界测试复用；网络仅模拟管理契约，退出后清理DOM。 */
async function selectSource() {
  const user = userEvent.setup();
  render(
    <I18nProvider initialLocale="en">
      <ReconciliationPanel accessToken="fixture-session" />
    </I18nProvider>,
  );
  await user.selectOptions(
    screen.getByLabelText("Source"),
    await screen.findByRole("option", { name: "Example source" }),
  );
  await user.click(screen.getByRole("tab", { name: "Source", exact: true }));
  return user;
}

/** 验证公开来源编辑使用PUT且不回传空凭据；正常字段、取消草稿和供应商移除/恢复均可观察，无真实账务。 */
it("edits source scope without replaying a stored credential", async () => {
  const user = await selectSource();
  api.request.mockResolvedValue(source);
  await user.click(screen.getByRole("button", { name: "Edit" }));
  await user.clear(screen.getByLabelText("Billing platform URL"));
  await user.type(screen.getByLabelText("Billing platform URL"), "https://updated.example");
  await user.clear(screen.getByLabelText("Billing key IDs (optional)"));
  await user.type(screen.getByLabelText("Billing key IDs (optional)"), "2, 3, 2");
  await user.click(screen.getByText("Advanced settings", { selector: "summary" }));
  await user.clear(screen.getByLabelText("Billing timezone"));
  await user.type(screen.getByLabelText("Billing timezone"), "Asia/Shanghai");
  await user.click(screen.getByLabelText("Example supplier"));
  await user.click(screen.getByLabelText("Example supplier"));
  await user.click(screen.getByRole("button", { name: "Save source" }));
  await waitFor(() =>
    expect(api.request).toHaveBeenCalledWith(
      "PUT",
      "/reconciliation/sources/source",
      expect.objectContaining({
        body: expect.objectContaining({
          base_url: "https://updated.example",
          upstream_key_ids: ["2", "3"],
          timezone: "Asia/Shanghai",
          supplier_ids: ["supplier"],
        }),
      }),
    ),
  );
  expect(api.request.mock.calls[0][2].body).not.toHaveProperty("credential");
  await user.click(screen.getByRole("button", { name: "Edit" }));
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByLabelText("Name")).not.toBeInTheDocument();
  expect(api.request).toHaveBeenCalledTimes(1);
});

/** 验证删除需确认且成功后清空当前来源；取消不得写接口，模拟数据和confirm在测试结束恢复。 */
it("deletes only after confirmation and clears the active scope", async () => {
  const user = await selectSource();
  const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
  await user.click(screen.getByRole("button", { name: "Delete source" }));
  expect(api.delete).not.toHaveBeenCalled();
  confirm.mockReturnValue(true);
  await user.click(screen.getByRole("button", { name: "Delete source" }));
  await waitFor(() =>
    expect(api.delete).toHaveBeenCalledWith("/reconciliation/sources/source", { accessToken: "fixture-session" }),
  );
  expect(screen.getByRole("combobox", { name: "Source", exact: true })).toHaveValue("");
  expect(screen.queryByRole("button", { name: "Delete source" })).not.toBeInTheDocument();
});

/** 验证能力探测失败不会变成成功，恢复后展示样本数与限制；异常原文不泄漏，测试不调用真实上游。 */
it("recovers verification from a translated error and keeps capability limits", async () => {
  const user = await selectSource();
  api.post
    .mockRejectedValueOnce(new ApiError("private upstream diagnostic", 403, {}))
    .mockResolvedValueOnce({ can_sync: true, sample_count: 2, limitations: ["pricing_rule_not_verified"] });
  await user.click(screen.getByRole("button", { name: "Verify connection" }));
  expect(await screen.findByRole("alert")).not.toHaveTextContent("private upstream diagnostic");
  await user.click(screen.getByRole("button", { name: "Verify connection" }));
  expect(await screen.findByText("Billing endpoint readable · Samples: 2")).toBeVisible();
  await user.click(screen.getByText("Connection verification scope", { selector: "summary" }));
  expect(screen.getByText(/This checks only whether billing records can be read/)).toBeVisible();
  expect(screen.queryByText("Official pricing rules are not verified")).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

/** 成功后再次验证失败或同ID保存时必须清除旧能力；接口只模拟管理边界，真实401与保留凭据由E2E覆盖。 */
it("clears previous verification on a failed retry and a same-source edit", async () => {
  const user = await selectSource();
  const verified = { can_sync: true, sample_count: 2, limitations: [] };
  api.post
    .mockResolvedValueOnce(verified)
    .mockRejectedValueOnce(new ApiError("private failure", 401, {}))
    .mockResolvedValueOnce(verified);
  await user.click(screen.getByRole("button", { name: "Verify connection" }));
  expect(await screen.findByText("Billing endpoint readable · Samples: 2")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Verify connection" }));
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(screen.queryByText("Billing endpoint readable · Samples: 2")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Verify connection" }));
  expect(await screen.findByText("Billing endpoint readable · Samples: 2")).toBeVisible();
  api.request.mockResolvedValue(source);
  await user.click(screen.getByRole("button", { name: "Edit", exact: true }));
  await user.click(screen.getByRole("button", { name: "Save source", exact: true }));
  expect(await screen.findByText("Source saved.")).toBeVisible();
  expect(screen.queryByText("Billing endpoint readable · Samples: 2")).not.toBeInTheDocument();
  expect(screen.getByRole("tab", { name: "Source", exact: true })).toHaveAttribute("aria-selected", "true");
});

/** 来源写入成功但随后列表刷新失败时，旧验证立即失效；失败可见且不回滚已写入事实，结束清理模拟DOM。 */
it("invalidates verified capability when the saved source list fails to refresh", async () => {
  const user = await selectSource();
  api.post.mockResolvedValue({ can_sync: true, sample_count: 2, limitations: [] });
  await user.click(screen.getByRole("button", { name: "Verify connection" }));
  expect(await screen.findByText("Billing endpoint readable · Samples: 2")).toBeVisible();
  api.request.mockResolvedValue(source);
  api.get.mockRejectedValueOnce(new ApiError("private refresh diagnostic", 503, {}));
  await user.click(screen.getByRole("button", { name: "Edit", exact: true }));
  await user.click(screen.getByRole("button", { name: "Save source", exact: true }));
  expect(await screen.findAllByRole("alert")).not.toHaveLength(0);
  expect(api.request).toHaveBeenCalledOnce();
  expect(screen.queryByText("Billing endpoint readable · Samples: 2")).not.toBeInTheDocument();
  expect(screen.queryByText("private refresh diagnostic")).not.toBeInTheDocument();
});

/** 验证文件先预览再显式提交，坏JSON可恢复，quota按原文传递；此层只检查请求契约，真实导入已由E2E覆盖。 */
it("previews files and imports only after explicit confirmation", async () => {
  const user = await selectSource();
  await user.click(screen.getByRole("tab", { name: "Collection & schedule" }));
  await user.click(screen.getByText("Import a billing file", { selector: "summary" }));
  const bad = new File(["{"], "broken.json", { type: "application/json" });
  Object.defineProperty(bad, "text", { value: async () => "{" });
  await user.upload(screen.getByLabelText("Choose billing file"), bad);
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(api.post).not.toHaveBeenCalled();
  const records = [{ request_id: "preserved-id", quota: "9007199254740993" }];
  const file = new File([JSON.stringify(records)], "billing.json", { type: "application/json" });
  Object.defineProperty(file, "text", { value: async () => JSON.stringify(records) });
  await user.upload(screen.getByLabelText("Choose billing file"), file);
  expect(await screen.findByText("billing.json: 1 records parsed. Review fields and units.")).toBeVisible();
  expect(api.post).not.toHaveBeenCalled();
  await user.clear(screen.getByLabelText("Start date"));
  await user.type(screen.getByLabelText("Start date"), "2026-12-01");
  await user.clear(screen.getByLabelText("End date"));
  await user.type(screen.getByLabelText("End date"), "2026-12-01");
  await user.type(screen.getByLabelText("Quota per USD (historical file conversion)"), "500000");
  api.post.mockResolvedValue(run);
  await user.click(screen.getByRole("button", { name: "Confirm import and reconcile" }));
  await waitFor(() =>
    expect(api.post).toHaveBeenCalledWith("/reconciliation/sources/source/runs", {
      accessToken: "fixture-session",
      body: { from: "2026-12-01", to: "2026-12-01", records, quota_per_unit: "500000" },
    }),
  );
  expect(await screen.findByText("Bills collected and reconciliation results saved.")).toBeVisible();
});
