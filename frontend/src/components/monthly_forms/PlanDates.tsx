import { useEffect, useState } from "react";
import { Input } from "@/components/ui/input";
import { useStudioText } from "./studio";
import { wallISO } from "./zone";

export type PlanDates = { start: string; end: string };

/** 将方案内手填的北京起止时间转换为服务端区间。创建和改绑共用，空值、过期、倒序或超过旧版 62 天限制时返回空，不保存。 */
export function planWindow(dates: PlanDates, now: number) {
  const next = wallISO(dates.start, "Asia/Shanghai");
  const end = wallISO(dates.end, "Asia/Shanghai");
  if (!next || !end || Date.parse(next) <= now) return;
  const duration = Date.parse(end) - Date.parse(next);
  if (duration > 0 && duration <= 62 * 86400000) return { next, end };
}

/** 在创建和编辑方案时校验输入的起止时间，返回可提交的区间或空值。
 * 页面保持打开时也要在发放时刻令旧区间失效。超过浏览器单次计时上限时分段等待，改期或卸载即撤销。 */
export function usePlanWindow(dates: PlanDates) {
  const [now, tick] = useState(Date.now);
  const window = planWindow(dates, now);
  const start = window?.next;
  useEffect(() => {
    if (!start) return;
    const delay = Math.min(2147483647, Math.max(0, Date.parse(start) - Date.now()));
    const timer = setTimeout(() => tick(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [start, now]);
  return window;
}

/** 方案创建与已有草稿调整共用的日期输入，接收北京墙钟时间和更新回调，仅修改父级草稿；两个日期填齐后提示无效区间。 */
export function PlanDateFields({ dates, change }: { dates: PlanDates; change: (value: PlanDates) => void }) {
  const { s } = useStudioText();
  const valid = usePlanWindow(dates);
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {(["start", "end"] as const).map((k) => (
        <label key={k} className="grid min-w-0 gap-1.5 text-sm font-medium">
          {s(k === "start" ? "credits.dateIssue" : "credits.dateEnd")}
          <Input
            type="datetime-local"
            step={1}
            value={dates[k]}
            onChange={(e) => change({ ...dates, [k]: e.target.value })}
          />
        </label>
      ))}
      {dates.start && dates.end && !valid && (
        <p role="alert" className="text-sm text-destructive sm:col-span-2">
          {s("planDateError")}
        </p>
      )}
    </div>
  );
}
