"use client";

import { CheckCircle2, ClipboardList, Wallet } from "lucide-react";
import { useT } from "@/i18n";
import { cn } from "@/lib/cva.config";
import { MonthlySelect } from "./MonthlyControls";
import { planTitleText } from "./PlanPresentation";
import { monthlyFormState } from "./formState";
import { submissionStatusKey } from "./usePlanTime";
import type { CreditLine } from "./credit";
import { wallInput } from "./zone";
import type { MonthlyEntry, MonthlyForm } from "./types";

/** 传入当前账号有权访问的任务与定位结果。父组件管理路由和答卷保存，选择回调仅接收任务编号。 */
interface SubmissionTasksProps {
  forms: MonthlyForm[];
  selected?: MonthlyForm;
  pending?: MonthlyForm;
  period?: MonthlyForm;
  entry?: MonthlyEntry | null;
  issued?: CreditLine[];
  now: number;
  choose: (id: string) => void;
}

/** 为「我的填报」选出直接可点的任务。参数为本人列表及当前、最近待填、已生效方案。
 * 按列表顺序返回最多三项，不改原数组。优先保证上述入口可见，其余位置先给待填任务。
 * 只保留列表中的记录，失效的书签和已撤权的任务不能被插入。 */
export function visibleTasks({
  forms,
  selected,
  pending,
  period,
  now,
}: Pick<SubmissionTasksProps, "forms" | "selected" | "pending" | "period" | "now">) {
  if (forms.length <= 3) return forms;
  const ids = new Set(forms.map((item) => item.id));
  const shown = new Set<string>();
  for (const task of [selected, pending, period]) {
    if (task && ids.has(task.id)) shown.add(task.id);
  }
  for (const item of forms) {
    if (shown.size === 3) break;
    if (monthlyFormState(item, now) === "open" && item.my_entry?.source === "unfilled") shown.add(item.id);
  }
  for (const item of forms) {
    if (shown.size === 3) break;
    shown.add(item.id);
  }
  return forms.filter((item) => shown.has(item.id));
}

/** 个人页的任务切换区。接收有权查阅的表单、当前详情答卷、时间和定位回调。
 * 标题与进度分开展示；切换只通知父组件定位，不写入答卷。单份有效任务由父组件直接展示。
 * 超过三份时提供完整的原生列表，保留键盘检索、历史记录与月份。 */
export function SubmissionTasks(props: SubmissionTasksProps) {
  const { forms, selected, period, entry, now, choose } = props;
  const t = useT();
  const visible = visibleTasks(props);
  const overflow = forms.length > visible.length;
  const active = new Set(
    props.issued
      ?.filter((line) => line.form && line.kind === "plan" && line.state === "applied" && Date.parse(line.ends) > now)
      .map((line) => line.form),
  );

  /** 按本人真实答卷生成标题、状态和可访问名称。刷新详情早于列表时优先采用同一表单的详情；
   * 尚未保存的默认项不计作已填写，已截止状态也不能说明额度已到账。 */
  function describe(item: MonthlyForm) {
    const current = item.id === selected?.id;
    const state = monthlyFormState(item, now);
    const source = current && entry?.form_id === item.id ? entry.source : item.my_entry?.source;
    const purpose = t(item.linked ? "monthlyForms.studio.creditPlan" : "monthlyForms.studio.surveyOnly");
    const title = item.studio ? planTitleText(item.title, purpose) : item.title;
    let status = t(submissionStatusKey(state, source));
    if (item.plan_scoped && !item.voided) {
      if (Date.parse(item.period_end) <= now) status = t("monthlyForms.studio.credits.expired");
      else if (active.has(item.id)) status = t("monthlyForms.studio.credits.taskLive");
      else if (state === "closed" && item.automatic && Date.parse(item.period_start) > now)
        status = t("monthlyForms.studio.credits.taskWaiting");
    } else if (!item.plan_scoped && item.id === period?.id && !current) {
      status = t("monthlyForms.studio.currentAction");
    }
    const month = item.custom_window
      ? wallInput(item.period_start, "Asia/Shanghai").slice(0, 10)
      : item.quota_month || item.month;
    const label = t("monthlyForms.studio.taskOption", { title, month, status });
    return {
      current,
      title,
      label,
      month,
      status,
      todo: state === "open" && source === "unfilled",
      done: (state === "open" && source === "self") || !!(item.plan_scoped && active.has(item.id)),
    };
  }

  return (
    <nav aria-label={t("monthlyForms.studio.selectForm")} className="@container min-w-0 flex-1">
      <div
        className={cn(
          "grid min-w-0 grid-cols-1 gap-1 rounded-2xl border bg-card p-1.5 shadow-sm",
          visible.length === 2 ? "@lg:flex" : "@3xl:flex",
        )}
      >
        {visible.map((item) => {
          const { current, title, label, month, status, todo, done } = describe(item);
          const Icon = item.linked ? Wallet : ClipboardList;
          return (
            <button
              type="button"
              key={item.id}
              value={item.id}
              aria-label={label}
              aria-current={current ? "page" : undefined}
              title={label}
              onClick={() => choose(item.id)}
              className={cn(
                "@container/task flex min-h-12 min-w-0 flex-1 items-center gap-2.5 rounded-xl border px-3 py-2 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                current
                  ? "border-primary/25 bg-primary/[0.07] text-foreground"
                  : "border-transparent text-foreground hover:bg-muted/70",
              )}
            >
              <Icon
                aria-hidden
                className={cn("size-[18px] shrink-0", current ? "text-primary" : "text-muted-foreground")}
              />
              <span className="flex min-w-0 flex-1 flex-col items-start gap-0.5 @[17.5rem]/task:flex-row @[17.5rem]/task:items-center @[17.5rem]/task:gap-2">
                <span
                  className={cn(
                    "line-clamp-2 min-w-0 [overflow-wrap:anywhere]",
                    current ? "font-semibold" : "font-medium",
                  )}
                >
                  {title}
                </span>
                {item.linked && (
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground @[17.5rem]/task:ml-auto">
                    {month}
                  </span>
                )}
              </span>
              <span
                className={cn(
                  "inline-flex max-w-[45%] shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-medium [overflow-wrap:anywhere]",
                  todo && "bg-amber-500/10 text-amber-800 dark:text-amber-300",
                  done && "bg-emerald-500/10 text-emerald-800 dark:text-emerald-300",
                  !todo && !done && "bg-muted text-muted-foreground",
                )}
              >
                {done && <CheckCircle2 aria-hidden className="size-3.5 shrink-0" />}
                {status}
              </span>
            </button>
          );
        })}
        {overflow && (
          <div className="min-w-0 self-center @3xl:px-1">
            <MonthlySelect
              aria-label={t("monthlyForms.studio.selectForm")}
              className="h-10 rounded-lg border-transparent bg-transparent shadow-none hover:bg-muted @3xl:w-36"
              value=""
              onChange={(event) => choose(event.target.value)}
            >
              <option disabled value="">
                {t("monthlyForms.studio.allTasks", { n: forms.length })}
              </option>
              {forms.map((item) => (
                <option key={item.id} value={item.id}>
                  {describe(item).label}
                </option>
              ))}
            </MonthlySelect>
          </div>
        )}
      </div>
    </nav>
  );
}
