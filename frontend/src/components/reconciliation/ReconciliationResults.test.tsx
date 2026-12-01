import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider, useI18n } from "@/i18n";
import ReconciliationResults from "./ReconciliationResults";
import type { Run } from "./types";

afterEach(cleanup);
/** 用最小不完整批次验证已知零、未知金额、长编号、精度原文及筛选/导出事件；纯组件，不产生账务，结束清理DOM。 */
it("preserves precision and distinguishes unknown amounts from zero", async () => {
  const user = userEvent.setup();
  const onExport = vi.fn();
  const run: Run = {
    id: "run",
    source_id: "source",
    created_at: "",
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
        request_id: "supplier-request-20261201-18164533191410008268d9d6BjK9swhB",
        model: "用户模型",
        xhub_amount: "0",
        reasons: ["missing_amount"],
      },
    ],
  };
  render(
    <I18nProvider initialLocale="en">
      <ReconciliationResults detail={run} busy={false} onExport={onExport} />
    </I18nProvider>,
  );
  expect(screen.getByText(/1 records lack a verified amount/)).toBeVisible();
  expect(screen.getByText(/XHub totals retain their known USD bills/)).toBeVisible();
  expect(screen.getAllByText("Unknown")).toHaveLength(2);
  expect(screen.getByText("supplier-request-20261201-18164533191410008268d9d6BjK9swhB")).toBeVisible();
  expect(screen.getAllByText("0.000000000000000001 USD")).toHaveLength(2);
  expect(screen.getByText("Collection is incomplete. Full agreement cannot be verified.")).toBeVisible();
  await user.type(screen.getByLabelText("Filter by model, request, attempt or supplier"), "no-match");
  expect(screen.queryByText("supplier-request-20261201-18164533191410008268d9d6BjK9swhB")).not.toBeInTheDocument();
  await user.clear(screen.getByLabelText("Filter by model, request, attempt or supplier"));
  expect(screen.getByText("用户模型")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Export evidence" }));
  expect(onExport).toHaveBeenCalledOnce();
});

/** 使用真实语言上下文切换，验证尝试编号、来源、HTTP 状态、未确认结果与用户标识保持独立。 */
function SwitchAttemptLocale() {
  const { setLocale } = useI18n();
  return <button onClick={() => setLocale("en")}>EN</button>;
}

/** 验证两次尝试显示及筛选，缺失终态不能冒充已入库；语言切换不改模型、供应商和调用 ID。
 * 纯组件覆盖已完成/未知边界，结束清理 DOM 和语言存储，不调用外部服务。 */
it("shows distinct attempt evidence and translates unconfirmed outcomes", async () => {
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
  const user = userEvent.setup();
  const run: Run = {
    id: "attempts",
    source_id: "source",
    source: {
      id: "source",
      name: "原始来源",
      platform: "newapi",
      base_url: "",
      account_id: "7",
      upstream_key_ids: [],
      supplier_ids: ["stable-id"],
      supplier_names: ["历史供应商"],
      timezone: "UTC",
      has_credential: false,
      updated_at: "2026-12-01T01:00:00Z",
    },
    created_at: "2026-12-01T02:00:00Z",
    from: "",
    to: "",
    status: "incomplete",
    collection_complete: false,
    record_count: 2,
    matched_count: 2,
    totals: { xhub_usd: "0", supplier_usd: "0", difference_usd: "0", unknown_amounts: 1 },
    findings: [1, 2].map((ordinal) => ({
      id: `finding-${ordinal}`,
      status: ordinal === 1 ? "amounts_equal" : "unsupported",
      request_id: `upstream-${ordinal}`,
      model: "用户原模型",
      xhub_request_id: "shared-call",
      reasons: ordinal === 2 ? ["attempt_result_unconfirmed"] : [],
      xhub_amount: ordinal === 1 ? "0" : undefined,
      supplier_amount: "0",
      xhub_record: {
        request_id: "shared-call",
        supplier: `供应商-${ordinal}`,
        model: "用户原模型",
        amount: ordinal === 1 ? "0" : "",
        timestamp: "",
        upstream_id: `upstream-${ordinal}`,
        attempt_id: `attempt-${ordinal}`,
        attempt_ordinal: ordinal,
        attempt_state: "response_observed" as const,
        attempt_finalized: ordinal === 1,
        status_code: ordinal === 1 ? 400 : 200,
      },
    })),
  };
  render(
    <I18nProvider initialLocale="zh-CN">
      <SwitchAttemptLocale />
      <ReconciliationResults detail={run} busy={false} onExport={vi.fn()} />
    </I18nProvider>,
  );
  expect(screen.getByText("数据源：原始来源")).toBeVisible();
  expect(screen.getByText("供应商范围：历史供应商")).toBeVisible();
  expect(screen.getByText("批次创建时间：2026-12-01T02:00:00Z")).toBeVisible();
  expect(screen.getByText("尝试 1")).toBeVisible();
  expect(screen.getByText("尝试 2")).toBeVisible();
  expect(screen.getByText("上游 HTTP 400")).toBeVisible();
  expect(screen.getByText("本次尝试结果尚未确认")).toBeVisible();
  expect(screen.getAllByText("XHub 请求：shared-call")).toHaveLength(2);
  await user.click(screen.getByRole("button", { name: "EN", exact: true }));
  expect(screen.getByText("Source: 原始来源")).toBeVisible();
  expect(screen.getByText("Supplier scope: 历史供应商")).toBeVisible();
  expect(screen.getByText("Source last updated: 2026-12-01T01:00:00Z")).toBeVisible();
  expect(screen.getByText("Attempt 2")).toBeVisible();
  expect(screen.getByText("Attempt result is unconfirmed")).toBeVisible();
  expect(screen.getByText("Upstream HTTP 400")).toBeVisible();
  expect(screen.queryByText("尝试 1")).not.toBeInTheDocument();
  expect(screen.getAllByText("用户原模型")).toHaveLength(2);
  await user.type(screen.getByLabelText("Filter by model, request, attempt or supplier"), "attempt-2");
  expect(screen.queryByText("Attempt 1")).not.toBeInTheDocument();
  await user.click(screen.getByText("View evidence", { selector: "summary" }));
  expect(screen.getByText("Attempt outcome has not been confirmed; missing amounts remain unknown")).toBeVisible();
  expect(screen.getByText("供应商-2")).toBeVisible();
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
});
