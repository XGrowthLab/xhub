import { isWithinPrecision } from "./presentation";
import type { Finding, LocalRecord, ReviewSummary, Run } from "./types";

/** 次级核查状态；不代替账单关系，已核实和失败不占缺账核查。 */
export type ReviewGroup = "attention" | "differences" | "failed" | "explained" | "equal" | "outside";
/** 主视图的三种账单关系；单边只表示当前证据没有配对，不证明另一侧从未发生调用。 */
export type BillRelationship = "supplier_only" | "xhub_only" | "paired";
/** 原始证据给出的差额类别；仅定位原因线索，不自动接受差额。 */
export type DifferenceCause = "price_configuration" | "price_rule" | "usage" | "rounding" | "unexplained";
/** 分流所需的完整账期与最新人工状态；摘要不可用时不能自动隐藏可能已重新打开的记录。 */
export interface ReviewContext {
  run: Run;
  summary?: ReviewSummary;
}
const excludedReasons = ["before_period", "after_period", "account_mismatch", "key_mismatch", "non_consumption"];
const decimal = /^-?\d+(?:\.\d+)?$/;
const failureConflicts = [
  "model_difference",
  "duplicate_request_id",
  "out_of_scope",
  "missing_amount",
  "attempt_history_incomplete",
  "attempt_result_unconfirmed",
  "unsupported_currency",
  "unsupported_precision",
];

/** 核查原始记录是否含可读取字段；供账单关系判断使用，空对象、数组和非法类型不冒充一侧账单。
 * 参数来自可能不完整的旧快照，返回是否有对象证据，不读取或修改业务金额。 */
function hasRecordEvidence(record: unknown): boolean {
  if (record == null || typeof record !== "object" || Array.isArray(record)) return false;
  return Object.keys(record).length > 0;
}

/** 根据冻结记录和已确定机器状态判断双方证据的关系，供主分类与计数使用。
 * 参数为单条对账结果；返回三种关系，完全缺少归属证据时返回 null 并留待核查。
 * 有记录但缺金额仍属于该侧；人工处理不改变关系，不能凭缺少金额认定缺账或直接调用。 */
export function billRelationship(finding: Finding): BillRelationship | null {
  const paired = ["amounts_equal", "difference"].includes(finding.status);
  const hasSupplier = hasRecordEvidence(finding.supplier_record) || finding.status === "unmatched_supplier" || paired;
  const hasXhub = hasRecordEvidence(finding.xhub_record) || finding.status === "unmatched_xhub" || paired;
  if (hasSupplier && hasXhub) return "paired";
  if (hasSupplier) return "supplier_only";
  if (hasXhub) return "xhub_only";
  return null;
}

/** 判断记录是否只属于采集证据详情；只接受已核实的范围排除理由，不根据空金额排除。
 * 参数包含冻结记录和人工摘要；返回 true 时不加入三关系列表或计数，但原证据/金额不变。
 * 重新打开、等待供应商和缺失范围依据必须继续可核查；人工备注不能让正常范围外记录混入本期。 */
export function collectionEvidenceOnly(finding: Finding, context: ReviewContext): boolean {
  if (!finding.reasons.includes("out_of_scope")) return false;
  const resolution = context.summary?.resolutions[finding.id];
  if (resolution?.action === "reopen" || resolution?.state === "waiting_supplier") return false;
  return scopeReasons(finding, context).every((reason) => excludedReasons.includes(reason));
}

/** 判断金额是否为已知十进制零；空值、异常及科学计数法均不冒充零，用于失败证据边界。 */
export function knownZero(value?: string): boolean {
  return value != null && /^-?0+(?:\.0+)?$/.test(value);
}

/** 检查已提供用量树是否含非零或非法数值；只验证证据，不根据 HTTP 状态补造用量。
 * 无字段允许省略；已提供的嵌套计量必须全为零，非法类型、负数和正数均保守拒绝自动归档。 */
function hasMeasuredUsage(value: unknown): boolean {
  if (value === undefined) return false;
  if (typeof value === "number") return !Number.isFinite(value) || value !== 0;
  if (typeof value === "string") return !knownZero(value);
  if (value && typeof value === "object" && !Array.isArray(value)) return Object.values(value).some(hasMeasuredUsage);
  return true;
}

/** 检查两网关已保存的消费计量字段；只读取已知计量与分桶，账号、时间、倍率和单价不能被误当用量。
 * 参数可为空的供应商证据；已知正用量、负数或非法类型均拒绝零费失败分类，未提供字段不补造。 */
function hasSupplierUsage(record: unknown): boolean {
  if (record == null) return false;
  if (typeof record !== "object" || Array.isArray(record)) return true;
  const row = record as Record<string, unknown>;
  const media = [
    "image_count",
    "image_input_tokens",
    "image_output_tokens",
    "image_tokens",
    "audio_tokens",
    "audio_input_tokens",
    "audio_output_tokens",
  ];
  const fields = [
    "input_tokens",
    "output_tokens",
    "prompt_tokens",
    "completion_tokens",
    "cache_read_tokens",
    "cache_creation_tokens",
    "cache_creation_5m_tokens",
    "cache_creation_1h_tokens",
    "cache_creation_30m_tokens",
    "cache_creation_12h_tokens",
    ...media,
  ];
  const buckets = [
    "prompt_tokens_details",
    "completion_tokens_details",
    "cache_write_tokens_details",
    "cache_creation",
  ];
  if ([...fields, ...buckets].some((key) => key in row && hasMeasuredUsage(row[key]))) return true;
  if (!("other" in row)) return false;
  if (!row.other || typeof row.other !== "object" || Array.isArray(row.other)) return true;
  const other = row.other as Record<string, unknown>;
  return [
    "cache_tokens",
    "cache_creation_tokens",
    "cache_creation_tokens_5m",
    "cache_creation_tokens_1h",
    "cache_creation_tokens_30m",
    "cache_creation_tokens_12h",
    ...media,
    "billing_tokens",
    "prompt_tokens_details",
    "completion_tokens_details",
    "cache_write_tokens_details",
  ].some((key) => key in other && hasMeasuredUsage(other[key]));
}

/** 核验逐尝试失败终态；无尝试、未完成、非HTTP失败或已报告用量均不通过，供失败确认使用。
 * Go 的 usage_reported=false 使用 omitempty，只有完整逐尝试记录才允许将省略值解释为 false。 */
function finalFailureAttempt(local?: LocalRecord): boolean {
  if (!local?.attempt_id) return false;
  const finalized = local.attempt_finalized === true && local.attempt_state === "response_observed";
  const failedStatus = local.status_code != null && local.status_code >= 400 && local.status_code <= 599;
  return finalized && failedStatus && local.usage_reported !== true;
}

/** 核验双方已知金额均零；真正没有上游记录允许缺少上游金额，已有记录缺金额不能自动认定免费。
 * 同时检查本地账单值和差额，避免展示值为零但逐尝试账单或差额仍收费的冲突。 */
function zeroFailureAmounts(finding: Finding): boolean {
  const xhubZero = knownZero(finding.xhub_amount) && knownZero(finding.xhub_record?.amount);
  const noSupplierEvidence = !Object.keys(finding.supplier_record ?? {}).length;
  const supplierZero = knownZero(finding.supplier_amount) || (noSupplierEvidence && !finding.supplier_amount);
  const noDifference = !finding.difference || knownZero(finding.difference);
  return xhubZero && supplierZero && noDifference;
}

/** 验证失败确认的终态、金额和双方用量；输入冻结明细，返回人工确认资格，不改变证据。
 * 上游金额缺失可人工核实，但计量、收费、模型或匹配冲突不得由失败分类掩盖。 */
export function canConfirmFailure(finding: Finding): boolean {
  const local = finding.xhub_record;
  if (!finalFailureAttempt(local) || !local || !zeroFailureAmounts(finding)) return false;
  if (finding.model && local.model && finding.model !== local.model) return false;
  if (hasMeasuredUsage(local.usage) || hasMeasuredUsage(local.raw_usage) || hasSupplierUsage(finding.supplier_record))
    return false;
  const supported = ["unmatched_xhub", "amounts_equal", "difference"].includes(finding.status);
  return supported && !finding.reasons.some((reason) => failureConflicts.includes(reason));
}

/** 判断单边上游账单能否记录“已确认直连”；只开放有已知上游金额且没有 XHub 金额的人工入口。 */
export function canConfirmDirectCall(finding: Finding): boolean {
  if (finding.status !== "unmatched_supplier" || finding.reasons.includes("out_of_scope")) return false;
  if (finding.xhub_amount || finding.xhub_record) return false;
  const amount = finding.supplier_amount ?? "";
  const nonnegative = !amount.startsWith("-") || knownZero(amount);
  return decimal.test(amount) && nonnegative;
}

/** 判断本批次能否自动列为请求失败；必须先读取人工状态，避免重新打开后再次被自动隐藏。
 * 双方已知零，或完整采集中只有本地失败且没有上游记录，才满足展示边界；不证明资金结算。 */
export function isConfirmedFailure(finding: Finding, context: ReviewContext): boolean {
  if (!context.summary || context.summary.resolutions[finding.id]?.action === "reopen") return false;
  if (!canConfirmFailure(finding)) return false;
  const completeWithoutSupplier =
    context.run.collection_complete === true &&
    finding.status === "unmatched_xhub" &&
    !Object.keys(finding.supplier_record ?? {}).length;
  return knownZero(finding.supplier_amount) || completeWithoutSupplier;
}

/** 返回逐条范围理由；摘要缺失或无理由时保守标为无法确认，不从账号配置或日期猜测事实。 */
export function scopeReasons(finding: Finding, context: ReviewContext): string[] {
  if (!finding.reasons.includes("out_of_scope")) return [];
  const reasons = context.summary?.scope_reasons[finding.id];
  const knownReasons = [
    ...excludedReasons,
    "missing_account",
    "missing_key",
    "invalid_time",
    "missing_event_type",
    "invalid_scope",
  ];
  return reasons?.length
    ? Array.from(new Set(reasons.map((reason) => (knownReasons.includes(reason) ? reason : "scope_unverified"))))
    : ["scope_unverified"];
}

/** 为列表统一分类；重新打开优先，范围字段缺失需核查，只有明确原因的正常排除进入本期未纳入。
 * 人工接受只改变工作分组；金额差异与缺账分开，金额相同也不代表官方规则已经认证。 */
export function reviewGroup(finding: Finding, context: ReviewContext): ReviewGroup {
  const resolution = context.summary?.resolutions[finding.id];
  if (resolution?.action === "reopen" || resolution?.state === "waiting_supplier") return "attention";
  if (resolution?.state === "accepted") return resolution.category === "request_failed" ? "failed" : "explained";
  if (finding.reasons.includes("out_of_scope")) {
    return scopeReasons(finding, context).every((reason) => excludedReasons.includes(reason)) ? "outside" : "attention";
  }
  if (isConfirmedFailure(finding, context)) return "failed";
  if (finding.status === "amounts_equal" || isWithinPrecision(finding)) return "equal";
  const knownAmounts = [finding.xhub_amount, finding.supplier_amount, finding.difference].every((value) =>
    decimal.test(value ?? ""),
  );
  const unpaired = finding.reasons.some((reason) =>
    ["model_difference", "attempt_result_unconfirmed", "ambiguous_match", "unsupported_currency"].includes(reason),
  );
  const comparableDifference = knownAmounts && !knownZero(finding.difference) && !unpaired;
  if (finding.status === "difference" && comparableDifference) return "differences";
  return "attention";
}

/** 生成列表和详情共用状态键；分流状态覆盖旧机器标签，无法确认范围和重新打开不会误标正常。 */
export function reviewStatus(finding: Finding, context: ReviewContext): string {
  const group = reviewGroup(finding, context);
  const resolution = context.summary?.resolutions[finding.id];
  if (resolution?.action === "reopen") return "reopened";
  if (resolution?.state === "waiting_supplier") return "waiting_supplier";
  if (["failed", "explained"].includes(group)) return group;
  if (finding.reasons.includes("out_of_scope")) return group === "outside" ? "outside" : "scope_uncertain";
  return isWithinPrecision(finding) ? "within_precision" : finding.status;
}

/** 根据已保存价格分析提取可验证的原因线索；未配置优先，非零用量/费率差其次，不凭金额比例猜原因。
 * 输入不可变明细，返回筛选分类；无足够分析时明确保留“尚未解释”，用户确认另由处理记录保存。 */
export function differenceCause(finding: Finding): DifferenceCause {
  const analysis = finding.pricing_analysis;
  const snapshot = analysis?.xhub_snapshot;
  if (snapshot?.reasons?.includes("price_snapshot_unpriced")) return "price_configuration";
  if (snapshot?.usage_differences?.some((value) => value.difference !== 0)) return "usage";
  if (snapshot?.rate_differences?.some((value) => decimal.test(value.difference ?? "") && !knownZero(value.difference)))
    return "price_rule";
  if (
    analysis?.differences?.some(
      (value) =>
        value.kind === "supplier_actual_minus_base" && decimal.test(value.amount_usd) && !knownZero(value.amount_usd),
    )
  )
    return "rounding";
  return "unexplained";
}

/** 读取证据时间用于与半开账期对照；上游 created_at 允许 Unix 秒或带时区字符串，不返回猜测时间。 */
export function findingTime(finding: Finding): string {
  const supplier = finding.supplier_record as { created_at?: unknown } | undefined;
  const stamp = supplier?.created_at ?? finding.xhub_record?.timestamp;
  if (typeof stamp === "number" || (typeof stamp === "string" && /^\d+$/.test(stamp))) {
    const date = new Date(Number(stamp) * 1000);
    return Number.isFinite(date.getTime()) ? date.toISOString() : "";
  }
  return typeof stamp === "string" && Number.isFinite(Date.parse(stamp)) ? stamp : "";
}

/** 为紧凑账单列表生成金额比较状态；输入冻结明细与人工摘要，返回双边金额或单边缺账状态。
 * 配对且金额完整时才判断一致；人工接受不改变算术结果，缺失/币种冲突/范围不明均待确认。
 * 已确认失败只用于单边账单，具体失败原因仍由详情展示；此函数不修改证据或持久化状态。 */
export function comparisonStatus(
  finding: Finding,
  context: ReviewContext,
): "equal" | "differences" | "pending" | "supplier_only" | "xhub_only" | "failed" {
  const relationship = billRelationship(finding);
  if (relationship === "paired") {
    const amountsKnown = [finding.xhub_amount, finding.supplier_amount, finding.difference].every((value) =>
      decimal.test(value ?? ""),
    );
    const uncertain = finding.reasons.some((reason) =>
      [
        "out_of_scope",
        "unsupported_currency",
        "unsupported_precision",
        "model_difference",
        "ambiguous_match",
        "attempt_result_unconfirmed",
      ].includes(reason),
    );
    if (!amountsKnown || uncertain) return "pending";
    if ((finding.status === "amounts_equal" && knownZero(finding.difference)) || isWithinPrecision(finding))
      return "equal";
    if (finding.status === "difference" && !knownZero(finding.difference)) return "differences";
    return "pending";
  }
  if (finding.reasons.includes("out_of_scope")) return "pending";
  if (reviewGroup(finding, context) === "failed") return "failed";
  return relationship ?? "pending";
}
