"use client";
import { ChoiceName, displayChoices } from "./PlanPresentation";
import { useState } from "react";
import { CalendarClock, Undo2, Ban, Users, ListChecks } from "lucide-react";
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
import { useStudioText } from "./studio";
import { MonthDates } from "./CreditMonth";
import { teamColumn } from "./teamExtra";
import { monthlyFormState } from "./formState";
import type { MonthlyForm, MonthlyOrganization } from "./types";
import { MonthlyErrorNotice } from "./MonthlyControls";

/** 预览时按方案快照查找默认选项。返回自动发放的生效时间或问卷默认规则；选项已丢失时保留显眼错误，禁止将空值显示为有效。 */
function PublishDefault({ form }: { form: MonthlyForm }) {
  const { t } = useI18n();
  const { date } = useStudioText();
  const fallback = form.options.find((o) => o.id === form.default_option_id);
  return (
    <p
      role={fallback ? "note" : "alert"}
      className={fallback ? "mt-2 font-medium text-primary" : "mt-2 font-medium text-destructive"}
    >
      {fallback
        ? t(form.linked ? "monthlyForms.studio.publishAuto" : "monthlyForms.studio.publishSurvey", {
            date: date(form.period_start),
            plan: fallback.label,
          })
        : t("monthlyForms.studio.defaultRequired")}
    </p>
  );
}

/** 发布前按方案快照 form 展示个人和团队额外额度、填报窗口和默认项，纯收集不增加金额栏。
 * 名单仅取 organization 中已授权成员的交集。组件只读，不改动选项或执行发放。 */
export function AudiencePreview({ form, organization }: { form: MonthlyForm; organization: MonthlyOrganization }) {
  const { t } = useI18n();
  const { date, money, s } = useStudioText();
  const labels = displayChoices(form.options);
  const team = teamColumn(form.options);
  const teams = new Set(form.team_ids),
    ids = new Set(form.user_ids);
  const showFullTeam = !ids.size && !form.audience_limited;
  const linkedType = form.studio ? "monthlyForms.studio.autoBound" : "monthlyForms.linked";
  const members =
    form.preview ??
    organization.members?.filter((m) => (!teams.size || teams.has(m.team_id ?? "")) && (!ids.size || ids.has(m.id)));
  return (
    <div className="space-y-3 text-sm">
      <div className="overflow-hidden rounded-xl border">
        <div className="bg-muted/40 px-4 py-3">
          <p className="mb-1 text-sm text-muted-foreground">{t("monthlyForms.previewChoice")}</p>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="break-words font-semibold text-base">{form.title}</h3>
            <span className="rounded-md px-2 py-1 text-xs font-medium bg-primary/10 text-primary">
              {form.quota_month
                ? s(form.custom_window ? "credits.autoGrant" : "credits.monthGrant")
                : t(form.linked ? linkedType : "monthlyForms.collectOnly")}
            </span>
          </div>
          {form.description && <p className="mt-2 break-words text-sm text-muted-foreground">{form.description}</p>}
        </div>
        {form.options.map((o, index) => (
          <div key={o.id} className="flex flex-wrap items-center gap-2 border-t px-4 py-2.5">
            <span className="min-w-0 flex-1 break-words">
              <ChoiceName choice={labels[index]} />
              {o.note && <span className="block text-xs text-muted-foreground">{o.note}</span>}
              {o.reimbursement_text && (
                <span className="block text-xs text-muted-foreground">{o.reimbursement_text}</span>
              )}
            </span>
            {o.id === form.default_option_id && (
              <span className="rounded-md bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-800 dark:text-emerald-300">
                {t("monthlyForms.defaultBadge")}
              </span>
            )}
            <div className="text-right tabular-nums">
              {o.amount_usd != null && (
                <div className="flex justify-end gap-2">
                  {team.values[index] != null && <span className="text-muted-foreground">{s("optionPersonal")}</span>}
                  <span>{money(o.amount_usd)}</span>
                </div>
              )}
              {team.values[index] != null && (
                <div className="flex justify-end gap-2">
                  <span className="text-muted-foreground">{s(team.label)}</span>
                  <span>{money(team.values[index])}</span>
                </div>
              )}
              {o.reimbursement_usd != null && (
                <p className="text-xs text-muted-foreground">
                  {t("monthlyForms.reimburseDisplay", { amount: money(o.reimbursement_usd) })}
                </p>
              )}
            </div>
          </div>
        ))}
      </div>
      {form.quota_month ? (
        <MonthDates form={form} showRules />
      ) : (
        <dl className="grid gap-3 rounded-lg bg-muted/50 p-3 tabular-nums">
          <div>
            <dt className="font-medium">{t("monthlyForms.studio.collectTime")}</dt>
            <dd className="mt-0.5 font-semibold">
              {date(form.opens_at)} — {date(form.closes_at)}
            </dd>
          </div>
          {form.linked && (
            <div>
              <dt className="font-medium">{t("monthlyForms.studio.planTime")}</dt>
              <dd className="mt-0.5 font-semibold">
                {date(form.period_start)} — {date(form.period_end)}
              </dd>
            </div>
          )}
        </dl>
      )}
      {form.quota_month && form.default_option_id ? (
        <p className="text-sm text-muted-foreground">
          {s(showFullTeam ? "credits.appliesToNew" : "credits.autoDefault")}
        </p>
      ) : (
        form.studio && <PublishDefault form={form} />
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
      {form.studio && !form.quota_month && showFullTeam && (
        <p className="text-sm leading-6">
          {t(form.linked ? "monthlyForms.studio.fullTeamGrant" : "monthlyForms.studio.fullTeamSurvey")}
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
                <span className="flex flex-wrap items-center gap-2 break-words font-medium">
                  {m.name}
                  {m.team_id && (
                    <span className="rounded-md bg-muted px-2 py-1 text-xs font-medium">
                      {organization.teams?.find((t) => t.id === m.team_id)?.name}
                    </span>
                  )}
                </span>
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
  { id: "set_default", labelKey: "setDefaultOnce", icon: ListChecks },
  { id: "withdraw", labelKey: "withdraw", icon: Undo2 },
  { id: "close", labelKey: "closeEarly", icon: CalendarClock },
  { id: "void", labelKey: "voidForm", icon: Ban },
] as const;

/** 发布后的变更入口。参数为已授权表单、会话、时间、编辑授权和刷新回调，状态操作须确认并留原因。
 * 仅对早期未设默认项的未截止问卷提供一次性补设，不推断员工答案；并发冲突时保留说明。 */
export function LifecycleActions({
  form,
  accessToken,
  now,
  refresh,
  canEdit = false,
}: {
  canEdit?: boolean;
  form: MonthlyForm;
  accessToken: string;
  now: number;
  refresh: () => void;
}) {
  const { t } = useI18n();
  const [action, setAction] = useState<(typeof options)[number]>();
  const [reason, setReason] = useState("");
  const [defaultID, choose] = useState("");
  const repair = action?.id === "set_default";
  const labels = displayChoices(form.options);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const state = monthlyFormState(form, now);
  const ongoing = state === "open" || state === "scheduled";
  const oldSurvey = form.studio && !form.linked && !form.default_option_id;
  const missingDefault = repair && !defaultID;
  const disabled = busy || !reason.trim() || missingDefault;
  const allowed = options.filter((o) => {
    if (o.id === "set_default") return canEdit && oldSurvey && ongoing;
    if (o.id === "withdraw") return state === "scheduled";
    if (o.id === "close") return state === "open";
    return !form.linked || now < Date.parse(form.period_start);
  });
  /** 打开当前表单的状态确认框，清除上一次关闭时残存的原因和错误。 */
  const prepare = (o: (typeof options)[number]) => {
    setAction(o);
    choose("");
    setError(null);
    setReason("");
  };
  /** 只提交当前行的操作和版本；服务端重新核对是否开放及是否有答卷。 */
  const run = async () => {
    if (!action || disabled) return;
    setBusy(true);
    setError(null);
    try {
      const change = {
        action: action.id,
        revision: form.revision,
        reason,
        ...(repair ? { default_option_id: defaultID } : {}),
      };
      await monthlyAPI.lifecycle(accessToken, form.id, change);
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
          variant={o.id === "set_default" ? "outline" : "ghost"}
          size="sm"
          className={o.id === "void" ? "text-destructive" : ""}
          onClick={() => prepare(o)}
        >
          <o.icon aria-hidden />
          {t(`monthlyForms.${o.labelKey}`)}
        </Button>
      ))}
      {action && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setAction(undefined);
          }}
        >
          <DialogContent className="monthly-surface max-h-[88dvh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>
                {t(`monthlyForms.${action.labelKey}`)} · {form.month}
              </DialogTitle>
              <DialogDescription>{t(`monthlyForms.${action.labelKey}Help`)}</DialogDescription>
            </DialogHeader>
            <strong className="break-words text-sm">{form.title}</strong>
            {repair && (
              <fieldset className="grid gap-2" disabled={busy}>
                <legend className="sr-only">{t("monthlyForms.setDefaultOnce")}</legend>
                {form.options.map((item, i) => (
                  <label
                    className="flex cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 has-checked:border-primary has-checked:bg-primary/5"
                    key={item.id}
                  >
                    <input
                      className="accent-primary"
                      type="radio"
                      name="missing-default"
                      checked={defaultID === item.id}
                      aria-label={item.label}
                      onChange={() => choose(item.id)}
                    />
                    <ChoiceName choice={labels[i]} />
                  </label>
                ))}
              </fieldset>
            )}
            <label className="grid gap-2 text-sm">
              {t("monthlyForms.opReason")}
              <Textarea value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} />
            </label>
            <MonthlyErrorNotice error={error} />
            <DialogFooter>
              <Button disabled={busy} variant="outline" onClick={() => setAction(undefined)}>
                {t("monthlyForms.cancel")}
              </Button>
              <Button variant={action.id === "void" ? "destructive" : "default"} disabled={disabled} onClick={run}>
                {t(`monthlyForms.${action.labelKey}`)}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
