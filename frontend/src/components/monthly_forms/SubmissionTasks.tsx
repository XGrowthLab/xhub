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
  applied?: string[];
  entry?: MonthlyEntry | null;
  issued?: CreditLine[];
  now: number;
  choose: (id: string) => void;
}

/** 为唯一的任务列表分组。有效期内的额度始终留在当前任务，已结束问卷和已过期额度归入历史。
 * 根据表单状态和当前时间判断，不使用填报截止时间推断发放是否到期，不修改原列表。 */
export function isPastTask(item: MonthlyForm, now: number) {
  return !!item.voided || (item.linked ? Date.parse(item.period_end) <= now : monthlyFormState(item, now) === "closed");
}

/** 个人页的任务切换区。接收有权查阅的表单、当前详情答卷、时间和定位回调。
 * 标题与进度分开展示；切换只通知父组件定位，不写入答卷。单份有效任务由父组件直接展示。
 * 超过三份时用单一分组列表替代并列按钮，保留键盘检索、当前选项与月份。 */
export function SubmissionTasks(props: SubmissionTasksProps) {
  const { forms, selected, entry, now, choose } = props;
  const t = useT();

  const active = new Set(
    props.issued
      ?.filter((line) => line.form && line.kind === "plan" && line.state === "applied" && Date.parse(line.ends) > now)
      .map((line) => line.form),
  );

  for (const id of props.applied ?? []) active.add(id);

  /** 按本人真实答卷生成标题、状态和可访问名称。刷新详情早于列表时优先采用同一表单的详情；
   * 尚未保存的默认项不计作已填写，已截止状态也不能说明额度已到账。 */
  function describe(item: MonthlyForm) {
    const current = item.id === selected?.id;
    const state = monthlyFormState(item, now);
    const source = current && entry?.form_id === item.id ? entry.source : item.my_entry?.source;
    const purpose = t(item.linked ? "monthlyForms.studio.creditPlan" : "monthlyForms.studio.surveyOnly");
    const title = item.studio ? planTitleText(item.title, purpose) : item.title;
    const live = item.linked && !item.voided && active.has(item.id) && Date.parse(item.period_end) > now;
    const waiting =
      item.linked &&
      !item.voided &&
      !live &&
      state === "closed" &&
      item.automatic &&
      Date.parse(item.period_start) > now;
    let status = t(submissionStatusKey(state, source));
    if (item.linked && !item.voided) {
      if (Date.parse(item.period_end) <= now) status = t("monthlyForms.studio.credits.expired");
      else if (live) status = t("monthlyForms.studio.credits.taskLive");
      else if (waiting) status = t("monthlyForms.studio.credits.taskWaiting");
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
      waiting,
      todo: state === "open" && source === "unfilled",
      done: (state === "open" && source === "self") || live,
    };
  }

  if (forms.length > 3) {
    return (
      <nav aria-label={t("monthlyForms.studio.selectForm")} className="monthly-task-menu relative min-w-0 flex-1">
        <span
          className="pointer-events-none absolute inset-y-0 left-3 z-raised flex items-center gap-2 text-sm font-medium text-foreground"
          aria-hidden
        >
          <ClipboardList className="size-4 text-primary" />
          {t("monthlyForms.studio.chooseTask", { n: forms.length })}
        </span>
        <MonthlySelect
          aria-label={t("monthlyForms.studio.selectForm")}
          className="h-10 rounded-lg border-input bg-card text-transparent shadow-xs"
          value={selected?.id ?? ""}
          onChange={(event) => choose(event.target.value)}
        >
          {!selected && (
            <option value="" disabled>
              {t("monthlyForms.studio.selectForm")}
            </option>
          )}
          {[false, true].map((past) => {
            const tasks = forms.filter((item) => isPastTask(item, now) === past);
            return tasks.length ? (
              <optgroup
                className={past ? "task-history" : "task-current"}
                key={String(past)}
                label={t(past ? "monthlyForms.studio.historyTasks" : "monthlyForms.studio.currentTasks", {
                  n: tasks.length,
                })}
              >
                {tasks.map((item) => {
                  const { todo, waiting, done, label } = describe(item);
                  return (
                    <option
                      key={item.id}
                      value={item.id}
                      className={cn(todo && "task-todo", waiting && "task-waiting", done && "task-done")}
                    >
                      {label}
                    </option>
                  );
                })}
              </optgroup>
            ) : null;
          })}
        </MonthlySelect>
      </nav>
    );
  }

  return (
    <nav aria-label={t("monthlyForms.studio.selectForm")} className="@container min-w-0 flex-1">
      <div
        className={cn(
          "grid min-w-0 grid-cols-1 gap-1 rounded-2xl border bg-card p-1.5 shadow-sm",
          forms.length === 2 ? "@lg:flex" : "@3xl:flex",
        )}
      >
        {forms.map((item) => {
          const { current, title, label, month, status, todo, waiting, done } = describe(item);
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
                  waiting && "bg-primary/10 text-primary",
                  !todo && !done && !waiting && "bg-muted text-muted-foreground",
                )}
              >
                {done && <CheckCircle2 aria-hidden className="size-3.5 shrink-0" />}
                {status}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
