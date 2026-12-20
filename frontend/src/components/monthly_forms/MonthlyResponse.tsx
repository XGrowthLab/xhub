"use client";

import { ChoiceName, displayChoices, PlanHeading } from "./PlanPresentation";
import { useEffect, useState } from "react";
import { CalendarDays, Clock3, CheckCircle2 } from "lucide-react";
import { useI18n } from "@/i18n";
import { planDelivery, submissionStatusKey } from "./usePlanTime";
import { box, useStudioText } from "./studio";
import { MonthDates } from "./CreditMonth";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { Button } from "@/components/ui/button";
import { MonthlyErrorNotice } from "./MonthlyControls";
import { formatMonthlyDate, monthlyFormState } from "./formState";
import type { MonthlyEntry, MonthlyForm } from "./types";

/** 美元金额按界面语言显示，保留用户输入。员工的单期填报卡片；接收服务端表单与个人快照，保存时携带修订号，后台冲突保留用户选择。
 * 到开窗/截止时更新可见状态并重新读取权限，卸载清理定时器；保存不会修改基础预算或用户内容。 */
export default function MonthlyResponse({
  form,
  entry,
  accessToken,
  onRefresh,
}: {
  form: MonthlyForm;
  entry: MonthlyEntry | null;
  accessToken: string;
  onRefresh: () => void;
}) {
  const { t, locale } = useI18n();
  const { s, date, money } = useStudioText();
  const delivery = planDelivery(form);
  const labels = displayChoices(form.options);
  const [choice, setChoice] = useState(
    entry?.option_id || (form.studio ? "" : entry?.effective_option_id || form.default_option_id),
  );
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const state = monthlyFormState(form, now);
  const canSubmit = Boolean(entry?.can_submit) && state === "open";
  // 只显示已保存答卷。点选中的草稿、截止时的默认项都不能充当本人已答或已生效额度。
  const recorded = entry?.source !== "unfilled" && form.options.find((o) => o.id === entry?.option_id);
  const fallback = form.options.find((o) => o.id === form.default_option_id);
  const blankHint = fallback
    ? t("monthlyForms.studio.awaitingDefault", { plan: fallback.label })
    : t("monthlyForms.studio.noDefaultYet");
  const stored = t(form.linked ? "monthlyForms.studio.recordedOnly" : "monthlyForms.studio.surveySaved");
  const deliveryHint =
    delivery === "autoMode" ? t("monthlyForms.studio.autoSaved", { date: date(form.period_start) }) : stored;
  const savedHint = form.quota_month ? s("credits.monthSaved") : deliveryHint;
  const changed = !!choice && choice !== entry?.option_id;

  useEffect(() => {
    const boundary = [Date.parse(form.opens_at), Date.parse(form.closes_at)]
      .filter((value) => value > Date.now())
      .sort((a, b) => a - b)[0];
    if (!boundary) return;
    const timer = setTimeout(
      () => {
        setNow(Date.now());
        onRefresh();
      },
      Math.min(boundary - Date.now() + 5, 2147483647),
    );
    return () => clearTimeout(timer);
  }, [form.opens_at, form.closes_at, now, onRefresh]);

  /** 保存当前选项；无参数，成功刷新个人快照，失败显示具体错误且不丢失选择，不清空历史消费。 */
  const save = async () => {
    if (!entry || !canSubmit || !choice) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      await monthlyAPI.respond(accessToken, form.id, choice, entry.revision);
      setSaved(true);
      onRefresh();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  // 截止后的主要内容由唯一的生效摘要承载。保留历史答卷，避免两套单选项同时描述当前方案。
  if (form.studio && state === "closed")
    return (
      <details className={box}>
        <summary className="cursor-pointer font-medium">
          <span className="mr-3">{t("monthlyForms.studio.closedResponse")}</span>
          {!form.quota_month && <span className="text-muted-foreground">{form.title}</span>}
        </summary>
        <p className="mt-2">
          {entry?.source === "unfilled"
            ? t("monthlyForms.studio.noResponse")
            : form.options.find((o) => o.id === entry?.option_id)?.label}
        </p>
        {entry?.updated_at && (
          <p className="text-muted-foreground">{formatMonthlyDate(entry.updated_at, locale, "Asia/Shanghai")}</p>
        )}
      </details>
    );
  return (
    <section className={box} aria-label={form.title}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg min-w-0" aria-label={form.title}>
          {form.studio ? <PlanHeading title={form.title} linked={!!form.linked} /> : form.title}
        </h2>
        <span
          className={
            state === "open"
              ? "text-sm font-medium text-emerald-700 dark:text-emerald-400"
              : "text-sm text-muted-foreground"
          }
        >
          {t(submissionStatusKey(state, entry?.source))}
        </span>
      </div>
      {form.description && (
        <p className="whitespace-pre-wrap text-sm leading-6 text-muted-foreground [overflow-wrap:anywhere]">
          {form.description}
        </p>
      )}
      {form.quota_month ? (
        <MonthDates form={form} />
      ) : (
        <>
          <dl className="grid gap-4 rounded-xl bg-muted/40 p-4 text-sm sm:grid-cols-2">
            <div>
              <dt className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
                <CalendarDays className="size-4" aria-hidden />
                {t(form.studio && !form.linked ? "monthlyForms.opensAt" : "monthlyForms.period")}
                {delivery && (
                  <span className="rounded-md bg-background px-2 py-0.5 text-xs font-semibold text-foreground">
                    {s(delivery)}
                  </span>
                )}
              </dt>
              <dd className="mt-1 font-semibold tabular-nums">
                {form.studio && !form.linked ? (
                  date(form.opens_at)
                ) : (
                  <>
                    {date(form.period_start)} — {date(form.period_end)}
                  </>
                )}
              </dd>
            </div>
            <div>
              <dt className="flex items-center gap-1.5 text-muted-foreground">
                <Clock3 className="size-4" aria-hidden />
                {t("monthlyForms.deadline")}
              </dt>
              <dd className="mt-1 font-semibold tabular-nums">{date(form.closes_at)}</dd>
            </div>
          </dl>
          <p className="text-xs text-muted-foreground">{t("monthlyForms.studio.zone")}</p>
        </>
      )}
      <MonthlyErrorNotice error={error} />
      {form.studio && entry && (
        <div
          role="status"
          className={`flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border px-4 py-3 text-sm ${recorded ? "border-emerald-500/20 bg-emerald-500/5" : "border-amber-500/25 bg-amber-500/5"}`}
        >
          <strong
            className={recorded ? "text-emerald-700 dark:text-emerald-300" : "text-amber-800 dark:text-amber-300"}
          >
            {saved && <CheckCircle2 className="mr-1 inline size-4" aria-hidden />}
            {recorded ? s(entry.source === "supplement" ? "credits.adjusted" : "credits.selected") : s("noReply")}
          </strong>
          {recorded && <ChoiceName choice={labels[form.options.indexOf(recorded)]} />}
          <span>{recorded ? savedHint : blankHint}</span>
        </div>
      )}
      {saved && !form.studio && (
        <p role="status" className="flex items-center gap-2 text-sm text-emerald-700 dark:text-emerald-400">
          <CheckCircle2 className="size-4" aria-hidden />
          {t("monthlyForms.savedChoice")}
        </p>
      )}
      {!entry ? (
        <p className="text-sm text-muted-foreground">{t("monthlyForms.noEntry")}</p>
      ) : (
        <>
          <fieldset disabled={!canSubmit || busy} className="min-w-0">
            <legend className="mb-3 text-sm font-semibold">{t("monthlyForms.chooseOption")}</legend>
            <div className="flex flex-wrap gap-3">
              {form.options.map((option, index) => (
                <label
                  key={option.id}
                  className={`grid min-w-0 w-full sm:w-[min(100%,20rem)] cursor-pointer grid-cols-[1rem_minmax(0,1fr)] content-start items-start gap-x-3 gap-y-1.5 rounded-xl border p-3 transition-colors has-disabled:cursor-default has-focus-visible:ring-2 has-focus-visible:ring-ring ${choice === option.id ? "border-primary bg-primary/5" : "hover:bg-muted/30"}`}
                >
                  <input
                    type="radio"
                    name={`response-${form.id}`}
                    aria-label={option.label}
                    value={option.id}
                    checked={choice === option.id}
                    onChange={() => {
                      setChoice(option.id);
                      setSaved(false);
                    }}
                    className="mt-1 size-4 accent-primary"
                  />
                  <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
                    <span className="inline-flex flex-wrap items-center gap-2">
                      <ChoiceName choice={labels[index]} />
                      {option.id === form.default_option_id && (
                        <span className="inline-block rounded-md bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-800 dark:text-emerald-300">
                          {t("monthlyForms.defaultBadge")}
                        </span>
                      )}
                    </span>
                    {option.note && (
                      <span className="mt-1 block text-xs font-normal text-muted-foreground">{option.note}</span>
                    )}
                    {option.reimbursement_text && (
                      <span className="mt-1 block text-xs font-normal text-muted-foreground">
                        <span className="mr-2 font-medium">{t("monthlyForms.studio.reimbursement_text")}</span>
                        {option.reimbursement_text}
                      </span>
                    )}
                  </span>
                  {option.reimbursement_usd != null && (
                    <span className="col-start-2 text-xs text-muted-foreground">
                      {t("monthlyForms.reimburseDisplay", { amount: money(option.reimbursement_usd) })}
                    </span>
                  )}
                  {option.amount_usd !== null && (
                    <span className="col-start-2 text-sm font-semibold tabular-nums text-primary">
                      {t("monthlyForms.studio.gateway")} <span>{money(option.amount_usd)}</span>
                    </span>
                  )}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="space-y-2 text-sm text-muted-foreground">
            {!form.studio && <p>{t(`monthlyForms.source.${entry.source}`)}</p>}
            {entry.updated_at && (
              <p>
                {t("monthlyForms.lastUpdated")}: {formatMonthlyDate(entry.updated_at, locale, "Asia/Shanghai")}
              </p>
            )}
            {state === "closed" && (
              <p>{t(form.studio && form.linked ? "monthlyForms.studio.actual" : "monthlyForms.lockedHint")}</p>
            )}
            {state === "scheduled" && <p>{t("monthlyForms.notOpenHint")}</p>}
            {!form.studio && state === "open" && entry.source === "unfilled" && (
              <p>
                {t(
                  form.studio && !form.default_option_id
                    ? "monthlyForms.studio.noDefaultYet"
                    : "monthlyForms.unfilledHint",
                )}
              </p>
            )}
          </div>
          {canSubmit && (
            <div className="flex flex-wrap items-center gap-3">
              <Button disabled={busy || !choice || (form.studio && !changed)} onClick={save}>
                {t(busy ? "monthlyForms.pending" : "monthlyForms.saveChoice")}
              </Button>
              {form.studio && changed && (
                <span className="text-sm font-medium text-amber-800 dark:text-amber-300">
                  {t("monthlyForms.studio.pendingChoice")}
                </span>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
