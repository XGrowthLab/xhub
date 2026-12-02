import type { Finding } from "./types";

/** 将十进制金额按指定小数位四舍五入，仅供汇总(4位)和明细(6位)展示，不参与记账。
 * 参数为后端原始字符串；纯字符串/BigInt运算避免浮点尾差，非零小额显示界限而非零，异常输入原样保留。 */
export function previewAmount(value?: string, digits: 4 | 6 = 6): string {
  if (!value) return "";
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
  return `${approximate ? "≈ " : ""}${prefix}${rounded.slice(0, -digits)}.${rounded.slice(-digits)}`;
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

/** 按机器核对结果分组；范围外优先独立呈现，未知状态默认待核查，金额相同不代表规则已认证。 */
export function findingGroup(finding: Finding): "attention" | "equal" | "outside" {
  if (finding.reasons.includes("out_of_scope")) return "outside";
  return finding.status === "amounts_equal" ? "equal" : "attention";
}
