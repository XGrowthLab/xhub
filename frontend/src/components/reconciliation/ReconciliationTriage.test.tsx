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

/** 双语验证独立差额/失败/账期视图、具体原因及人工依据；用户原文与精确账单不变，测试结束清理DOM。 */
it.each(["zh-CN", "en"] as const)("explains failure, amount and scope categories in %s", async (locale) => {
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
  await screen.findByText(en ? "2 records to review · 1 amount differences" : "2 条待核查 · 1 条金额差异");
  const relations = screen.getByRole("group", { name: en ? "Bill relationship" : "账单关系" });
  expect(within(relations).getAllByRole("button")).toHaveLength(3);
  expect(
    within(relations).getByRole("button", {
      name: en ? /^Supplier bill · XHub unmatched\s*2$/ : /^上游有 · XHub 未匹配\s*2$/,
    }),
  ).toBeVisible();
  expect(
    within(relations).getByRole("button", {
      name: en ? /^XHub bill · supplier unmatched\s*2$/ : /^XHub 有 · 上游未匹配\s*2$/,
    }),
  ).toBeVisible();
  expect(within(relations).getByRole("button", { name: en ? /^Both sides\s*1$/ : /^两边都有\s*1$/ })).toBeVisible();
  expect(
    screen.getByText(en ? "2 records to review · 1 amount differences" : "2 条待核查 · 1 条金额差异"),
  ).toBeVisible();
  expect(
    within(screen.getByRole("table", { name: en ? "Comparison records" : "对账记录" })).getByText(
      en ? "Upstream account is missing" : "缺少上游账号",
    ),
  ).toBeVisible();
  await user.selectOptions(screen.getByLabelText(en ? "Review status" : "处理状态"), "differences");
  await user.selectOptions(screen.getByLabelText(en ? "Difference cause" : "差异原因"), "price_configuration");
  expect(
    within(screen.getByRole("table", { name: en ? "Comparison records" : "对账记录" })).getByText(
      en ? "Pricing not configured" : "价格未配置",
    ),
  ).toBeVisible();
  expect(
    within(screen.getByRole("table", { name: en ? "Comparison records" : "对账记录" })).getByText("用户原始模型"),
  ).toBeVisible();
  await user.selectOptions(screen.getByLabelText(en ? "Difference cause" : "差异原因"), "usage");
  expect(screen.getByText(en ? "No matching records" : "没有符合条件的记录")).toBeVisible();
  await user.selectOptions(screen.getByLabelText(en ? "Review status" : "处理状态"), "failed");
  const failedTable = screen.getByRole("table", { name: en ? "Comparison records" : "对账记录" });
  expect(within(failedTable).getByText(en ? "Insufficient upstream balance" : "上游余额不足")).toBeVisible();
  expect(
    within(failedTable).getByText(en ? "HTTP 502 · exact cause not confirmed" : "HTTP 502 · 具体原因尚未确认"),
  ).toBeVisible();
  expect(
    within(failedTable).queryByText(en ? "Upstream service unavailable" : "上游服务不可用"),
  ).not.toBeInTheDocument();
  await user.click(
    within(within(failedTable).getByRole("row", { name: /balance-failed/ })).getByRole("button", {
      name: en ? "View evidence" : "查看证据",
    }),
  );
  const drawer = screen.getByRole("dialog");
  expect(within(drawer).getByText("已查上游错误正文，余额不足。")).toBeVisible();
  expect(within(drawer).getByText(/核查人原名/)).toBeVisible();
  await user.keyboard("{Escape}");
  await user.click(
    screen.getByText(en ? "Excluded collection records (1)" : "采集时排除的记录（1）", { selector: "summary" }),
  );
  const excludedTable = screen.getByRole("table", {
    name: en ? "Excluded collection records" : "采集时排除的记录",
    exact: true,
  });
  expect(within(excludedTable).getByText(en ? "Before this billing window" : "早于本次账期")).toBeVisible();
  await user.click(within(excludedTable).getByRole("button", { name: en ? "View evidence" : "查看证据" }));
  const scope = screen.getByRole("dialog");
  expect(within(scope).getByText(en ? /Record time:.*02:00:00/ : /记录时间：.*02:00:00/)).toBeVisible();
  expect(
    within(scope).getByText(en ? /Billing window:.*16:16:04.*16:17:28/ : /账期范围：.*16:16:04.*16:17:28/),
  ).toBeVisible();
  expect(within(scope).getByText(en ? "Time zone: Asia/Shanghai" : "时区：Asia/Shanghai")).toBeVisible();
  expect(JSON.stringify(run)).toBe(before);
});

/** 摘要失败必须明确提示且不能隐去已确认或自动失败；重试后恢复分组，内部异常正文不进入UI，清理DOM。 */
it("keeps exceptions visible when summary loading fails and recovers on retry", async () => {
  const user = userEvent.setup();
  const { run, summary } = fixture();
  api.get.mockRejectedValueOnce(new Error("private backend details")).mockResolvedValue(summary);
  render(
    <I18nProvider initialLocale="en">
      <ReconciliationResults detail={run} busy={false} accessToken="session" onExport={vi.fn()} />
    </I18nProvider>,
  );
  expect(await screen.findByRole("alert")).toHaveTextContent("Potential exceptions remain visible");
  expect(screen.getByText("5 records to review · 1 amount differences")).toBeVisible();
  expect(screen.queryByText("private backend details")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Retry classifications" }));
  expect(await screen.findByText("2 records to review · 1 amount differences")).toBeVisible();
  await user.selectOptions(screen.getByLabelText("Review status"), "failed");
  expect(within(screen.getByRole("table", { name: "Comparison records" })).getAllByRole("row")).toHaveLength(3);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

/** 人工确认直连立即更新已说明，重新打开立即回待核查；同时验证提交版本、原始理由和摘要刷新，不重写账单。 */
it("refreshes result groups after confirming and reopening a direct upstream call", async () => {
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
  await user.selectOptions(screen.getByLabelText("Review status"), "explained");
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
  await user.selectOptions(screen.getByLabelText("Review status"), "attention");
  expect(within(screen.getByRole("table", { name: "Comparison records" })).getByText("Reopened")).toBeVisible();
  expect(api.get.mock.calls.filter(([path]) => path.endsWith("review-summary"))).toHaveLength(3);
  expect(JSON.stringify(run)).toBe(before);
});

/** 三个主关系与次级状态正交；已确认失败仍属XHub单边，缺金额不抹除双方，清空筛选恢复全部本期记录且不改导出。 */
it("keeps exactly three primary relationships independent from review status", async () => {
  const user = userEvent.setup();
  const { run, summary } = fixture();
  const onExport = vi.fn();
  api.get.mockResolvedValue(summary);
  render(
    <I18nProvider initialLocale="en">
      <ReconciliationResults detail={run} busy={false} accessToken="session" onExport={onExport} />
    </I18nProvider>,
  );
  await screen.findByText("2 records to review · 1 amount differences");
  expect(screen.getByText("Showing: All bill relationships · To review")).toBeVisible();
  const relationGroup = screen.getByRole("group", { name: "Bill relationship" });
  expect(within(relationGroup).getAllByRole("button")).toHaveLength(3);
  const table = screen.getByRole("table", { name: "Comparison records" });
  await user.click(within(relationGroup).getByRole("button", { name: /^XHub bill · supplier unmatched/ }));
  expect(screen.getByLabelText("Review status")).toHaveValue("all");
  expect(within(table).getAllByRole("row")).toHaveLength(3);
  expect(within(table).getAllByText("Request failed")).toHaveLength(2);
  await user.selectOptions(screen.getByLabelText("Review status"), "attention");
  expect(within(table).getAllByRole("row")).toHaveLength(1);
  await user.click(within(relationGroup).getByRole("button", { name: /^Supplier bill · XHub unmatched/ }));
  expect(within(table).getByText("missing-account-model")).toBeVisible();
  expect(within(table).getByText("direct-model")).toBeVisible();
  expect(within(table).queryByText("Direct upstream call")).not.toBeInTheDocument();
  await user.click(within(relationGroup).getByRole("button", { name: /^Both sides/ }));
  expect(within(table).getByText("用户原始模型")).toBeVisible();
  expect(within(table).getAllByRole("row")).toHaveLength(2);
  await user.type(screen.getByLabelText("Filter by model, request, attempt or supplier"), "not-a-model");
  await user.click(screen.getByRole("button", { name: "Clear filters" }));
  expect(within(table).getAllByRole("row")).toHaveLength(6);
  expect(within(table).queryByText("early-model")).not.toBeInTheDocument();
  expect(screen.getByText("Showing: All bill relationships · All")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Export evidence" }));
  expect(onExport).toHaveBeenCalledOnce();
});

/** 采集排除证据独立分页，不占主关系；缺归属旧记录保留核查、已证实排除项可查看原始详情，结束清理DOM。 */
it("paginates excluded collection evidence while retaining unknown bill relationships", async () => {
  const user = userEvent.setup();
  const { run, summary } = fixture();
  const excluded = run.findings!.find((finding) => finding.id === "early")!;
  run.findings = [
    { id: "legacy", status: "unsupported", request_id: "legacy", model: "legacy-model", reasons: [] },
    ...Array.from({ length: 41 }, (_, index) => ({ ...excluded, id: `early-${index}`, model: `early-model-${index}` })),
  ];
  summary.scope_reasons = Object.fromEntries(run.findings.slice(1).map((finding) => [finding.id, ["before_period"]]));
  api.get.mockResolvedValue(summary);
  render(
    <I18nProvider initialLocale="en">
      <ReconciliationResults detail={run} busy={false} accessToken="session" onExport={vi.fn()} />
    </I18nProvider>,
  );
  await screen.findByText("1 records to review · 0 amount differences");
  const relationGroup = screen.getByRole("group", { name: "Bill relationship" });
  for (const button of within(relationGroup).getAllByRole("button")) expect(button).toHaveTextContent(/0$/);
  expect(screen.getByText("Bill relationship unconfirmed")).toBeVisible();
  expect(screen.getByText(/1 records lack enough evidence to identify the bill relationship/)).toBeVisible();
  await user.click(screen.getByText("Excluded collection records (41)", { selector: "summary" }));
  const excludedTable = screen.getByRole("table", { name: "Excluded collection records", exact: true });
  expect(within(excludedTable).getAllByRole("row")).toHaveLength(21);
  await user.click(screen.getByRole("button", { name: "Next excluded page" }));
  expect(within(excludedTable).getByText("early-model-20")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Next excluded page" }));
  expect(within(excludedTable).getByText("early-model-40")).toBeVisible();
  expect(within(excludedTable).getAllByRole("row")).toHaveLength(2);
  expect(screen.getByRole("button", { name: "Next excluded page" })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: "Previous excluded page" }));
  expect(within(excludedTable).getByText("early-model-20")).toBeVisible();
  expect(screen.getByRole("table", { name: "Comparison records" })).toHaveTextContent("legacy-model");
});
