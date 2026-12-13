"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ClipboardCheck, RefreshCw, Search } from "lucide-react";
import { useI18n } from "@/i18n";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import Capacity from "../budget_cycles/Capacity";
import { MonthlyErrorNotice, MonthlySelect } from "./MonthlyControls";
import { formatMonthlyDate } from "./formState";
import type { MonthlyForm, BenefitRow } from "./types";

type Command = { action: "confirm" | "reject" | "request"; rows: BenefitRow[] };

/** 筛选待处理变动。空搜索显示全部，保留明确的零额度和仅报销变化，不将非本期记录误当作待发。 */
export function matchingBenefits(rows: BenefitRow[], search: string, changed: boolean) {
  const q = search.trim().toLowerCase();
  return rows.filter(
    (r) =>
      (r.name + " " + r.team).toLowerCase().includes(q) &&
      (!changed ||
        r.request ||
        r.state === "exception" ||
        r.state === "blocked" ||
        (r.state === "review" && (r.effective !== undefined || r.base + r.extra !== r.total || r.override))),
  );
}

/** 员工和管理员共用方案核对视图；按会话、表单查询，员工只显示本人。所有确认均携带打开对话框时的版本，
 * 刷新名单后自动忽略过时勾选。服务端决定是否允许操作及最终金额，未确认前不写预算。 */
export default function BenefitPanel({
  form,
  accessToken,
  mine = false,
  currentUserID,
}: {
  form: MonthlyForm;
  accessToken: string;
  mine?: boolean;
  currentUserID?: string;
}) {
  const { t, locale } = useI18n();
  const cache = useQueryClient();
  const query = useQuery({
    queryKey: ["benefits", accessToken, form.id],
    queryFn: () => monthlyAPI.benefits(accessToken, form.id),
    retry: false,
  });
  const [selected, setSelected] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  const [changes, setChanges] = useState(false);
  const [limit, setLimit] = useState(25);
  const [cmd, setCmd] = useState<Command>();
  const [option, setOption] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  const prefix = "monthlyForms.benefits.";
  const stateColors: Partial<Record<BenefitRow["state"], string>> = {
    exception: "bg-destructive/10 text-destructive",
    blocked: "bg-destructive/10 text-destructive",
    applied: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  };
  const money = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits: 4,
  });
  const choices = new Map(form.options.map((o) => [o.id, o]));
  const data = query.data;
  if (query.error) return <MonthlyErrorNotice error={query.error} />;
  if (!data) return <p role="status">{t("monthlyForms.loading")}</p>;
  const admin = data.admin && !mine;
  const rows = admin
    ? matchingBenefits(data.rows, filter, changes)
    : data.rows.filter((r) => r.user_id === currentUserID);
  const eligible = rows.filter((r) => r.state === "review" && r.can_decide);
  const picked = new Set(selected);
  const ready = eligible.filter((r) => picked.has(r.version));
  const all = ready.length > 0 && ready.length === eligible.length;
  /** 初始化指定操作的静态快照，清理上次的意见，保证确认的是所见版本。 */
  const prepare = (action: Command["action"], items: BenefitRow[]) => {
    setReason("");
    setOption("");
    setError(null);
    setSaved(false);
    setCmd({ action, rows: items });
  };
  /** 保存审批或员工本人申请。任何失败保留说明与原始版本以供核对，成功刷新所有相关的额度和答卷缓存。 */
  const submit = async () => {
    if (busy || !cmd || !reason.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await monthlyAPI.changeBenefits(accessToken, form.id, {
        action: cmd.action,
        option: option || undefined,
        reason: reason.trim(),
        versions: Object.fromEntries(cmd.rows.map((r) => [r.user_id, r.version])),
      });
      setSaved(true);
      setSelected([]);
      setCmd(undefined);
      await Promise.all(
        ["benefits", "monthly-detail", "monthly-entries", "budget-cycles", "quota-context"].map((key) =>
          cache.invalidateQueries({ queryKey: [key, accessToken] }),
        ),
      );
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  /** 按当前语言展示独立报销金额，未设置与零分开展示。 */
  const refund = (id?: string) => {
    const value = choices.get(id ?? "")?.reimbursement_usd;
    return value == null ? t(prefix + "notSet") : money.format(value);
  };
  return (
    <section className="min-w-0 space-y-4 rounded-xl border bg-card p-4 sm:p-5">
      <header className="flex flex-wrap items-center gap-2">
        <ClipboardCheck className="size-5 text-primary" aria-hidden />
        <h3 className="font-semibold">{t(prefix + (admin ? "title" : "mine"))}</h3>
        {admin && (
          <span className="rounded-full bg-muted px-2 py-1 text-xs text-muted-foreground">
            {t(prefix + "count", { count: data.rows.length })}
          </span>
        )}
        <Button
          className="ml-auto"
          variant="ghost"
          size="sm"
          onClick={() => query.refetch()}
          disabled={query.isFetching}
        >
          <RefreshCw aria-hidden className={query.isFetching ? "animate-spin" : ""} />
          {t(prefix + "refresh")}
        </Button>
      </header>
      <p className="text-sm leading-6 text-muted-foreground">{t(prefix + (admin ? "hint" : "requestHint"))}</p>
      {admin && (
        <>
          <Capacity rows={data.capacity} />
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <div className="relative min-w-0 flex-1 basis-52">
              <Search aria-hidden className="absolute left-3 top-3 size-4 text-muted-foreground" />
              <Input
                className="pl-9"
                aria-label={t(prefix + "search")}
                placeholder={t(prefix + "search")}
                value={filter}
                onChange={(e) => {
                  setFilter(e.target.value);
                  setSelected([]);
                }}
              />
            </div>
            <label className="flex items-center gap-2">
              <input
                className="accent-primary"
                type="checkbox"
                checked={changes}
                onChange={(e) => {
                  setChanges(e.target.checked);
                  setSelected([]);
                }}
              />
              {t(prefix + "changed")}
            </label>
          </div>
          {!!eligible.length && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted/40 p-3">
              <label className="flex items-center gap-2 text-sm">
                <input
                  className="size-4 accent-primary"
                  type="checkbox"
                  checked={all}
                  onChange={() => setSelected(all ? [] : eligible.map((r) => r.version))}
                />
                {t(prefix + "pickAll")}
              </label>
              <Button disabled={!ready.length} onClick={() => prepare("confirm", ready)}>
                {t(prefix + "confirm")} · {ready.length}
              </Button>
            </div>
          )}
        </>
      )}
      {saved && (
        <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">
          {t(prefix + "done")}
        </p>
      )}
      {!rows.length && <p className="py-5 text-center text-sm text-muted-foreground">{t(prefix + "noRows")}</p>}
      <div className="divide-y">
        {rows.slice(0, limit).map((r) => {
          const target = r.request || r.choice;
          const o = choices.get(target);
          return (
            <article key={r.user_id} className="space-y-3 py-4 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-center gap-2 text-sm">
                {admin && r.state === "review" && r.can_decide && (
                  <input
                    type="checkbox"
                    className="size-4 accent-primary"
                    aria-label={t(prefix + "pick", { name: r.name })}
                    checked={picked.has(r.version)}
                    onChange={(e) =>
                      setSelected(e.target.checked ? [...selected, r.version] : selected.filter((v) => v !== r.version))
                    }
                  />
                )}
                {admin && (
                  <>
                    <strong className="break-all">{r.name}</strong>
                    <span className="min-w-0 text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {r.team} · {t(`monthlyForms.source.${r.source}`)}
                    </span>
                  </>
                )}
                {r.override && <span className="rounded border px-1 text-xs">{t(prefix + "override")}</span>}
                <span
                  className={`ml-auto rounded-md px-2 py-1 text-xs font-medium ${stateColors[r.state] ?? "bg-primary/10 text-primary"}`}
                >
                  {t(prefix + r.state)}
                </span>
              </div>
              <p className="break-words text-sm">
                {r.effective && (
                  <span className="mr-2 text-muted-foreground">
                    {t(prefix + "effective", {
                      label: choices.get(r.effective)?.label ?? "",
                      date: formatMonthlyDate(r.applied_at ?? null, locale, form.timezone),
                    })}
                  </span>
                )}
                {r.effective !== target && (
                  <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
                    {t(prefix + (r.state === "scheduled" ? "confirmedChoice" : "adjust"))} · {o?.label}
                  </span>
                )}
              </p>
              <dl className="grid grid-cols-2 gap-3 rounded-lg bg-muted/35 p-3 text-xs tabular-nums sm:grid-cols-3 xl:grid-cols-6">
                {[
                  [r.effective ? "previous" : "planned", money.format(r.base)],
                  ["temporary", money.format(r.extra)],
                  ["usage", money.format(r.spend) + " / " + money.format(r.held)],
                  [
                    "refund",
                    r.effective && r.effective !== target
                      ? refund(r.effective) + " → " + refund(target)
                      : refund(target),
                  ],
                  ["total", money.format(r.total)],
                  ["remain", money.format(r.balance)],
                ].map(([key, value]) => (
                  <div key={key}>
                    <dt className="text-muted-foreground">{t(prefix + key)}</dt>
                    <dd className="mt-1 text-sm font-medium [overflow-wrap:anywhere]">{value}</dd>
                  </div>
                ))}
              </dl>
              {r.reason && <p className="break-words text-sm">{r.reason}</p>}
              {r.decision === "rejected" && (
                <p className="break-words text-sm text-muted-foreground">
                  {t(prefix + "declined", { reason: r.note ?? "" })}
                </p>
              )}
              {r.state === "exception" && (
                <p className="text-sm text-destructive">
                  {t(prefix + "over", { value: money.format(Math.abs(r.balance)) })}
                </p>
              )}
              {r.state === "blocked" && <p className="text-sm text-muted-foreground">{t(prefix + "blockedHint")}</p>}
              {admin && r.request && r.can_decide && r.state !== "ended" && (
                <div className="flex justify-end gap-2">
                  <Button variant="outline" size="sm" onClick={() => prepare("reject", [r])}>
                    {t(prefix + "reject")}
                  </Button>
                  <Button size="sm" disabled={r.state !== "requested"} onClick={() => prepare("confirm", [r])}>
                    {t(prefix + "approve")}
                  </Button>
                </div>
              )}
              {mine && !r.request && !["collecting", "ended"].includes(r.state) && (
                <Button variant="outline" size="sm" onClick={() => prepare("request", [r])}>
                  {t(prefix + "request")}
                </Button>
              )}
            </article>
          );
        })}
      </div>
      {rows.length > limit && (
        <Button variant="outline" onClick={() => setLimit(limit + 25)}>
          {t(prefix + "more")}
        </Button>
      )}
      {cmd && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setCmd(undefined);
          }}
        >
          <DialogContent className="max-h-[90vh] overflow-y-auto">
            <DialogHeader>
              <DialogTitle>{t(prefix + cmd.action)}</DialogTitle>
              <DialogDescription>
                {t(prefix + (cmd.action === "request" ? "requestHint" : "changedHint"))}
              </DialogDescription>
            </DialogHeader>
            {cmd.action === "request" ? (
              <label className="grid gap-2 text-sm">
                {t(prefix + "choose")}
                <MonthlySelect value={option} onChange={(e) => setOption(e.target.value)}>
                  <option value="">{t(prefix + "choose")}</option>
                  {form.options
                    .filter((o) => o.id !== cmd.rows[0].choice)
                    .map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.label} · {money.format(o.amount_usd ?? 0)} · {t(prefix + "refund")} {refund(o.id)}
                      </option>
                    ))}
                </MonthlySelect>
              </label>
            ) : (
              <>
                <p className="text-sm font-medium">
                  {t(prefix + "audit", {
                    count: cmd.rows.length,
                    value: money.format(cmd.rows.reduce((sum, r) => sum + r.total, 0)),
                  })}
                </p>
                <ul className="max-h-48 divide-y overflow-auto rounded-lg border">
                  {cmd.rows.map((r) => (
                    <li className="flex flex-wrap justify-between gap-2 px-3 py-2 text-sm" key={r.user_id}>
                      <span>
                        {r.name} · {choices.get(r.request || r.choice)?.label}
                      </span>
                      <span className="tabular-nums">
                        {money.format(r.base + r.extra)} → {money.format(r.total)}
                      </span>
                    </li>
                  ))}
                </ul>
              </>
            )}
            <label className="grid gap-2 text-sm">
              {t(prefix + "reason")}
              <Textarea value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} />
            </label>
            <MonthlyErrorNotice error={error} />
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setCmd(undefined)}>
                {t("monthlyForms.cancel")}
              </Button>
              <Button disabled={busy || !reason.trim() || (cmd.action === "request" && !option)} onClick={submit}>
                {t(prefix + cmd.action)}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
