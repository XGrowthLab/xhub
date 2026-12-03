import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "@/i18n";
import ReconciliationResults from "./ReconciliationResults";
import type { Run } from "./types";
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/components/networking", () => ({
  getProxyBaseUrl: () => "",
  getGlobalLitellmHeaderName: () => "Authorization",
}));
vi.mock("@/lib/http/client", async (original) => ({
  ...(await original<typeof import("@/lib/http/client")>()),
  createApiClient: () => api,
}));
afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  api.get.mockImplementation(async (path: string) =>
    path.endsWith("review-summary")
      ? { run_id: "run", resolutions: {}, scope_reasons: { "42": ["before_period"] } }
      : { latest: null, data: [], next_before_revision: 0 },
  );
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
});

/** 单边账单在列表、概览和原值中按方向说明；双语覆盖正常/失败尝试及真缺金额，保留原模型和证据，清理DOM。 */
it.each(["zh-CN", "en"] as const)("explains unmatched and genuinely unknown amounts in %s", async (locale) => {
  const user = userEvent.setup();
  const en = locale === "en";
  const noXhub = en ? "No matching XHub bill" : "未匹配 XHub 账单";
  const noSupplier = en ? "No matching supplier bill" : "未匹配上游账单";
  const cannotCompare = en ? "Cannot compare" : "无法比较";
  const unknown = en ? "Unknown" : "未知";
  const single = { id: "only", request_id: "original-request", model: "用户模型", reasons: [] };
  const run: Run = {
    ...base,
    findings: [
      { ...single, id: "supplier", model: "supplier-only", status: "unmatched_supplier", supplier_amount: "0.002" },
      { ...single, id: "missing", model: "missing-amount", status: "unmatched_supplier", supplier_amount: "" },
      ...[200, 502].map((status) => ({
        ...single,
        id: `xhub-${status}`,
        model: `用户模型-${status}`,
        status: "unmatched_xhub",
        xhub_amount: "0",
        xhub_record: {
          request_id: "original-request",
          supplier: "supplier",
          model: "用户模型",
          amount: "0",
          timestamp: "",
          upstream_id: "upstream",
          status_code: status,
        },
      })),
    ],
  };
  const before = JSON.stringify(run);
  render(
    <I18nProvider initialLocale={locale}>
      <ReconciliationResults detail={run} busy={false} onExport={vi.fn()} />
    </I18nProvider>,
  );
  const table = screen.getByRole("table");
  const missing = within(table).getByRole("row", { name: /missing-amount/ });
  expect(within(missing).getByText(noXhub)).toBeVisible();
  expect(within(missing).getByText(unknown)).toBeVisible();
  expect(within(table).getAllByText(cannotCompare)).toHaveLength(4);
  for (const model of ["supplier-only", "missing-amount", "用户模型-200", "用户模型-502"]) {
    const row = within(table).getByRole("row", { name: new RegExp(model) });
    await user.click(within(row).getByRole("button", { name: en ? "View evidence" : "查看证据" }));
    const dialog = screen.getByRole("dialog");
    const label = model.startsWith("用户模型") ? noSupplier : noXhub;
    await user.click(within(dialog).getByText(en ? "Original recorded amounts" : "查看原始记账金额"));
    expect(within(dialog).getAllByText(label)).toHaveLength(2);
    expect(within(dialog).getAllByText(cannotCompare)).toHaveLength(2);
    if (model === "missing-amount") expect(within(dialog).getAllByText(unknown)).toHaveLength(2);
    else expect(within(dialog).queryByText(unknown)).not.toBeInTheDocument();
    if (model.startsWith("用户模型")) {
      expect(within(dialog).getByText("0 USD")).toBeVisible();
      expect(within(dialog).getByText(en ? /missing match does not mean zero/i : /缺少配对账单不代表/)).toBeVisible();
    }
    if (model === "用户模型-502")
      expect(within(dialog).getByText(en ? /This request returned HTTP 502/ : /本次请求返回 HTTP 502/)).toBeVisible();
    if (model === "supplier-only")
      expect(
        within(dialog).getByText(en ? /Check for direct upstream calls/ : /请核对是否直接调用了上游/),
      ).toBeVisible();
    await user.keyboard("{Escape}");
  }
  expect(JSON.stringify(run)).toBe(before);
});
const base: Run = {
  id: "run",
  source_id: "source",
  created_at: "2026-12-01T02:00:00Z",
  from: "",
  to: "",
  status: "incomplete",
  collection_complete: false,
  record_count: 1,
  matched_count: 0,
  totals: {
    xhub_usd: "0",
    supplier_usd: "0.000000000000000001",
    difference_usd: "0.000000000000000001",
    unknown_amounts: 1,
    noncomparable_currency_records: 1,
  },
  findings: [
    {
      id: "finding",
      status: "unsupported",
      request_id: "preserved-request-id",
      model: "用户模型",
      xhub_amount: "0",
      reasons: ["missing_amount"],
    },
  ],
};
/** 汇总与明细统一六位且不吞掉五/六位非零金额；中英文均可访问，原值按需展开，输入证据不变，结束清理 DOM。 */
it.each(["zh-CN", "en"] as const)("keeps six-decimal summaries and original evidence in %s", async (locale) => {
  const run = {
    ...base,
    totals: {
      xhub_usd: "0.000014",
      supplier_usd: "1.234567890123",
      difference_usd: "1.234553890123",
      unknown_amounts: 0,
    },
  };
  const original = JSON.stringify(run);
  const en = locale === "en";
  render(
    <I18nProvider initialLocale={locale}>
      <ReconciliationResults detail={run} busy={false} onExport={vi.fn()} />
    </I18nProvider>,
  );
  expect(
    within(screen.getByRole("group", { name: en ? "XHub charge" : "XHub 入账" })).getByText("0.000014"),
  ).toBeVisible();
  expect(
    within(screen.getByRole("group", { name: en ? "Supplier bill" : "供应商账单" })).getByText("≈ 1.234568"),
  ).toBeVisible();
  expect(within(screen.getByRole("group", { name: en ? "Difference" : "差额" })).getByText("≈ 1.234554")).toBeVisible();
  const user = userEvent.setup();
  await user.click(screen.getByText(en ? "Comparison scope & amount details" : "核对范围与金额详情"));
  await user.click(screen.getByText(en ? "Original recorded amounts" : "查看原始记账金额", { selector: "summary" }));
  expect(screen.getByText("1.234567890123 USD")).toBeVisible();
  expect(JSON.stringify(run)).toBe(original);
});
/** 验证精确金额按需展开且微小非零不变零；未知金额/未完整提示常驻，空筛选可恢复，导出只调用回调，结束清理DOM。 */
it("keeps exact amounts accessible, unknowns visible and filters recoverable", async () => {
  const user = userEvent.setup();
  const onExport = vi.fn();
  render(
    <I18nProvider initialLocale="en">
      <ReconciliationResults detail={base} busy={false} onExport={onExport} />
    </I18nProvider>,
  );
  expect(screen.getByText(/1 records lack a verified amount/)).toBeVisible();
  expect(screen.getByText(/XHub totals retain their known USD bills/)).toBeVisible();
  expect(screen.getAllByText("Below 0.000001").length).toBeGreaterThan(0);
  expect(screen.queryByText("1e-18")).not.toBeInTheDocument();
  expect(screen.getAllByText("Unknown")).toHaveLength(2);
  await user.click(screen.getByText("Comparison scope & amount details"));
  await user.click(screen.getByText("Original recorded amounts", { selector: "summary" }));
  expect(screen.getAllByText("0.000000000000000001 USD")).toHaveLength(2);
  await user.type(screen.getByLabelText("Filter by model, request, attempt or supplier"), "no-match");
  expect(screen.getByText("No matching records")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "View all records" }));
  expect(screen.getByText("用户模型")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Export evidence" }));
  expect(onExport).toHaveBeenCalledOnce();
});
/** 真实i18n切换用于验证已打开侧栏；用户模型和证据不翻译，不产生网络写入。 */
function SwitchLocale() {
  const { setLocale } = useI18n();
  return <button onClick={() => setLocale("en")}>EN</button>;
}
/** 概览紧凑展示，完整尝试/未知终态/原文放侧栏；验证双语和Escape关闭后恢复列表，结束清理DOM。 */
it("opens precise attempt evidence in a bilingual drawer", async () => {
  const user = userEvent.setup();
  const run = {
    ...base,
    findings: [
      {
        ...base.findings![0],
        xhub_record: {
          request_id: "shared-call",
          supplier: "供应商-2",
          model: "用户模型",
          amount: "",
          timestamp: "",
          upstream_id: "upstream-2",
          attempt_id: "attempt-2",
          attempt_ordinal: 2,
          attempt_state: "response_observed" as const,
          attempt_finalized: false,
          status_code: 400,
        },
      },
    ],
  };
  render(
    <I18nProvider initialLocale="zh-CN">
      <SwitchLocale />
      <ReconciliationResults detail={run} busy={false} onExport={vi.fn()} />
    </I18nProvider>,
  );
  expect(screen.queryByText("上游 HTTP 400")).not.toBeInTheDocument();
  await user.type(screen.getByLabelText("筛选模型、请求、尝试或供应商"), "attempt-2");
  await user.click(screen.getByRole("button", { name: "查看证据" }));
  expect(screen.getByText("本次尝试结果尚未确认")).toBeVisible();
  expect(screen.getByText("上游 HTTP 400")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "EN", hidden: true }));
  expect(screen.getByText("Attempt result is unconfirmed")).toBeVisible();
  expect(screen.getByText("Upstream HTTP 400")).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "Raw evidence" }));
  expect(screen.getByText(/"attempt_id": "attempt-2"/)).toBeVisible();
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.getByLabelText("Filter by model, request, attempt or supplier")).toHaveValue("attempt-2");
});
/** 大批次只显示20行，分页/切分组/清空搜索回到有效页；范围外不混入待核查，金额相同不冒充规则认证。 */
it("paginates findings and preserves exact export scope through filters", async () => {
  const user = userEvent.setup();
  const run = {
    ...base,
    collection_complete: true,
    totals: { ...base.totals, unknown_amounts: 0, noncomparable_currency_records: 0 },
    findings: Array.from({ length: 43 }, (_, i) => ({
      ...base.findings![0],
      id: String(i),
      model: "model-" + i,
      status: i === 41 ? "amounts_equal" : "difference",
      reasons: i === 42 ? ["out_of_scope"] : [],
      supplier_record: i === 42 ? { created_at: "2026-12-01T01:00:00Z" } : undefined,
    })),
  };
  render(
    <I18nProvider initialLocale="en">
      <ReconciliationResults detail={run} busy={false} onExport={vi.fn()} accessToken="session" />
    </I18nProvider>,
  );
  expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(21);
  await user.click(screen.getByRole("button", { name: "Next page" }));
  expect(screen.getByText("model-20")).toBeVisible();
  await user.selectOptions(screen.getByLabelText("Review status"), "equal");
  expect(screen.getByText("model-41")).toBeVisible();
  expect(screen.getByRole("button", { name: "Previous page" })).toBeDisabled();
  await user.click(await screen.findByText("Excluded collection records (1)", { selector: "summary" }));
  expect(screen.getByText("model-42")).toBeVisible();
  expect(screen.queryByText("model-20")).not.toBeInTheDocument();
  const table = screen.getByRole("table", { name: "Excluded collection records", exact: true });
  expect(within(table).queryByText("Unknown")).not.toBeInTheDocument();
  expect(within(table).getByRole("columnheader", { name: "Reason excluded" })).toBeVisible();
  await user.click(within(table).getByRole("button", { name: "View evidence" }));
  expect(within(screen.getByRole("dialog")).queryByText("Unknown")).not.toBeInTheDocument();
  expect(
    within(screen.getByRole("dialog")).getByText(/They are retained as evidence and excluded from totals/),
  ).toBeVisible();
});

/** 精度内记录统一汇总并退出待核查；中英文验证分组、零净额/非零绝对额、侧栏无差异警告及原值保留，结束清理DOM。 */
it.each(["zh-CN", "en"] as const)("groups precision matches without repetitive alerts in %s", async (locale) => {
  const user = userEvent.setup();
  const tiny = {
    ...base.findings![0],
    status: "difference",
    reasons: ["amount_difference"],
    supplier_amount: "0.0000008",
    xhub_amount: "0",
    difference: "0.0000008",
  };
  const run: Run = {
    ...base,
    collection_complete: true,
    totals: { ...base.totals, unknown_amounts: 0 },
    findings: [
      { ...tiny, id: "tiny-a", model: "tiny-a" },
      { ...tiny, id: "tiny-b", model: "tiny-b", difference: "-0.0000008" },
      { ...tiny, id: "threshold", model: "threshold", difference: "0.000001" },
      { ...tiny, id: "conflict", model: "conflict", reasons: ["amount_difference", "model_difference"] },
      { ...base.findings![0], id: "unknown", model: "unknown" },
    ],
  };
  const before = JSON.stringify(run);
  render(
    <I18nProvider initialLocale={locale}>
      <ReconciliationResults detail={run} busy={false} onExport={vi.fn()} />
    </I18nProvider>,
  );
  const en = locale === "en";
  expect(
    screen.getByText(en ? "2 records to review · 1 amount differences" : "2 条待核查 · 1 条金额差异"),
  ).toBeVisible();
  expect(within(screen.getByRole("table")).queryByText("tiny-a")).not.toBeInTheDocument();
  const summary = screen.getByLabelText(en ? "Differences within precision" : "精度内差额汇总");
  await user.click(within(summary).getByText(en ? /Records within precision: 2/ : /已合并 2 条精度内差额/));
  expect(within(summary).getByText("0.0000016 USD")).toBeVisible();
  expect(within(summary).getByText("0 USD")).toBeVisible();
  await user.selectOptions(screen.getByLabelText(en ? "Review status" : "处理状态"), "equal");
  const table = screen.getByRole("table");
  expect(within(table).queryByText(en ? "Amount difference" : "金额差异")).not.toBeInTheDocument();
  expect(within(table).getAllByLabelText(en ? "Within precision" : "精度内一致")).toHaveLength(2);
  await user.click(within(table).getAllByRole("button", { name: en ? "View evidence" : "查看证据" })[0]);
  const dialog = screen.getByRole("dialog");
  expect(dialog).not.toHaveTextContent(en ? "Amount difference" : "金额差异");
  expect(dialog).not.toHaveTextContent(en ? "Amounts differ" : "双方金额不同");
  await user.click(within(dialog).getByText(en ? "Original recorded amounts" : "查看原始记账金额"));
  expect(within(dialog).getAllByText("0.0000008 USD")).toHaveLength(2);
  expect(JSON.stringify(run)).toBe(before);
});
