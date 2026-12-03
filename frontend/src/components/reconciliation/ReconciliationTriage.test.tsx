import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/i18n";
import ReconciliationResults from "./ReconciliationResults";
import type { Finding, ResolutionEvent, ReviewSummary, Run } from "./types";

const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock("@/components/networking", () => ({
  getProxyBaseUrl: () => "",
  getGlobalLitellmHeaderName: () => "Authorization",
}));
vi.mock("@/lib/http/client", async (original) => ({
  ...(await original<typeof import("@/lib/http/client")>()),
  createApiClient: () => api,
}));
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  document.cookie = "xhub_locale=; max-age=0; path=/";
});
afterEach(cleanup);

/** 生成真实UI分流所需的冻结失败证据；只用声明的测试数据，不调用外部网关或修改既有账单。 */
function failed(id: string): Finding {
  return {
    id,
    model: id,
    request_id: id,
    status: "unmatched_xhub",
    xhub_amount: "0",
    reasons: [],
    xhub_record: {
      request_id: id,
      supplier: "供应商原名",
      model: id,
      amount: "0",
      timestamp: "2026-12-02T08:16:30Z",
      upstream_id: "upstream",
      attempt_id: "attempt-" + id,
      attempt_state: "response_observed",
      attempt_finalized: true,
      status_code: 502,
    },
  };
}
/** 提供有价差、已确认失败、自动失败、时间排除和缺账号的批次；返回原始证据供双语与不篡改断言。 */
function fixture(): { run: Run; summary: ReviewSummary } {
  const estimate = { status: "unknown", components: [], reasons: [] };
  const money: Finding = {
    id: "unpriced",
    model: "用户原始模型",
    request_id: "unpriced",
    status: "difference",
    xhub_amount: "0",
    supplier_amount: "0.044362",
    difference: "0.044362",
    reasons: ["amount_difference"],
    pricing_analysis: {
      version: "1",
      normalization: { status: "unknown", contract: "", reasons: [], evidence_hash: "h" },
      estimate,
      differences: [],
      xhub_snapshot: {
        status: "unknown",
        reasons: ["price_snapshot_unpriced"],
        estimate,
        rate_differences: [],
        usage_differences: [],
        difference_components: [],
      },
    },
  };
  const run: Run = {
    id: "run",
    source_id: "source",
    source: {
      id: "source",
      name: "Demo Sub2API",
      platform: "sub2api",
      base_url: "https://example.invalid",
      account_id: "1",
      supplier_ids: ["s"],
      upstream_key_ids: [],
      timezone: "Asia/Shanghai",
      has_credential: true,
    },
    created_at: "2026-12-02T08:17:42Z",
    from: "2026-12-02T08:16:04Z",
    to: "2026-12-02T08:17:28Z",
    status: "completed",
    collection_complete: true,
    record_count: 4,
    matched_count: 1,
    totals: { xhub_usd: "0", supplier_usd: "0.044362", difference_usd: "0.044362", unknown_amounts: 0 },
    findings: [
      failed("balance-failed"),
      failed("auto-failed"),
      money,
      {
        id: "early",
        model: "early-model",
        request_id: "early",
        status: "unsupported",
        reasons: ["out_of_scope"],
        supplier_record: { created_at: "2026-12-01T18:00:00Z" },
      },
      {
        id: "missing-account",
        model: "missing-account-model",
        request_id: "missing-account",
        status: "unsupported",
        reasons: ["out_of_scope"],
        supplier_record: { created_at: "2026-12-02T08:16:30Z" },
      },
      {
        id: "direct",
        model: "direct-model",
        request_id: "direct",
        status: "unmatched_supplier",
        reasons: [],
        supplier_amount: "0.001188",
      },
    ],
  };
  const event: ResolutionEvent = {
    id: "confirmation",
    run_id: "run",
    finding_id: "balance-failed",
    revision: 1,
    action: "confirm_failure",
    state: "accepted",
    previous_state: "open",
    category: "request_failed",
    cause: "insufficient_balance",
    reason: "已查上游错误正文，余额不足。",
    actor: { id: "admin", kind: "session", name: "核查人原名" },
    created_at: "2026-12-03T01:00:00Z",
  };
  return {
    run,
    summary: {
      run_id: "run",
      resolutions: { "balance-failed": event },
      scope_reasons: { early: ["before_period"], "missing-account": ["missing_account"] },
    },
  };
}

/** 双语验证三种关系与紧凑金额状态；具体失败原因进入单笔详情，不猜测直连或覆盖原始金额，清理DOM。 */
it.each(["zh-CN", "en"] as const)("keeps concise relationships and evidence details in %s", async (locale) => {
  const user = userEvent.setup();
  const en = locale === "en";
  const { run, summary } = fixture();
  const before = JSON.stringify(run);
  api.get.mockImplementation(async (path: string) =>
    path.endsWith("review-summary") ? summary : { latest: null, data: [], next_before_revision: 0 },
  );
  render(
    <I18nProvider initialLocale={locale}>
      <ReconciliationResults detail={run} busy={false} accessToken="session" onExport={vi.fn()} />
    </I18nProvider>,
  );
  const relations = screen.getByRole("group", { name: en ? "Bill relationship" : "账单关系" });
  await waitFor(() =>
    expect(
      within(relations).getByRole("button", { name: en ? /^Supplier-only bills\s*2$/ : /^上游单边账单\s*2$/ }),
    ).toBeVisible(),
  );
  expect(within(relations).getAllByRole("button")).toHaveLength(3);
  const table = screen.getByRole("table", { name: en ? "Comparison records" : "对账记录" });
  expect(within(table).queryByText(en ? "Insufficient upstream balance" : "上游余额不足")).not.toBeInTheDocument();
  expect(screen.queryByLabelText(en ? "Difference cause" : "差异原因")).not.toBeInTheDocument();
  await user.selectOptions(screen.getByLabelText(en ? "Amount status" : "金额状态"), "differences");
  expect(within(table).getByText(en ? "Amounts differ" : "金额不一致")).toBeVisible();
  expect(within(table).getAllByRole("row")).toHaveLength(2);
  await user.click(within(relations).getByRole("button", { name: en ? /^XHub-only bills/ : /^XHub 单边账单/ }));
  expect(within(table).getAllByText(en ? "Request failed" : "请求失败")).toHaveLength(2);
  await user.click(
    within(within(table).getByRole("row", { name: /balance-failed/ })).getByRole("button", {
      name: en ? "View evidence" : "查看证据",
    }),
  );
  const drawer = screen.getByRole("dialog");
  expect(within(drawer).getByText("已查上游错误正文，余额不足。")).toBeVisible();
  expect(within(drawer).getByText(/核查人原名/)).toBeVisible();
  expect(within(drawer).getByText(en ? "Insufficient upstream balance" : "上游余额不足")).toBeVisible();
  await user.keyboard("{Escape}");
  await user.click(
    screen.getByText(en ? "Excluded collection records (1)" : "采集时排除的记录（1）", { selector: "summary" }),
  );
  const excluded = screen.getByRole("table", {
    name: en ? "Excluded collection records" : "采集时排除的记录",
    exact: true,
  });
  expect(within(excluded).getByText(en ? "Before this billing window" : "早于本次账期")).toBeVisible();
  await user.click(within(excluded).getByRole("button", { name: en ? "View evidence" : "查看证据" }));
  expect(
    within(screen.getByRole("dialog")).getByText(
      en ? /Billing window:.*16:16:04.*16:17:28/ : /账期范围：.*16:16:04.*16:17:28/,
    ),
  ).toBeVisible();
  expect(JSON.stringify(run)).toBe(before);
});

/** 摘要失败时单边失败不被误确认；读取恢复才显示失败状态，错误原文不泄露，结束清理DOM。 */
it("retains uncertain failures when review evidence fails and recovers", async () => {
  const user = userEvent.setup();
  const { run, summary } = fixture();
  api.get.mockRejectedValueOnce(new Error("private backend details")).mockResolvedValue(summary);
  render(
    <I18nProvider initialLocale="en">
      <ReconciliationResults detail={run} busy={false} accessToken="session" onExport={vi.fn()} />
    </I18nProvider>,
  );
  expect(await screen.findByRole("alert")).toHaveTextContent("Potential exceptions remain visible");
  const table = screen.getByRole("table", { name: "Comparison records" });
  expect(within(table).queryByText("Request failed")).not.toBeInTheDocument();
  expect(within(table).getAllByText("Supplier bill missing")).toHaveLength(2);
  await user.click(screen.getByRole("button", { name: "Retry classifications" }));
  await waitFor(() => expect(within(table).getAllByText("Request failed")).toHaveLength(2));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.queryByText("private backend details")).not.toBeInTheDocument();
});

/** 人工确认与重新打开只改变证据，不改变单边账单身份；提交原文与版本保持正确，无真实账务副作用。 */
it("keeps missing-side status after reviewing and reopening a direct call", async () => {
  const user = userEvent.setup();
  const { run, summary } = fixture();
  run.findings = [run.findings!.find((item) => item.id === "direct")!];
  summary.resolutions = {};
  const before = JSON.stringify(run);
  api.get.mockImplementation(async (path: string) =>
    path.endsWith("review-summary")
      ? { ...summary, resolutions: { ...summary.resolutions } }
      : {
          latest: summary.resolutions.direct ?? null,
          data: summary.resolutions.direct ? [summary.resolutions.direct] : [],
          next_before_revision: 0,
        },
  );
  api.post.mockImplementation(
    async (
      _path: string,
      options: {
        body: { action: ResolutionEvent["action"]; reason: string; category?: string; expected_revision: number };
      },
    ) => {
      const body = options.body;
      const event: ResolutionEvent = {
        id: "event-" + body.expected_revision,
        run_id: "run",
        finding_id: "direct",
        revision: body.expected_revision + 1,
        action: body.action,
        state: body.action === "reopen" ? "open" : "accepted",
        previous_state: "open",
        category: body.category,
        reason: body.reason,
        actor: { id: "admin", kind: "session", name: "Operator" },
        created_at: "2026-12-03T01:00:00Z",
      };
      summary.resolutions.direct = event;
      return event;
    },
  );
  render(
    <I18nProvider initialLocale="en">
      <ReconciliationResults detail={run} busy={false} accessToken="session" onExport={vi.fn()} />
    </I18nProvider>,
  );
  await user.click(await screen.findByRole("button", { name: "View evidence" }));
  await user.click(screen.getByRole("tab", { name: "Review finding" }));
  await user.selectOptions(await screen.findByLabelText("Review action"), "confirm_direct_call");
  await user.type(screen.getByLabelText("Reason and evidence"), "已核实为直连请求");
  await user.click(screen.getByRole("button", { name: "Append review record" }));
  expect(await screen.findByText("Review record saved with an audit entry.")).toBeVisible();
  expect(api.post.mock.calls[0][1].body).toMatchObject({
    action: "confirm_direct_call",
    category: "direct_upstream",
    expected_revision: 0,
    reason: "已核实为直连请求",
  });
  await user.keyboard("{Escape}");
  const table = screen.getByRole("table", { name: "Comparison records" });
  expect(within(table).getByText("XHub bill missing")).toBeVisible();
  expect(within(table).queryByText("Reviewed with evidence")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "View evidence" }));
  expect(within(screen.getByRole("tabpanel", { name: "Overview" })).getByText("已核实为直连请求")).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "Review finding" }));
  await user.selectOptions(await screen.findByLabelText("Review action"), "reopen");
  await user.type(screen.getByLabelText("Reason and evidence"), "Need another check");
  await user.click(screen.getByRole("button", { name: "Append review record" }));
  await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));
  expect(api.post.mock.calls[1][1].body).toEqual({
    finding_id: "direct",
    action: "reopen",
    reason: "Need another check",
    expected_revision: 1,
  });
  await user.keyboard("{Escape}");
  expect(within(table).getByText("XHub bill missing")).toBeVisible();
  expect(api.get.mock.calls.filter(([path]) => path.endsWith("review-summary"))).toHaveLength(3);
  expect(JSON.stringify(run)).toBe(before);
});

/** 无归属或缺金额必须保持待确认，已证实排除记录独立分页；导出调用不受过滤影响，结束清理DOM。 */
it("keeps unconfirmed bills visible and paginates excluded evidence", async () => {
  const user = userEvent.setup();
  const { run, summary } = fixture();
  const onExport = vi.fn();
  const excluded = run.findings!.find((finding) => finding.id === "early")!;
  run.findings = [
    { id: "legacy", status: "unsupported", request_id: "legacy", model: "legacy-model", reasons: [] },
    {
      id: "missing",
      status: "amounts_equal",
      request_id: "missing",
      model: "missing-amount",
      reasons: [],
      xhub_amount: "0",
      difference: "0",
    },
    ...Array.from({ length: 41 }, (_, index) => ({ ...excluded, id: `early-${index}`, model: `early-model-${index}` })),
  ];
  summary.scope_reasons = Object.fromEntries(run.findings.slice(2).map((finding) => [finding.id, ["before_period"]]));
  api.get.mockResolvedValue(summary);
  render(
    <I18nProvider initialLocale="en">
      <ReconciliationResults detail={run} busy={false} accessToken="session" onExport={onExport} />
    </I18nProvider>,
  );
  const table = screen.getByRole("table", { name: "Comparison records" });
  await waitFor(() => expect(within(table).getAllByRole("row")).toHaveLength(3));
  expect(within(table).getAllByText("Needs confirmation")).toHaveLength(2);
  await user.selectOptions(screen.getByLabelText("Amount status"), "equal");
  expect(within(table).getAllByRole("row")).toHaveLength(1);
  await user.click(screen.getByRole("button", { name: "Clear filters" }));
  await user.click(screen.getByText("Excluded collection records (41)", { selector: "summary" }));
  const excludedTable = screen.getByRole("table", { name: "Excluded collection records", exact: true });
  expect(within(excludedTable).getAllByRole("row")).toHaveLength(21);
  await user.click(screen.getByRole("button", { name: "Next excluded page" }));
  expect(within(excludedTable).getByText("early-model-20")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Next excluded page" }));
  expect(within(excludedTable).getByText("early-model-40")).toBeVisible();
  expect(screen.getByRole("button", { name: "Next excluded page" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Export evidence" }));
  expect(onExport).toHaveBeenCalledOnce();
});
