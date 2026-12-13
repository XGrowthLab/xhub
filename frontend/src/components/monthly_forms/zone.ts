/** 将绝对时间按草稿指定时区显示为本地输入，编辑回填及周期复用共用。非法时区/日期返回空，避免回退主机时间。 */
export function wallInput(value: string, timezone: string): string {
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(new Date(value));
    const d = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
    return `${d.year}-${d.month}-${d.day}T${d.hour}:${d.minute}:${d.second}`;
  } catch {
    return "";
  }
}

/** 将用户键入的当地日期转换为唯一 UTC 时刻供接口发送。用前后两日的偏移量回验，夏令时跳过或重复的时刻一律拒绝。 */
export function wallISO(value: string, timezone: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) return null;
  const target = value.length === 16 ? value + ":00" : value;
  const epoch = Date.parse(target + "Z");
  if (!Number.isFinite(epoch)) return null;
  const matches = new Set<string>();
  for (const probe of [epoch - 86400000, epoch, epoch + 86400000]) {
    const local = wallInput(new Date(probe).toISOString(), timezone);
    if (!local) return null;
    const instant = new Date(epoch - (Date.parse(local + "Z") - probe)).toISOString();
    if (wallInput(instant, timezone) === target) matches.add(instant);
  }
  return matches.size === 1 ? [...matches][0] : null;
}
