import { expect, it } from "vitest";
import type { Finding, LocalRecord, ResolutionEvent, Run } from "./types";
import {
  billRelationship,
  canConfirmDirectCall,
  canConfirmFailure,
  collectionEvidenceOnly,
  comparisonStatus,
  differenceCause,
  findingTime,
  isConfirmedFailure,
  knownZero,
  reviewGroup,
  reviewStatus,
  scopeReasons,
  type ReviewContext,
} from "./triage";

/** 三关系只使用记录证据和已确定的机器状态；覆盖缺金额、歧义、旧数据及非法证据，不访问网络或修改输入。 */
it.each<[Partial<Finding>, string | null]>([
  [{ status: "unmatched_supplier", supplier_amount: "" }, "supplier_only"],
  [{ status: "unmatched_xhub", xhub_amount: undefined }, "xhub_only"],
  [{ status: "amounts_equal" }, "paired"],
  [{ status: "difference", reasons: ["model_difference"] }, "paired"],
  [{ status: "unsupported", supplier_record: { request_id: "supplier" } }, "supplier_only"],
  [{ status: "ambiguous", supplier_record: { request_id: "duplicated" } }, "supplier_only"],
  [{ status: "unsupported", xhub_record: failure().xhub_record, supplier_record: { quota: "bad" } }, "paired"],
  [{ status: "unsupported", xhub_record: failure().xhub_record }, "xhub_only"],
  [{ status: "unsupported", supplier_record: {}, supplier_amount: "0" }, null],
  [{ status: "unsupported", xhub_record: {} as LocalRecord, xhub_amount: "0" }, null],
  [{ status: "unsupported", supplier_record: [] }, null],
  [{ status: "future_status", supplier_record: "invalid" }, null],
])("preserves evidence-based bill relationships: %o", (patch, expected) => {
  const finding: Finding = {
    id: "r",
    model: "model",
    request_id: "request",
    reasons: [],
    status: "unsupported",
    ...patch,
  };
  const before = JSON.stringify(finding);
  expect(billRelationship(finding)).toBe(expected);
  expect(JSON.stringify(finding)).toBe(before);
});

/** 确证排除项仅放采集证据；重新打开、等待供应商及未知范围恢复主核查，人工说明不把其他账期混入金额。 */
it("separates confirmed collection exclusions without concealing reopened or uncertain evidence", () => {
  const finding = failure({ reasons: ["out_of_scope"] });
  const ctx = context();
  ctx.summary!.scope_reasons.failed = ["before_period"];
  expect(collectionEvidenceOnly(finding, ctx)).toBe(true);
  expect(collectionEvidenceOnly({ ...finding, reasons: [] }, ctx)).toBe(false);
  expect(collectionEvidenceOnly(finding, { run: ctx.run })).toBe(false);
  ctx.summary!.scope_reasons.failed = ["before_period", "missing_key"];
  expect(collectionEvidenceOnly(finding, ctx)).toBe(false);
  for (const [event, expected] of [
    [{ action: "reopen", state: "open" }, false],
    [{ action: "waiting_supplier", state: "waiting_supplier" }, false],
    [{ action: "accept_difference", state: "accepted", category: "other" }, true],
  ] as const) {
    const reviewed = context(true, event);
    reviewed.summary!.scope_reasons.failed = ["before_period"];
    expect(collectionEvidenceOnly(finding, reviewed)).toBe(expected);
  }
});

/** 构造具有完整失败终态的冻结证据；参数覆盖单个边界，返回独立对象，无外部数据或清理副作用。 */
function failure(patch: Partial<Finding> = {}): Finding {
  return {
    id: "failed",
    status: "unmatched_xhub",
    request_id: "r",
    model: "original-model",
    reasons: [],
    xhub_amount: "0",
    xhub_record: {
      request_id: "r",
      supplier: "s",
      model: "original-model",
      amount: "0",
      timestamp: "2026-12-02T01:00:00Z",
      upstream_id: "upstream",
      attempt_id: "attempt",
      attempt_finalized: true,
      attempt_state: "response_observed",
      status_code: 502,
    },
    ...patch,
  };
}
/** 构造批次与可靠摘要；可切换采集完整性或最新事件，用于验证分流优先级，不访问服务。 */
function context(complete = true, event?: Partial<ResolutionEvent>): ReviewContext {
  const run: Run = {
    id: "run",
    source_id: "source",
    created_at: "",
    from: "2026-12-02T00:00:00Z",
    to: "2026-12-03T00:00:00Z",
    status: "completed",
    collection_complete: complete,
    record_count: 0,
    matched_count: 0,
    totals: { xhub_usd: "0", supplier_usd: "0", difference_usd: "0", unknown_amounts: 0 },
  };
  return {
    run,
    summary: {
      run_id: "run",
      resolutions: event
        ? {
            failed: {
              id: "event",
              run_id: "run",
              finding_id: "failed",
              revision: 1,
              action: "confirm_failure",
              state: "accepted",
              previous_state: "open",
              category: "request_failed",
              cause: "insufficient_balance",
              reason: "Verified evidence",
              actor: { id: "a", kind: "admin", name: "Operator" },
              created_at: "2026-12-02T02:00:00Z",
              ...event,
            },
          }
        : {},
      scope_reasons: {},
    },
  };
}

/** 精确零判断覆盖缺失、无效、负零及极小非零；不使用浮点容差，不改原数据。 */
it.each([
  ["0", true],
  ["-0.000", true],
  ["0.0000000000001", false],
  [undefined, false],
  ["", false],
  ["NaN", false],
  ["0e0", false],
] as const)("recognizes only a known decimal zero: %s", (value, expected) => {
  expect(knownZero(value)).toBe(expected);
});

/** 验证失败资格的业务边界；无终态、计费用量、缺金额、冲突或非法证据均不能自动归档，无外部资源。 */
it.each<Partial<Finding>>([
  { xhub_amount: "" },
  { xhub_amount: "0.00000000001" },
  { supplier_amount: "0.1" },
  { supplier_record: { id: 1 } },
  { difference: "0.00000000001" },
  { difference: "bad" },
  { status: "ambiguous" },
  { model: "different-model" },
  ...[
    "model_difference",
    "duplicate_request_id",
    "out_of_scope",
    "missing_amount",
    "attempt_history_incomplete",
    "attempt_result_unconfirmed",
    "unsupported_currency",
    "unsupported_precision",
  ].map((reason) => ({ reasons: [reason] })),
  ...[
    { attempt_id: "" },
    { attempt_finalized: false },
    { attempt_state: "dispatch_started" as const },
    { status_code: 399 },
    { status_code: 600 },
    { usage_reported: true },
    { amount: "" },
    { amount: "1" },
    { usage: { output_tokens: 1 } },
    { usage: { input_tokens: -1 } },
    { usage: { input_tokens: "invalid" } },
    { usage: { input_tokens: null } },
    { raw_usage: { details: { cached_tokens: "1" } } },
    { usage: { details: [] } },
  ].map((patch) => ({ xhub_record: { ...failure().xhub_record!, ...patch } })),
])("keeps unsafe failure evidence for review: %o", (patch) => {
  const finding = failure(patch);
  const before = JSON.stringify(finding);
  expect(canConfirmFailure(finding)).toBe(false);
  expect(isConfirmedFailure(finding, context())).toBe(false);
  expect(reviewGroup(finding, context())).toBe("attention");
  expect(JSON.stringify(finding)).toBe(before);
});

/** 完整采集的无消费失败可自动分流；双方零允许不完整批次，单边未知与摘要失败不可隐藏，且省略false兼容Go。 */
it("requires complete collection or known zero supplier charge and a readable review summary", () => {
  const finding = failure({
    xhub_record: {
      ...failure().xhub_record!,
      usage: { input_tokens: 0, details: { cached_tokens: "0.0" } },
      raw_usage: {},
    },
  });
  expect(canConfirmFailure(finding)).toBe(true);
  expect(reviewGroup(finding, context())).toBe("failed");
  expect(reviewGroup(finding, context(false))).toBe("attention");
  expect(reviewGroup({ ...finding, supplier_amount: "0", supplier_record: { created_at: 1 } }, context(false))).toBe(
    "failed",
  );
  expect(reviewGroup(finding, { run: context().run })).toBe("attention");
});

/** 人工确认、重新打开和等待供应商覆盖自动判断；旧无分类接受事件兼容已说明，用户原因原样保存。 */
it("prioritizes reopen and waiting over automatic or manual failure classification", () => {
  expect(reviewGroup(failure(), context(false, {}))).toBe("failed");
  expect(reviewGroup(failure(), context(true, { action: "reopen", state: "open", category: undefined }))).toBe(
    "attention",
  );
  expect(reviewStatus(failure(), context(true, { action: "reopen", state: "open" }))).toBe("reopened");
  expect(
    reviewGroup(
      failure(),
      context(true, { action: "waiting_supplier", state: "waiting_supplier", category: undefined }),
    ),
  ).toBe("attention");
  expect(reviewStatus(failure(), context(true, { action: "waiting_supplier", state: "waiting_supplier" }))).toBe(
    "waiting_supplier",
  );
  expect(reviewGroup(failure(), context(true, { action: "accept_difference", category: undefined }))).toBe("explained");
  const outside = failure({ reasons: ["out_of_scope"] });
  const accepted = context(true, { action: "accept_difference", category: "other" });
  expect(reviewGroup(outside, accepted)).toBe("explained");
  expect(reviewStatus(outside, accepted)).toBe("explained");
  expect(scopeReasons(outside, accepted)).toEqual(["scope_unverified"]);
});

/** 上游零金额但仍有消费计量时不得归档失败；跨NewAPI/Sub2API缓存、媒体和嵌套桶覆盖正/负/非法输入。 */
it.each([
  { input_tokens: 1 },
  { output_tokens: "1" },
  { prompt_tokens: -1 },
  { completion_tokens: null },
  { cache_read_tokens: 1 },
  { cache_creation_1h_tokens: 1 },
  { cache_creation_12h_tokens: 1 },
  { image_count: 1 },
  { audio_input_tokens: 1 },
  { prompt_tokens_details: { cached_tokens: 1 } },
  { cache_creation: { ephemeral_5m_input_tokens: 1 } },
  { other: "invalid" },
  { other: { cache_tokens: 1 } },
  { other: { cache_creation_tokens_30m: 1 } },
  { other: { billing_tokens: { output_tokens: 1 } } },
  { other: { audio_tokens: "bad" } },
])("keeps supplier usage evidence visible: %o", (supplier_record) => {
  expect(canConfirmFailure(failure({ supplier_amount: "0", supplier_record }))).toBe(false);
  expect(reviewGroup(failure({ supplier_amount: "0", supplier_record }), context())).toBe("attention");
});

/** 全零上游计量允许失败，但其他数字型身份/单价/倍率不误判为消费；参数固定，无外部资源。 */
it("accepts zero supplier usage without treating identifiers or prices as consumption", () => {
  expect(
    canConfirmFailure(
      failure({
        supplier_amount: "0",
        supplier_record: {
          id: 99,
          created_at: 1796259600,
          prompt_tokens: 0,
          input_tokens: "0",
          cache_creation: { ephemeral_5m_input_tokens: 0 },
          other: { model_ratio: 2, billing_tokens: { input_tokens: "0" }, cache_tokens: "0" },
        },
      }),
    ),
  ).toBe(true);
});

/** 直连只能人工确认有上游金额且无本地记录的单边结果；空/负数、已有XHub账单均不能用来掩盖缺账。 */
it("limits direct-call confirmation to unpaired supplier bills with known nonnegative amounts", () => {
  const direct: Finding = {
    id: "f",
    status: "unmatched_supplier",
    request_id: "r",
    model: "m",
    reasons: [],
    supplier_amount: "0.1",
  };
  expect(canConfirmDirectCall(direct)).toBe(true);
  expect(canConfirmDirectCall({ ...direct, supplier_amount: "0" })).toBe(true);
  for (const patch of [
    { supplier_amount: "" },
    { supplier_amount: "-1" },
    { supplier_amount: "bad" },
    { xhub_amount: "0" },
    { xhub_record: failure().xhub_record },
    { status: "unsupported" },
  ])
    expect(canConfirmDirectCall({ ...direct, ...patch })).toBe(false);
  expect(reviewGroup(direct, context())).toBe("attention");
});

/** 只有明确时间/身份排除可进入本期未纳入；缺失/非法/未来原因和摘要缺失始终待核查，无证据篡改。 */
it.each([
  "before_period",
  "after_period",
  "account_mismatch",
  "key_mismatch",
  "non_consumption",
  "missing_account",
  "missing_key",
  "invalid_time",
  "missing_event_type",
  "invalid_scope",
  "future_reason",
])("explains scope reason %s without hiding malformed evidence", (reason) => {
  const finding = failure({ reasons: ["out_of_scope"] });
  const ctx = context();
  ctx.summary!.scope_reasons.failed = [reason];
  const excluded = ["before_period", "after_period", "account_mismatch", "key_mismatch", "non_consumption"].includes(
    reason,
  );
  expect(reviewGroup(finding, ctx)).toBe(excluded ? "outside" : "attention");
  expect(reviewStatus(finding, ctx)).toBe(excluded ? "outside" : "scope_uncertain");
  expect(scopeReasons(finding, { run: ctx.run })).toEqual(["scope_unverified"]);
});

/** 金额问题单列且精度内保持一致；按快照未配置、用量、费率、商业差额确定线索，不把原因等同已解决。 */
it("classifies monetary explanations from evidence without accepting an adjustment", () => {
  const finding: Finding = {
    id: "m",
    status: "difference",
    request_id: "r",
    model: "m",
    reasons: ["amount_difference"],
    xhub_amount: "0",
    supplier_amount: "0.1",
    difference: "0.1",
  };
  expect(reviewGroup(finding, context())).toBe("differences");
  expect(differenceCause(finding)).toBe("unexplained");
  expect(reviewGroup({ ...finding, reasons: ["amount_difference", "model_difference"] }, context())).toBe("attention");
  expect(reviewGroup({ ...finding, difference: "0.0000001" }, context())).toBe("equal");
  const estimate = { status: "unknown", components: [], reasons: [] };
  const analysis = {
    version: "1",
    normalization: { status: "known", contract: "x", reasons: [], evidence_hash: "h" },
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
  };
  expect(differenceCause({ ...finding, pricing_analysis: analysis })).toBe("price_configuration");
  expect(
    differenceCause({
      ...finding,
      pricing_analysis: {
        ...analysis,
        xhub_snapshot: {
          ...analysis.xhub_snapshot,
          reasons: [],
          usage_differences: [{ dimension: "output", supplier: 2, xhub_billed: 1, difference: 1 }],
        },
      },
    }),
  ).toBe("usage");
  expect(
    differenceCause({
      ...finding,
      pricing_analysis: {
        ...analysis,
        xhub_snapshot: {
          ...analysis.xhub_snapshot,
          reasons: [],
          rate_differences: [{ dimension: "input", billed_rate: "0", reference_rate: "1", difference: "-1" }],
        },
      },
    }),
  ).toBe("price_rule");
  expect(
    differenceCause({
      ...finding,
      pricing_analysis: {
        ...analysis,
        xhub_snapshot: undefined,
        differences: [{ kind: "supplier_actual_minus_base", amount_usd: "-0.1" }],
      },
    }),
  ).toBe("rounding");
  expect(
    differenceCause({
      ...finding,
      pricing_analysis: {
        ...analysis,
        xhub_snapshot: undefined,
        differences: [{ kind: "supplier_actual_minus_base", amount_usd: "0" }],
      },
    }),
  ).toBe("unexplained");
});

/** 两网关时间分别接受Unix秒和带时区文本；非法时间不猜测，保留本地时间回退，无外部资源。 */
it("reads both gateway timestamps and rejects invalid dates", () => {
  expect(findingTime(failure({ supplier_record: { created_at: 1796259600 } }))).toBe("2026-12-03T01:00:00.000Z");
  expect(findingTime(failure({ supplier_record: { created_at: "2026-12-02T00:00:00.001Z" } }))).toBe(
    "2026-12-02T00:00:00.001Z",
  );
  expect(findingTime(failure({ supplier_record: { created_at: "invalid" } }))).toBe("");
  expect(findingTime(failure())).toBe("2026-12-02T01:00:00Z");
});

/** 列表金额判断独立于人工接受；已知零/精度尾差正常，阈值外差额保留，缺值和冲突待确认，不修改输入。 */
it.each<[Partial<Finding>, string]>([
  [{ status: "amounts_equal", xhub_amount: "0", supplier_amount: "0", difference: "0" }, "equal"],
  [
    {
      status: "difference",
      xhub_amount: "0",
      supplier_amount: "0.00000001",
      difference: "0.00000001",
      reasons: ["amount_difference"],
    },
    "equal",
  ],
  [{ status: "difference", xhub_amount: "0", supplier_amount: "0.000001", difference: "0.000001" }, "differences"],
  [{ status: "amounts_equal", xhub_amount: "0", difference: "0" }, "pending"],
  [{ status: "difference", xhub_amount: "0", supplier_amount: "1e-6", difference: "0.000001" }, "pending"],
  [
    {
      status: "difference",
      xhub_amount: "0",
      supplier_amount: "1",
      difference: "1",
      reasons: ["unsupported_currency"],
    },
    "pending",
  ],
  [
    { status: "amounts_equal", xhub_amount: "0", supplier_amount: "0", difference: "0", reasons: ["out_of_scope"] },
    "pending",
  ],
  [{ status: "unmatched_supplier", supplier_amount: "1" }, "supplier_only"],
  [{ status: "unmatched_xhub", xhub_amount: "0" }, "xhub_only"],
  [{ status: "unsupported", supplier_record: { id: "foreign" }, reasons: ["out_of_scope"] }, "pending"],
  [{ status: "unsupported" }, "pending"],
])("shows compact comparison status for %o", (patch, expected) => {
  const finding: Finding = { id: "f", status: "unsupported", model: "model", request_id: "r", reasons: [], ...patch };
  const original = JSON.stringify(finding);
  const context = {
    run: {} as Run,
    summary: {
      run_id: "r",
      scope_reasons: {},
      resolutions: { f: { state: "accepted", category: "amount_difference" } as ResolutionEvent },
    },
  };
  expect(comparisonStatus(finding, context)).toBe(expected);
  expect(JSON.stringify(finding)).toBe(original);
});
