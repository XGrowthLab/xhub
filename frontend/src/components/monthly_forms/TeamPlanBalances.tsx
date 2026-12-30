"use client";

import { useState } from "react";
import { CalendarClock, ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { type TeamPlan, nearestExpiry } from "./planScope";
import { useStudioText } from "./studio";

type Props = {
  plans: TeamPlan[];
  now: number;
  common: number;
  requests: string[];
  onRequest: (plan: Pick<TeamPlan, "team" | "form">) => void;
};

/** 按团队与发布编号显示当前余额，避免同名方案或同一方案不同团队混账。
 * 输入为仅含授权数据的实时工作区、可申请团队和打开申请回调。最早到期的多份方案合并提醒，
 * 各方案按总额、分配、可分配、消费列出，展开能核对到期回收和暂占。长清单分段加载，团队切换后由父级重置。 */
export function TeamPlanBalances({ plans, now, requests, common, onRequest }: Props) {
  const { s, money: format, date } = useStudioText();
  // 团队方案金额与总览采用相同的两位小数格式，不修改原始余额。
  const money = (value: number) => format(value, 2);
  const [limit, setLimit] = useState(6);
  const visible = plans.filter((p) => Date.parse(p.end) > now).sort((a, b) => Date.parse(a.end) - Date.parse(b.end));
  const nearest = nearestExpiry(visible, now);
  const multiple = new Set(plans.map((p) => p.team)).size > 1;
  if (!visible.length) return null;
  return (
    <section aria-label={s("credits.scopeBreakdown")} className="monthly-enter @container space-y-4">
      {nearest && (
        <details className="group/due rounded-xl border border-sky-500/20 bg-sky-500/[.045]">
          <summary className="flex list-none cursor-pointer flex-wrap items-center gap-x-4 gap-y-2 p-3 @lg:p-4">
            <div className="flex min-w-0 flex-[1_1_18rem] gap-3">
              <CalendarClock className="mt-0.5 size-5 shrink-0 text-primary" aria-hidden />
              <div className="min-w-0">
                <p className="flex flex-wrap items-baseline gap-x-2 text-sm text-muted-foreground">
                  <span className="font-semibold text-foreground">{s("credits.soonest")}</span>
                  <time dateTime={nearest.end} className="tabular-nums">
                    {date(nearest.end)}
                  </time>
                </p>
                <p className="mt-1 [overflow-wrap:anywhere] font-medium">
                  {nearest.rows
                    .slice(0, 2)
                    .map((p) => (multiple ? s("credits.teamAndPlan", { name: p.name, plan: p.title }) : p.title))
                    .join(s("credits.separator"))}
                  {nearest.rows.length > 2 && (
                    <span className="ml-1 text-sm text-muted-foreground">
                      {s("credits.morePlans", { count: nearest.rows.length })}
                    </span>
                  )}
                </p>
              </div>
            </div>
            <div className="flex flex-[1_0_auto] flex-wrap items-center justify-between gap-2 @lg:flex-initial @lg:gap-3">
              <span className="text-sm text-muted-foreground">{s("credits.returnAmount")}</span>
              <b className="ml-auto text-lg tabular-nums">{money(nearest.amount)}</b>
              <ChevronDown
                aria-hidden
                className="size-4 text-muted-foreground motion-safe:transition-transform group-open/due:rotate-180"
              />
            </div>
          </summary>
          <div className="monthly-enter mx-4 space-y-3 border-t border-sky-500/15 py-3">
            {nearest.rows.length > 2 && (
              <ul className="space-y-1 text-sm">
                {nearest.rows.map((p) => (
                  <li key={p.team + p.form} className="flex justify-between gap-2">
                    <span className="break-words">{s("credits.teamAndPlan", { name: p.name, plan: p.title })}</span>
                    <b className="tabular-nums">{money(p.unused + p.available + p.held)}</b>
                  </li>
                ))}
              </ul>
            )}
            <dl className="grid grid-cols-2 gap-3 @lg:grid-cols-3 text-sm">
              {(
                [
                  [s("credits.returnUnused"), nearest.unused],
                  [s("credits.available"), nearest.available],
                  [s("credits.onHold"), nearest.held],
                ] as const
              ).map(([label, n]) => (
                <div key={label}>
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd className="mt-1 break-words font-semibold tabular-nums">{money(n)}</dd>
                </div>
              ))}
            </dl>
          </div>
        </details>
      )}
      <div>
        <h3 className="mb-1.5 text-sm font-semibold">{s("credits.scopeBreakdown")}</h3>
        <ul className="divide-y">
          {visible.slice(0, limit).map((p) => (
            <li
              className="grid min-w-0 items-center gap-3 py-3 @3xl:grid-cols-[minmax(0,1fr)_minmax(19rem,1.5fr)_auto]"
              key={p.team + p.form}
            >
              <div className="min-w-0">
                {multiple && <p className="mb-1 text-xs text-muted-foreground">{p.name}</p>}
                <p className="[overflow-wrap:anywhere] font-semibold">{p.title}</p>
                <p className="mt-0.5 text-sm tabular-nums text-muted-foreground">
                  {s("credits.planEnds", { date: date(p.end) })}
                </p>
              </div>
              <dl className="grid grid-cols-2 @md:grid-cols-4 gap-2 text-sm">
                {(
                  [
                    [s("credits.planTotal"), p.incoming],
                    [s("credits.issued"), p.assigned],
                    [s("credits.available"), p.available],
                    [s("credits.spent"), p.used],
                  ] as const
                ).map(([label, n], index) => (
                  <div key={label} className="min-w-0">
                    <dt className="text-muted-foreground">{label}</dt>
                    <dd
                      className={
                        "mt-1 break-words text-base font-semibold tabular-nums " + (index === 0 ? "text-primary" : "")
                      }
                    >
                      {money(n)}
                    </dd>
                  </div>
                ))}
                {p.held > 0 && (
                  <div className="col-span-full flex gap-2 text-muted-foreground">
                    <dt>{s("credits.onHold")}</dt>
                    <dd className="font-medium tabular-nums">{money(p.held)}</dd>
                  </div>
                )}
              </dl>
              {requests.includes(p.team) && (
                <Button
                  size="sm"
                  variant="outline"
                  className="justify-self-start @3xl:justify-self-end"
                  type="button"
                  onClick={() => onRequest({ team: p.team, form: p.form })}
                  aria-label={s("credits.raiseFor", { team: p.name, plan: p.title })}
                >
                  {s("credits.raiseThisPlan")}
                </Button>
              )}
            </li>
          ))}
        </ul>
        {visible.length > limit && (
          <Button variant="ghost" size="sm" onClick={() => setLimit((n) => n + 12)}>
            {s("credits.more")}
          </Button>
        )}
        {common > 0 && (
          <p className="flex justify-between gap-3 border-t pt-3 text-sm">
            <span className="text-muted-foreground">{s("credits.commonFunds")}</span>
            <b className="tabular-nums">{money(common)}</b>
          </p>
        )}
      </div>
    </section>
  );
}
