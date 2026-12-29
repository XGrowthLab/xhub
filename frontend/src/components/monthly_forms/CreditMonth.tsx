import { CalendarDays } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { followingMonth } from "./credit";
import { useStudioText } from "./studio";

/** 供直发和发放方案共用的月份选择器。current 是组织时钟的北京年月，value 由调用者管理；只有选择操作才改变月份。 */
export function CreditMonth({
  current,
  value,
  change,
}: {
  current: string;
  value: string;
  change: (month: string) => void;
}) {
  const { s } = useStudioText();
  const following = followingMonth(current);
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        <label className="grid gap-2 text-sm font-medium">
          <span className="flex items-center gap-2">
            <CalendarDays aria-hidden className="size-4 text-primary" />
            {s("credits.month")}
          </span>
          <Input
            type="month"
            className="h-10 min-w-40 bg-background"
            min={current}
            max="9999-11"
            value={value}
            onChange={(e) => change(e.target.value)}
          />
        </label>
        <div className="flex items-center gap-2 self-end">
          {[current, following].map((month, i) => (
            <Button
              key={month}
              type="button"
              variant="outline"
              className="h-10 aria-pressed:border-primary/40 aria-pressed:bg-primary/5 aria-pressed:text-primary"
              aria-pressed={value === month}
              onClick={() => change(month)}
            >
              {s(i ? "credits.nextMonth" : "credits.thisMonth")}
            </Button>
          ))}
        </div>
      </div>
      {!!value && (value < current || !followingMonth(value)) && (
        <p role="alert" className="text-sm text-destructive">
          {s("credits.pastMonth")}
        </p>
      )}
    </div>
  );
}

/** 根据已核验的发放与到期时刻返回分列日期；只格式化传入的 UTC 时刻，不把下月零点误写为本月最后一秒。 */
export function IssueDates({ start, end }: { start: string; end: string }) {
  const { s, date } = useStudioText();
  return (
    <dl className="grid gap-3 rounded-xl bg-muted/40 p-3 text-sm sm:grid-cols-2">
      {(
        [
          ["credits.dateIssue", start],
          ["credits.dateEnd", end],
        ] as const
      ).map(([label, time]) => (
        <div key={label}>
          <dt className="text-muted-foreground">{s(label)}</dt>
          <dd className="mt-1 font-semibold tabular-nums">{date(time)}</dd>
        </div>
      ))}
    </dl>
  );
}

/** 在发布预览、方案详情与员工填写页统一展示月度时间线。form 是服务器确认的有效期快照。
 * 截止即发放时合并同一时刻。只展示一次时区，年月来自方案快照。showRules 供发布和管理员复核开关，旧表单不推断规则。 */
export function MonthDates({
  form,
  showRules = false,
}: {
  showRules?: boolean;
  form: Pick<
    import("./types").MonthlyForm,
    | "allow_zero_increase"
    | "allow_change"
    | "change_until"
    | "plan_scoped"
    | "custom_window"
    | "quota_month"
    | "opens_at"
    | "closes_at"
    | "period_start"
    | "period_end"
  >;
}) {
  const { s, date } = useStudioText();
  const together = Date.parse(form.closes_at) === Date.parse(form.period_start);
  const items = [
    ["opensAt", form.opens_at],
    [together ? "closesAndIssues" : "closesAt", form.closes_at],
  ];
  if (!together) items.push(["dateIssue", form.period_start]);
  items.push(["dateEnd", form.period_end]);
  return (
    <section className="space-y-2.5 rounded-xl bg-muted/40 px-4 py-3 text-sm">
      <h4 className="font-medium">
        {form.custom_window ? s("credits.validity") : s("credits.monthDates", { month: form.quota_month ?? "" })}
      </h4>
      <dl className="grid gap-x-4 gap-y-2.5 [grid-template-columns:repeat(auto-fit,minmax(min(100%,12.25rem),1fr))]">
        {items.map(([key, stamp]) => (
          <div key={key}>
            <dt className="text-muted-foreground">{s("credits." + key)}</dt>
            <dd className="mt-1 font-semibold tabular-nums">{date(stamp)}</dd>
          </div>
        ))}
      </dl>
      {showRules && form.plan_scoped && (
        <dl
          aria-label={s("credits.rules")}
          className="grid gap-x-4 gap-y-2 border-t pt-2.5 [grid-template-columns:repeat(auto-fit,minmax(min(100%,12.25rem),1fr))]"
        >
          {(
            [
              ["changeRule", form.allow_change],
              ["zeroRule", form.allow_zero_increase],
            ] as const
          ).map(([key, on]) => (
            <div key={key} className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <dt className="text-muted-foreground">{s("credits." + key)}</dt>
              <dd className={on ? "font-semibold text-primary" : "font-medium"}>
                {on && key === "changeRule" && form.change_until
                  ? s("credits.changeLimit", { time: date(form.change_until) })
                  : s(on ? "credits.enabledRule" : "credits.disabledRule")}
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
}
