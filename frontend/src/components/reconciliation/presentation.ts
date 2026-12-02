import type { Finding } from "./types";

/** 将服务端十进制金额压缩为六位小数预览；参数可能为空，返回预览或空字符串。
 * 仅供展示，不做金额计算；非零尾数标记约值，小于最小显示单位的数不冒充零，异常格式原样保留。 */
export function previewAmount(value?: string): string {
  if (!value) return "";
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (!match) return value;
  const [, sign, whole, fraction = ""] = match;
  const head = fraction.slice(0, 6).replace(/0+$/, "");
  const truncated = /[1-9]/.test(fraction.slice(6));
  if (truncated && !/[1-9]/.test(whole + head)) {
    const offset = fraction.search(/[1-9]/);
    const digits = fraction.slice(offset, offset + 6).replace(/0+$/, "");
    const approximate = /[1-9]/.test(fraction.slice(offset + 6));
    return `${approximate ? "≈ " : ""}${sign}${digits[0]}${digits.length > 1 ? "." + digits.slice(1) : ""}e-${offset + 1}`;
  }
  return `${truncated ? "≈ " : ""}${sign}${whole}${head ? "." + head : ""}`;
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
