import type { Finding } from "./types";

/** 缺值的展示原因；区分缺少配对账单与账单本身缺金额，不参与记账。 */
export type MissingAmountReason = "unmatchedXhubBill" | "unmatchedSupplierBill" | "notComparable";

/** 为列表和详情解释缺失的金额字段；输入冻结明细和金额字段，返回本地化键后缀或未确定。
 * 已知值（包括零）优先保留；仅单边状态可确认缺少配对，其他缺值继续显示未知，不改原证据。 */
export function missingAmountReason(
  finding: Finding,
  field: "xhub_amount" | "supplier_amount" | "difference",
): MissingAmountReason | undefined {
  if (finding[field] != null && finding[field] !== "") return;
  if (field === "xhub_amount" && finding.status === "unmatched_supplier") return "unmatchedXhubBill";
  if (field === "supplier_amount" && finding.status === "unmatched_xhub") return "unmatchedSupplierBill";
  if (field === "difference" && ["unmatched_supplier", "unmatched_xhub"].includes(finding.status))
    return "notComparable";
}

/** 将十进制金额统一按最多六位小数四舍五入并去尾零，供汇总和明细展示，不参与记账。
 * 参数为后端原始字符串；纯字符串/BigInt运算避免浮点尾差，非零小额显示界限而非零，异常输入原样保留。 */
export function previewAmount(value?: string): string {
  if (!value) return "";
  const digits = 6;
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (!match) return value;
  const [, sign, whole, fraction = ""] = match;
  const head = fraction.slice(0, digits).padEnd(digits, "0");
  let scaled = BigInt(whole + head);
  const tail = fraction.slice(digits);
  const approximate = /[1-9]/.test(tail);
  if (scaled === BigInt(0) && approximate) {
    const unit = "0." + "0".repeat(digits - 1) + "1";
    return sign ? "> −" + unit : "< " + unit;
  }
  if (tail[0] >= "5") scaled += BigInt(1);
  const rounded = scaled.toString().padStart(digits + 1, "0");
  const prefix = sign && scaled !== BigInt(0) ? sign : "";
  const decimal = `${rounded.slice(0, -digits)}.${rounded.slice(-digits)}`.replace(/\.?0+$/, "");
  return `${approximate ? "≈ " : ""}${prefix}${decimal}`;
}

/** 判断已确认非零十进制差额是否小于0.000001美元；只用于可读提示，未知/零/异常均不归为微小差异。 */
export function isTinyDifference(value?: string): boolean {
  return !!value && /^-?0+\.0{6}\d*[1-9]\d*$/.test(value);
}

/** 将批次时间按指定来源时区与界面语言呈现；无效日期或时区回退原文，避免破坏历史证据。 */
export function displayTime(value: string, locale: string, timezone = "UTC"): string {
  if (!value) return "—";
  try {
    return new Intl.DateTimeFormat(locale, {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).format(new Date(value));
  } catch {
    return value;
  }
}

/** 判断已配对记录是否仅有六位精度以下的金额尾差；输入冻结证据，返回展示容差结论，不修改机器状态。
 * 通用规则/历史覆盖提示仍保留；模型冲突、未确认尝试、缺金额或未来未知原因不能被金额容差掩盖。 */
export function isWithinPrecision(finding: Finding): boolean {
  const amountsKnown = [finding.xhub_amount, finding.supplier_amount].every(
    (value) => value != null && /^-?\d+(?:\.\d+)?$/.test(value),
  );
  const allowedReasons = [
    "amount_difference",
    "usage_semantics_unverified",
    "pricing_rule_not_verified",
    "attempt_history_incomplete",
  ];
  const onlyAmountDifference =
    finding.reasons.includes("amount_difference") && finding.reasons.every((reason) => allowedReasons.includes(reason));
  return (
    finding.status === "difference" && amountsKnown && onlyAmountDifference && isTinyDifference(finding.difference)
  );
}

/** 为列表和侧栏生成统一展示状态；范围外优先，精度内金额尾差单独标识，其他后端状态原样保留。 */
export function findingDisplayStatus(finding: Finding): string {
  if (finding.reasons.includes("out_of_scope")) return "outside";
  return isWithinPrecision(finding) ? "within_precision" : finding.status;
}

/** 按展示结果分组；精度内尾差不再占待核查数，未知状态仍待核查；金额一致不代表计费规则已认证。 */
export function findingGroup(finding: Finding): "attention" | "equal" | "outside" {
  const status = findingDisplayStatus(finding);
  if (status === "outside") return "outside";
  return status === "amounts_equal" || status === "within_precision" ? "equal" : "attention";
}

/** 将带符号定点整数还原为十进制字符串；由精度内汇总调用，去除无意义尾零并避免负零，不做舍入。 */
function decimalText(value: bigint, scale: number): string {
  const negative = value < BigInt(0);
  const text = (negative ? -value : value).toString().padStart(scale + 1, "0");
  const decimal = scale ? `${text.slice(0, -scale)}.${text.slice(-scale)}`.replace(/\.?0+$/, "") : text;
  return (negative ? "-" : "") + decimal;
}

/** 汇总本批次精度内记录的条数、净差额及绝对差额；以相同十进制尺度精确相加，供统一提示使用。
 * 输入完整冻结明细而非当前筛选页；排除未知/冲突/范围外记录，空集合返回零，不写账单或导出内容。 */
export function precisionDifferenceSummary(findings: Finding[]): { count: number; net: string; absolute: string } {
  const values = findings.filter(isWithinPrecision).map((finding) => finding.difference!);
  const scale = values.reduce((max, value) => Math.max(max, value.split(".")[1]?.length ?? 0), 0);
  let net = BigInt(0);
  let absolute = BigInt(0);
  for (const value of values) {
    const [whole, fraction = ""] = value.split(".");
    const amount = BigInt(whole + fraction.padEnd(scale, "0"));
    net += amount;
    absolute += amount < BigInt(0) ? -amount : amount;
  }
  return { count: values.length, net: decimalText(net, scale), absolute: decimalText(absolute, scale) };
}
