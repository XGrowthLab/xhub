"use client";
import { useState } from "react";
import { CalendarClock, Undo2, Ban, Users } from "lucide-react";
import { useI18n } from "@/i18n";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogTitle,
  DialogHeader,
  DialogDescription,
} from "@/components/ui/dialog";
import { formatMonthlyDate, monthlyFormState } from "./formState";
import type { MonthlyForm, MonthlyOrganization } from "./types";
import { MonthlyErrorNotice } from "./MonthlyControls";

/** 核对发布前可见名单、自动发放时间、未填默认项和员工选项。仅从当前组织后台已授权的成员中交叉筛选，非管理员不会取得全量名单。 */
export function AudiencePreview({ form, organization }: { form: MonthlyForm; organization: MonthlyOrganization }) {
  const { t, locale } = useI18n();
  const money = new Intl.NumberFormat(locale, { style: "currency", currency: "USD" });
  const teams = new Set(form.team_ids),
    ids = new Set(form.user_ids);
  const members =
    form.preview ??
    organization.members?.filter((m) => (!teams.size || teams.has(m.team_id ?? "")) && (!ids.size || ids.has(m.id)));
  return (
    <div className="space-y-3 text-sm">
      <div className="overflow-hidden rounded-xl border">
        <div className="bg-muted/40 px-4 py-3">
          <div className="mb-1 text-xs font-medium text-muted-foreground">
            {t("monthlyForms.previewChoice")} · {!form.linked && t("monthlyForms.collectOnly")}
            {form.linked && t(form.studio ? "monthlyForms.studio.autoBound" : "monthlyForms.linked")}
          </div>
          <h3 className="break-words font-medium">{form.title}</h3>
          {form.description && <p className="mt-1 break-words text-xs text-muted-foreground">{form.description}</p>}
        </div>
        {form.options.map((o) => (
          <div key={o.id} className="flex flex-wrap items-center gap-2 border-t px-4 py-2.5">
            <span className="min-w-0 flex-1 break-words">
              {o.label}
              {o.note && <span className="block text-xs text-muted-foreground">{o.note}</span>}
              {o.reimbursement_text && (
                <span className="block text-xs text-muted-foreground">{o.reimbursement_text}</span>
              )}
            </span>
            {o.id === form.default_option_id && (
              <span className="rounded bg-primary/10 px-1.5 py-0.5 text-xs text-primary">
                {t("monthlyForms.defaultBadge")}
              </span>
            )}
            <div className="text-right tabular-nums">
              {o.amount_usd != null && money.format(o.amount_usd)}
              {o.reimbursement_usd != null && (
                <p className="text-xs text-muted-foreground">
                  {t("monthlyForms.reimburseDisplay", { amount: money.format(o.reimbursement_usd) })}
                </p>
              )}
            </div>
          </div>
        ))}
      </div>
      {form.studio && form.linked && (
        <div className="rounded-lg bg-muted/50 p-3">
          <b>{t("monthlyForms.studio.timeline")}</b>
          <div>
            {[form.period_start, form.period_end]
              .map((v) =>
                new Intl.DateTimeFormat(locale, {
                  timeZone: "Asia/Shanghai",
                  year: "numeric",
                  month: "2-digit",
                  day: "2-digit",
                  hour: "2-digit",
                  minute: "2-digit",
                  second: new Date(v).getUTCSeconds() ? "2-digit" : undefined,
                  hourCycle: "h23",
                }).format(new Date(v)),
              )
              .join(" — ")}
          </div>
          <p
            role={form.default_option_id ? "note" : "alert"}
            className={form.default_option_id ? "mt-2 font-medium text-primary" : "mt-2 font-medium text-destructive"}
          >
            {form.default_option_id
              ? t("monthlyForms.studio.publishAuto", {
                  date: formatMonthlyDate(
                    form.period_start,
                    locale,
                    "Asia/Shanghai",
                    !!new Date(form.period_start).getUTCSeconds(),
                  ),
                  plan: form.options.find((o) => o.id === form.default_option_id)?.label ?? "",
                })
              : t("monthlyForms.studio.defaultRequired")}
          </p>
        </div>
      )}
      {!!form.clashes?.length && (
        <div role="alert" className="space-y-1 rounded-lg bg-destructive/5 p-3 text-destructive">
          <b>{t("monthlyForms.studio.conflictPeople")}</b>
          {form.clashes.map((r, i) => (
            <p key={i}>
              {r.member} {r.form}
            </p>
          ))}
        </div>
      )}
      {members?.length === 0 && (
        <p role="alert" className="text-destructive">
          {t("monthlyForms.studio.noRecipients")}
        </p>
      )}
      {members ? (
        <details className="rounded-lg border">
          <summary className="cursor-pointer px-3 py-2 font-medium">
            <Users aria-hidden className="mx-1 inline size-4" />
            {t("monthlyForms.planScope", { count: members.length })}
          </summary>
          <ul className="max-h-36 divide-y overflow-auto border-t">
            {members.map((m) => (
              <li key={m.id} className="flex flex-wrap justify-between gap-1 px-4 py-2">
                {m.name} · {organization.teams?.find((t) => t.id === m.team_id)?.name}
                <span className="break-all text-xs text-muted-foreground">{m.email}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : (
        <p>{t("monthlyForms.scopePending")}</p>
      )}
    </div>
  );
}

const options = [
  { id: "withdraw", label: "withdraw", icon: Undo2 },
  { id: "close", label: "closeEarly", icon: CalendarClock },
  { id: "void", label: "voidForm", icon: Ban },
] as const;

/** 发布后的变更入口；参数为已授权表单、会话、当前时刻和刷新回调。必须二次确认并记录原因，旧版或跨界失败时保留用户说明。 */
export function LifecycleActions({
  form,
  accessToken,
  now,
  refresh,
}: {
  form: MonthlyForm;
  accessToken: string;
  now: number;
  refresh: () => void;
}) {
  const { t } = useI18n();
  const [action, setAction] = useState<(typeof options)[number]>();
  const [reason, setReason] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const state = monthlyFormState(form, now);
  const allowed = options.filter((o) => {
    if (o.id === "withdraw") return state === "scheduled";
    if (o.id === "close") return state === "open";
    return !form.linked || now < Date.parse(form.period_start);
  });
  /** 打开当前表单的状态确认框，清除上一次关闭时残存的原因和错误。 */
  const prepare = (o: (typeof options)[number]) => {
    setAction(o);
    setError(null);
    setReason("");
  };
  /** 只提交当前行的操作和版本；服务端重新核对是否开放及是否有答卷。 */
  const run = async () => {
    if (!action || !reason.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await monthlyAPI.lifecycle(accessToken, form.id, { action: action.id, revision: form.revision, reason });
      setAction(undefined);
      refresh();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  if (!allowed.length || form.voided) return null;
  return (
    <div className="flex flex-wrap items-center justify-end gap-1 border-t pt-3">
      {allowed.map((o) => (
        <Button
          key={o.id}
          variant="ghost"
          size="sm"
          className={o.id === "void" ? "text-destructive" : ""}
          onClick={() => prepare(o)}
        >
          <o.icon aria-hidden />
          {t(`monthlyForms.${o.label}`)}
        </Button>
      ))}
      {action && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setAction(undefined);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                {t(`monthlyForms.${action.label}`)} · {form.month}
              </DialogTitle>
              <DialogDescription>{t(`monthlyForms.${action.label}Help`)}</DialogDescription>
            </DialogHeader>
            <strong className="break-words text-sm">{form.title}</strong>
            <label className="grid gap-2 text-sm">
              {t("monthlyForms.opReason")}
              <Textarea value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} />
            </label>
            <MonthlyErrorNotice error={error} />
            <DialogFooter>
              <Button disabled={busy} variant="outline" onClick={() => setAction(undefined)}>
                {t("monthlyForms.cancel")}
              </Button>
              <Button
                variant={action.id === "void" ? "destructive" : "default"}
                disabled={busy || !reason.trim()}
                onClick={run}
              >
                {t(`monthlyForms.${action.label}`)}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
