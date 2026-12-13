"use client";

import { useState } from "react";
import { CalendarPlus, ChevronDown, Users } from "lucide-react";
import { useI18n } from "@/i18n";
import { budgetCycleAPI } from "@/lib/http/budgetCycles";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { MonthlyErrorNotice, MonthlySelect } from "../monthly_forms/MonthlyControls";
import { formatBudgetCycleDate } from "./state";
import Capacity from "./Capacity";
import type { BridgeView, BudgetCycleView, TeamLimit } from "./types";

type Props = {
  view: BudgetCycleView;
  accessToken: string;
  organizationID: string;
  refresh: () => void;
  currentUserID?: string | null;
};
const prefix = "budgetCycles.launch.";

/** 仅在已保存政策下对选中的首期成员提供提前启用。修改名单清空确认令牌，任何异常保留原有规则。 */
export function BridgePanel({ view, accessToken, organizationID, refresh }: Props) {
  const { t, locale } = useI18n();
  const [ids, setIds] = useState<string[]>([]);
  const [preview, setPreview] = useState<BridgeView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [reason, setReason] = useState("");
  const [done, setDone] = useState(false);
  const money = new Intl.NumberFormat(locale, { style: "currency", currency: "USD" });
  const enrolled = new Set(view.policy?.user_ids);
  const existing = new Set(view.periods.map((p) => p.user_id));
  const candidates = view.members.filter((m) => enrolled.has(m.id) && !existing.has(m.id));
  if (!view.can_manage || !view.policy?.enabled || (!candidates.length && !done)) return null;
  const policy = view.policy;
  /** 变更勾选时丢弃旧的确认快照，禁止跨名单复用。 */
  const choose = (id: string, checked: boolean) => {
    setIds(checked ? [...ids, id] : ids.filter((item) => item !== id));
    setPreview(undefined);
    setDone(false);
  };
  /** 预览和确认共享已保存版本。确认失败后令牌失效，重新预览可取新快照。 */
  const run = async (confirm: boolean) => {
    if (!ids.length || busy || (confirm && (!preview || !reason.trim()))) return;
    setBusy(true);
    setError(null);
    setDone(false);
    try {
      const result = await budgetCycleAPI.bridge(accessToken, {
        organization_id: organizationID,
        user_ids: ids,
        revision: policy.revision,
        ...(confirm ? { reason, token: preview?.token } : {}),
      });
      if (result.applied) {
        setDone(true);
        setPreview(undefined);
        setIds([]);
        setReason("");
        refresh();
      } else setPreview(result);
    } catch (e) {
      setPreview(undefined);
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <details className="group mb-4 rounded-xl border bg-card">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-sm font-medium">
        <CalendarPlus aria-hidden className="size-4 text-primary" />
        {t(prefix + "startEarly")}
        <ChevronDown className="ml-auto size-4 transition-transform group-open:rotate-180" aria-hidden />
      </summary>
      <fieldset disabled={busy} className="space-y-4 border-t p-4 text-sm">
        <p className="leading-6 text-muted-foreground">{t(prefix + "earlyHint")}</p>
        {done && (
          <p role="status" className="text-emerald-700 dark:text-emerald-400">
            {t(prefix + "earlyDone")}
          </p>
        )}
        <div className="grid max-h-52 gap-2 overflow-auto md:grid-cols-2">
          {candidates.map((m) => (
            <label
              className="flex min-w-0 items-center gap-3 rounded-lg border p-3 has-[:checked]:border-primary/50 has-[:checked]:bg-primary/5"
              key={m.id}
            >
              <input
                type="checkbox"
                className="size-4 accent-primary"
                checked={ids.includes(m.id)}
                onChange={(e) => choose(m.id, e.target.checked)}
              />
              <div className="break-all">
                {m.name}
                <p className="text-xs text-muted-foreground">{m.email}</p>
              </div>
            </label>
          ))}
        </div>
        <MonthlyErrorNotice error={error} />
        {!!candidates.length && (
          <Button variant="outline" disabled={!ids.length || busy} onClick={() => run(false)}>
            {t(prefix + "previewEarly")}
          </Button>
        )}
        {preview && (
          <>
            <Capacity rows={preview.capacity} />
            <ul className="max-h-64 divide-y overflow-auto rounded-lg border">
              {preview.periods.map((p) => (
                <li key={p.user_id} className="space-y-1 p-3">
                  <div className="flex flex-wrap justify-between gap-2 font-medium">
                    {p.name || p.email}
                    <span className="tabular-nums">{money.format(p.base_budget)}</span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t(prefix + "start", {
                      start: formatBudgetCycleDate(p.start_at, locale, p.timezone),
                      end: formatBudgetCycleDate(p.end_at, locale, p.timezone),
                    })}{" "}
                    · {p.timezone}
                  </p>
                  <p className="text-xs tabular-nums">
                    {t(prefix + "initial", {
                      amount: money.format(p.spend),
                      left: money.format(p.base_budget - p.spend),
                    })}
                  </p>
                </li>
              ))}
            </ul>
            <label className="grid gap-1.5">
              {t(prefix + "reason")}
              <Textarea maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} />
            </label>
            <Button
              disabled={!reason.trim() || busy || preview.capacity.some((r) => r.gap > 1e-9)}
              onClick={() => run(true)}
            >
              {t(prefix + "confirmEarly")}
            </Button>
          </>
        )}
      </fieldset>
    </details>
  );
}

/** 当前会话可见的团队上限审批。申请与审批使用不同控件，审批人不能替换申请金额；服务端复核所属组织与当前角色。 */
export function TeamLimits({ view, accessToken, organizationID, refresh, currentUserID }: Props) {
  const { t, locale } = useI18n();
  const money = new Intl.NumberFormat(locale, { style: "currency", currency: "USD" });
  const [teamID, setTeamID] = useState("");
  const [target, setTarget] = useState("");
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const teams = view.limit_teams ?? [];
  const rows = view.limit_requests ?? [];
  const permitted = teams.filter((item) => view.request_teams?.includes(item.id) && item.limit != null);
  const current = permitted.find((item) => item.id === teamID);
  if (!permitted.length && !rows.length) return null;
  /** 请求和每张待办分别保存原因，避免串单；成功后刷新详情，失败显示实时校验结果。 */
  const send = async (action: "approve" | "reject" | "request", item?: TeamLimit) => {
    const key = item?.id ?? "new";
    const reason = notes[key]?.trim();
    if (!reason || busy) return;
    setBusy(true);
    setSaved(false);
    setError(null);
    try {
      await budgetCycleAPI.teamLimit(accessToken, {
        action,
        organization_id: organizationID,
        reason,
        ...(item ? { id: item.id } : { team_id: teamID, target: Number(target) }),
      });
      setNotes({ ...notes, [key]: "" });
      if (!item) setTarget("");
      setSaved(true);
      refresh();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  /** 按申请编号隔离受控意见框，退回与通过均强制填写。 */
  const note = (key: string) => (
    <label className="grid min-w-0 flex-1 gap-1.5">
      {t(prefix + "reason")}
      <Input
        value={notes[key] ?? ""}
        maxLength={1000}
        onChange={(e) => setNotes({ ...notes, [key]: e.target.value })}
      />
    </label>
  );
  return (
    <section className="mt-4 space-y-3 rounded-xl border bg-card p-4 text-sm">
      <h3 className="flex items-center gap-2 font-semibold">
        <Users aria-hidden className="size-4 text-primary" />
        {t(prefix + "limits")}
      </h3>
      <p className="leading-6 text-muted-foreground">{t(prefix + "limitHelp")}</p>
      {permitted.length > 0 && (
        <fieldset disabled={busy} className="grid items-end gap-3 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_1fr_auto]">
          <label className="grid min-w-0 gap-1.5">
            {t(prefix + "team")}
            <MonthlySelect
              value={teamID}
              onChange={(e) => {
                setTeamID(e.target.value);
                setTarget("");
              }}
            >
              <option value="">{t(prefix + "opt")}</option>
              {permitted.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name} · {money.format(item.limit!)}
                </option>
              ))}
            </MonthlySelect>
          </label>
          <label className="grid gap-1.5">
            {t(prefix + "newCap")}
            <Input type="number" value={target} step="any" min={0} onChange={(e) => setTarget(e.target.value)} />
          </label>
          {note("new")}
          <Button
            disabled={!current || !notes.new?.trim() || Number(target) <= (current.limit ?? 0)}
            onClick={() => send("request")}
          >
            {t(prefix + "send")}
          </Button>
        </fieldset>
      )}
      <MonthlyErrorNotice error={error} />
      {saved && <p role="status">{t(prefix + "saved")}</p>}
      <ul className="max-h-96 divide-y overflow-auto">
        {rows.map((r) => (
          <li key={r.id} className="space-y-2 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <strong>{teams.find((m) => m.id === r.team_id)?.name ?? r.team_id}</strong>
              <span className="tabular-nums">
                {money.format(r.original)} → {money.format(r.target)}
              </span>
              <span className="ml-auto rounded bg-muted px-2 py-1 text-xs">{t(prefix + r.status)}</span>
            </div>
            <p className="break-words text-muted-foreground">{r.reason}</p>
            {r.note && <p className="break-words">{r.note}</p>}
            {r.status === "pending" && view.can_manage && currentUserID !== r.requester && (
              <fieldset disabled={busy} className="flex flex-wrap items-end gap-2">
                {note(r.id)}
                <Button variant="outline" disabled={!notes[r.id]?.trim()} onClick={() => send("reject", r)}>
                  {t(prefix + "reject")}
                </Button>
                <Button disabled={!notes[r.id]?.trim()} onClick={() => send("approve", r)}>
                  {t(prefix + "approve")}
                </Button>
              </fieldset>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
