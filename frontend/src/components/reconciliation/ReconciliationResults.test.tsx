import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
import ReconciliationResults from "./ReconciliationResults";
import type { Run } from "./types";

afterEach(cleanup);
/** 用最小不完整批次验证已知零、未知金额、精度原文及筛选/导出事件；纯组件，不产生账务，结束清理DOM。 */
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
    },
    findings: [
      {
        id: "finding",
        status: "unsupported",
        request_id: "request-original",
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
  expect(screen.getAllByText("Unknown")).toHaveLength(2);
  expect(screen.getAllByText("0.000000000000000001 USD")).toHaveLength(2);
  expect(screen.getByText("Collection is incomplete. Full agreement cannot be verified.")).toBeVisible();
  await user.type(screen.getByLabelText("Filter by model or request ID"), "no-match");
  expect(screen.queryByText("request-original")).not.toBeInTheDocument();
  await user.clear(screen.getByLabelText("Filter by model or request ID"));
  expect(screen.getByText("用户模型")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Export evidence" }));
  expect(onExport).toHaveBeenCalledOnce();
});
