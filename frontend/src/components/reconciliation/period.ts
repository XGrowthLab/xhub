import type { Run } from "./types";

/** 自然账期粒度；具体 UTC 边界由后台依数据源时区计算，前端只移动日历日期。 */
export type PeriodGranularity = "day" | "week" | "month";

/** 按当前来源范围读取的单份账期快照；没有完整采集时 run 为 null，不能补成零账单。 */
export interface PeriodSnapshot {
  source_id: string;
  scope_revision: string;
  period: {
    granularity: PeriodGranularity;
    date: string;
    timezone: string;
    from: string;
    to: string;
    state: "closed" | "open" | "future";
  };
  coverage: "complete" | "as_of" | "collection_required";
  collected_at: string | null;
  run: Run | null;
  collection_input: { from: string; to: string };
  can_collect: boolean;
  reasons: string[];
}

/** 校验日期输入为真实公历日期，供日期移动与请求门禁使用；空值/溢出日期返回 false。 */
export function validPeriodDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** 移动日历日期用于前后账期按钮；月按月首移动，避免 31 日跨月溢出。非法参数原样返回，不猜账期边界。 */
export function shiftPeriodDate(value: string, granularity: PeriodGranularity, direction: -1 | 1): string {
  if (!validPeriodDate(value)) return value;
  const date = new Date(value + "T00:00:00Z");
  if (granularity === "month") {
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + direction);
  } else date.setUTCDate(date.getUTCDate() + direction * (granularity === "week" ? 7 : 1));
  const result = date.toISOString().slice(0, 10);
  return validPeriodDate(result) ? result : value;
}

/** 返回数据源时区的上一日，作为已结束日账期的默认选择；无效时区仅回退 UTC 日期，服务端仍校验真实来源。 */
export function defaultPeriodDate(timezone: string, now = new Date()): string {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
  } catch {
    return shiftPeriodDate(now.toISOString().slice(0, 10), "day", -1);
  }
  const part = (type: string) => parts.find((item) => item.type === type)?.value;
  return shiftPeriodDate(`${part("year")}-${part("month")}-${part("day")}`, "day", -1);
}

/** 校验后台响应是否属于请求的来源/粒度/日期及同一窗口；防止迟到或错误响应展示到另一账期。
 * 不在浏览器重新计算时区边界或金额；不完整快照与缺 Run 的组合必须由后端明确声明。 */
export function isPeriodSnapshot(
  value: PeriodSnapshot,
  sourceId: string,
  granularity: PeriodGranularity,
  date: string,
): boolean {
  if (!value || value.source_id !== sourceId || value.period?.granularity !== granularity || value.period.date !== date)
    return false;
  if (!["complete", "as_of", "collection_required"].includes(value.coverage)) return false;
  if (!["closed", "open", "future"].includes(value.period.state) || !Array.isArray(value.reasons)) return false;
  const start = Date.parse(value.period.from),
    end = Date.parse(value.period.to);
  if (
    !value.period.timezone ||
    !value.scope_revision ||
    !Number.isFinite(start) ||
    !(end > start) ||
    value.collection_input?.from !== value.period.from ||
    value.collection_input.to !== value.period.to
  )
    return false;
  if (value.period.state === "future" && (value.run || value.can_collect)) return false;
  if (!value.run) return value.coverage === "collection_required";
  const compatibleCoverage =
    value.period.state === "closed" ? value.coverage === "complete" : value.coverage === "as_of";
  if (!compatibleCoverage || !value.collected_at || !Number.isFinite(Date.parse(value.collected_at))) return false;
  return (
    value.run.source_id === sourceId &&
    value.run.from === value.period.from &&
    value.run.to === value.period.to &&
    value.run.collection_complete === true
  );
}
