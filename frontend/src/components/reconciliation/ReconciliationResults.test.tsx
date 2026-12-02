import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "@/i18n";
import ReconciliationResults from "./ReconciliationResults";
import type { Run } from "./types";
afterEach(cleanup);
beforeEach(() => {
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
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
    })),
  };
  render(
    <I18nProvider initialLocale="en">
      <ReconciliationResults detail={run} busy={false} onExport={vi.fn()} />
    </I18nProvider>,
  );
  expect(within(screen.getByRole("table")).getAllByRole("row")).toHaveLength(21);
  await user.click(screen.getByRole("button", { name: "Next page" }));
  expect(screen.getByText("model-20")).toBeVisible();
  await user.click(screen.getByRole("button", { name: /^Equal amounts/ }));
  expect(screen.getByText("model-41")).toBeVisible();
  expect(screen.getByRole("button", { name: "Previous page" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: /^Out of scope/ }));
  expect(screen.getByText("model-42")).toBeVisible();
  expect(screen.queryByText("model-20")).not.toBeInTheDocument();
  const table = screen.getByRole("table");
  expect(within(table).queryByText("Unknown")).not.toBeInTheDocument();
  expect(within(table).getAllByLabelText("Excluded from this comparison")).toHaveLength(3);
  await user.click(within(table).getByRole("button", { name: "View evidence" }));
  expect(within(screen.getByRole("dialog")).queryByText("Unknown")).not.toBeInTheDocument();
  expect(
    within(screen.getByRole("dialog")).getByText(/They are retained as evidence and excluded from totals/),
  ).toBeVisible();
});
