"use client";

import { useEffect, useState } from "react";
import { CalendarDays, Clock3, CheckCircle2 } from "lucide-react";
import { useI18n } from "@/i18n";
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
  const money = new Intl.NumberFormat(locale, { style: "currency", currency: "USD" });
  const [choice, setChoice] = useState(
    entry?.option_id || (form.studio ? "" : entry?.effective_option_id || form.default_option_id),
  );
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const state = monthlyFormState(form, now);
  const canSubmit = Boolean(entry?.can_submit) && state === "open";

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
      <details className="rounded-xl border bg-card p-4 text-sm">
        <summary className="cursor-pointer font-medium">
          {t("monthlyForms.studio.closedResponse")} · {form.title}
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
    <section className="w-full space-y-5 rounded-2xl border bg-card p-4 sm:p-6" aria-label={form.title}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="inline-flex items-center gap-2 rounded-full bg-primary/10 px-3 py-1 text-xs font-semibold text-primary">
          <CalendarDays className="size-3.5" aria-hidden />
          {form.month}
        </span>
        <span
          className={
            state === "open"
              ? "text-sm font-medium text-emerald-700 dark:text-emerald-400"
              : "text-sm text-muted-foreground"
          }
        >
          {t(`monthlyForms.status.${state}`)}
        </span>
      </div>
      <div>
        <h2 className="text-xl font-semibold tracking-tight">{form.title}</h2>
        {form.studio && !form.linked && (
          <p className="text-sm text-muted-foreground">{t("monthlyForms.studio.noGrant")}</p>
        )}
        {form.description && (
          <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-muted-foreground">{form.description}</p>
        )}
      </div>
      <dl className="grid gap-4 rounded-xl bg-muted/40 p-4 text-sm sm:grid-cols-2">
        <div>
          <dt className="flex items-center gap-1.5 text-muted-foreground">
            <CalendarDays className="size-4" aria-hidden />
            {t(form.studio && !form.linked ? "monthlyForms.opensAt" : "monthlyForms.period")}
          </dt>
          <dd className="mt-1 font-medium">
            {form.studio && !form.linked ? (
              formatMonthlyDate(form.opens_at, locale, "Asia/Shanghai")
            ) : (
              <>
                {formatMonthlyDate(form.period_start, locale, "Asia/Shanghai")} —{" "}
                {formatMonthlyDate(form.period_end, locale, "Asia/Shanghai")}
              </>
            )}
          </dd>
        </div>
        <div>
          <dt className="flex items-center gap-1.5 text-muted-foreground">
            <Clock3 className="size-4" aria-hidden />
            {t("monthlyForms.deadline")}
          </dt>
          <dd className="mt-1 font-medium">{formatMonthlyDate(form.closes_at, locale, "Asia/Shanghai")}</dd>
        </div>
      </dl>
      <p className="text-xs text-muted-foreground">{t("monthlyForms.studio.zone")}</p>
      <MonthlyErrorNotice error={error} />
      {saved && (
        <p role="status" className="flex items-center gap-2 text-sm text-emerald-700 dark:text-emerald-400">
          <CheckCircle2 className="size-4" aria-hidden />
          {t("monthlyForms.savedChoice")}
        </p>
      )}
      {!entry ? (
        <p className="text-sm text-muted-foreground">{t("monthlyForms.noEntry")}</p>
      ) : (
        <>
          <fieldset disabled={!canSubmit || busy} className="space-y-3">
            <legend className="mb-3 text-sm font-semibold">{t("monthlyForms.chooseOption")}</legend>
            {form.options.map((option) => (
              <label
                key={option.id}
                className={`grid cursor-pointer grid-cols-[1rem_minmax(0,1fr)] items-center gap-x-3 gap-y-2 rounded-xl border p-3 sm:flex sm:p-4 transition-colors has-disabled:cursor-default ${choice === option.id ? "border-primary bg-primary/5" : "hover:bg-muted/30"}`}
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
                  className="size-4 accent-primary"
                />
                <span className="min-w-0 flex-1 font-medium">
                  {option.label}
                  {option.note && (
                    <span className="mt-1 block text-xs font-normal text-muted-foreground">{option.note}</span>
                  )}
                  {option.reimbursement_text && (
                    <span className="mt-1 block text-xs font-normal text-muted-foreground">
                      {t("monthlyForms.studio.reimbursement_text")} · {option.reimbursement_text}
                    </span>
                  )}
                  {option.id === form.default_option_id && (
                    <span className="mt-1 inline-block rounded-full bg-muted px-2 py-0.5 text-xs font-normal text-muted-foreground">
                      {t("monthlyForms.defaultBadge")}
                    </span>
                  )}
                </span>
                {option.reimbursement_usd != null && (
                  <span className="text-xs text-muted-foreground">
                    {t("monthlyForms.reimburseDisplay", { amount: money.format(option.reimbursement_usd) })}
                  </span>
                )}
                {option.amount_usd !== null && (
                  <span className="col-start-2 text-sm font-semibold tabular-nums text-primary">
                    {t("monthlyForms.studio.gateway")} <span>{money.format(option.amount_usd)}</span>
                  </span>
                )}
              </label>
            ))}
          </fieldset>
          <div className="space-y-2 text-sm text-muted-foreground">
            <p>
              {t(
                form.studio && entry.source === "unfilled"
                  ? "monthlyForms.studio.noReply"
                  : `monthlyForms.source.${entry.source}`,
              )}
            </p>
            {entry.updated_at && (
              <p>
                {t("monthlyForms.lastUpdated")}: {formatMonthlyDate(entry.updated_at, locale, "Asia/Shanghai")}
              </p>
            )}
            {state === "closed" && (
              <p>{t(form.studio && form.linked ? "monthlyForms.studio.actual" : "monthlyForms.lockedHint")}</p>
            )}
            {state === "scheduled" && <p>{t("monthlyForms.notOpenHint")}</p>}
            {state === "open" && entry.source === "unfilled" && (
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
            <Button disabled={busy || !choice} onClick={save}>
              {t(busy ? "monthlyForms.pending" : "monthlyForms.saveChoice")}
            </Button>
          )}
        </>
      )}
    </section>
  );
}
