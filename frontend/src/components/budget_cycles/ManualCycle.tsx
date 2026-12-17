"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarDays, ArrowRight, CalendarPlus, Pencil, LockKeyhole, CheckCircle2 } from "lucide-react";
import { budgetCycleAPI } from "@/lib/http/budgetCycles";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { useT } from "@/i18n";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { box, column, hint, useStudioText, type Workspace } from "../monthly_forms/studio";
import { wallInput, wallISO } from "../monthly_forms/zone";
import { BudgetCycleError } from "./Feedback";
import type { BudgetCycleInput, BudgetCycleView, BudgetCyclePreview } from "./types";

const zone = "Asia/Shanghai";
/** 将管理员选择的一次性北京时间转换为预览和保存共用的请求。无名单和固定预算，非法日期、回填或超出表单最大跨度时返回空。 */
export function manualPeriodInput(from: string, to: string, revision: number, now: number): BudgetCycleInput | null {
  const start = wallISO(from, zone),
    end = wallISO(to, zone);
  if (
    !start ||
    !end ||
    Date.parse(start) <= now ||
    Date.parse(end) <= Date.parse(start) ||
    Date.parse(end) - Date.parse(start) > 62 * 86400000
  )
    return null;
  return {
    enabled: true,
    from_forms: true,
    manual_start: start,
    manual_end: end,
    schedule: { day: 0, hour: 0, minute: 0, timezone: zone },
    default_budget: 0,
    overrides: [],
    user_ids: [],
    revision,
  };
}

/** 合并当前账期和已保存的下一期供模板页使用。返回显示日期与发布锁；无未来排期时只给出未保存的建议区间，绝不写入。 */
export function manualWindow(view: BudgetCycleView, space: Workspace, now: number) {
  const policy = view.policy;
  const activeEnd = view.periods.reduce(
    (max, p) => (Date.parse(p.start_at) <= now && Date.parse(p.end_at) > max ? Date.parse(p.end_at) : max),
    now,
  );
  const hasNext = !!space.next && !!space.end && Date.parse(space.next) > now;
  const initial = wallInput(new Date(now).toISOString(), zone);
  let start = new Date(Date.UTC(Number(initial.slice(0, 4)), Number(initial.slice(5, 7)), 1))
    .toISOString()
    .slice(0, 19);
  if (hasNext) start = wallInput(space.next!, zone);
  else if (activeEnd > now) start = wallInput(new Date(activeEnd).toISOString(), zone);
  const d = new Date(start + "Z"),
    day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + 2, 0);
  d.setUTCDate(Math.min(day, d.getUTCDate()));
  const end = hasNext ? wallInput(space.end!, zone) : d.toISOString().slice(0, 19);
  const titles = Array.from(
    new Map(
      space.rows
        .filter((r) => r.linked && hasNext && Date.parse(r.start) === Date.parse(space.next!))
        .map((r) => [r.form, r.title]),
    ).values(),
  );
  return { start, end, hasNext, titles, legacy: !!policy?.enabled && !policy.manual_end };
}

/** 周期模板只编辑时间，视图和发放快照同时就绪后再允许预览。参数来自月度工作台，切换组织或版本时丢弃旧预览。 */
export default function ManualCycle({
  org,
  accessToken,
  onCollect,
}: {
  org: string;
  accessToken: string;
  onCollect: () => void;
}) {
  const t = useT(),
    client = useQueryClient();
  const key = ["budget-cycles", accessToken, org],
    work = ["cycle-studio", accessToken, org];
  const policy = useQuery({ queryKey: key, queryFn: () => budgetCycleAPI.view(accessToken, org), retry: false });
  const space = useQuery({ queryKey: work, queryFn: () => monthlyAPI.studio(accessToken, org), retry: false });
  const [saved, setSaved] = useState(false);
  if (policy.error || space.error)
    return (
      <div>
        <BudgetCycleError error={policy.error || space.error} />
        <Button
          variant="outline"
          onClick={() => {
            void policy.refetch();
            void space.refetch();
          }}
        >
          {t("budgetCycles.retry")}
        </Button>
      </div>
    );
  if (!policy.data || !space.data || (space.isFetching && saved))
    return <p role="status">{t("budgetCycles.loading")}</p>;
  /** 保存后立刻更新本组织的策略版本，并重新读取关联表单，避免把旧排期用于新表。 */
  function commit(v: BudgetCycleView) {
    client.setQueryData(key, v);
    setSaved(true);
    void client.invalidateQueries({ queryKey: work });
  }
  if (!policy.data.can_manage) return null;
  return (
    <div className="space-y-3">
      {saved && (
        <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">
          {t("monthlyForms.studio.manualSaved")}
        </p>
      )}
      <CalendarEditor
        key={String(policy.data.policy?.revision ?? 0) + space.data.next}
        view={policy.data}
        space={space.data}
        accessToken={accessToken}
        org={org}
        onCollect={onCollect}
        onStart={() => setSaved(false)}
        onSaved={commit}
      />
    </div>
  );
}

/** 管理员编辑一段起止时间。检查关联表单后先预览再保存，日期变化清空凭据，冲突和出错时保留输入供核对。 */
function CalendarEditor({
  org,
  accessToken,
  view,
  space,
  onCollect,
  onSaved,
  onStart,
}: {
  org: string;
  accessToken: string;
  view: BudgetCycleView;
  space: Workspace;
  onCollect: () => void;
  onSaved: (v: BudgetCycleView) => void;
  onStart: () => void;
}) {
  const { s, date } = useStudioText(),
    t = useT();
  const [now] = useState(() => Date.now());
  const { start, end, hasNext, legacy, titles } = manualWindow(view, space, now);
  const [editing, setEditing] = useState(false);
  const [from, setFrom] = useState(start),
    [to, setTo] = useState(end);
  const [error, setError] = useState<unknown>(null),
    [busy, setBusy] = useState(false);
  const [preview, previewed] = useState<BudgetCyclePreview | null>(null);
  const locked = titles.length > 0;
  const action = hasNext ? "manualEdit" : "manualCreate";
  /** 打开当前组织的时间编辑区，清空上一次预览，不直接保存。 */
  function begin() {
    onStart();
    setFrom(start);
    setTo(end);
    setEditing(true);
    previewed(null);
    setError(null);
  }
  /** 起止任一输入变化都使上次服务器校验作废，须重新预览。 */
  function editTime(endField: boolean, value: string) {
    (endField ? setTo : setFrom)(value);
    previewed(null);
    setError(null);
  }
  const active = view.periods.find((p) => Date.parse(p.start_at) <= now && Date.parse(p.end_at) > now);
  const input = manualPeriodInput(from, to, view.policy?.revision ?? 0, now);
  /** 先请求只读预览，确认时重新按当前时间校验并提交同版本。失败只使当前预览失效，不改变已发布表单。 */
  async function apply(save: boolean) {
    const command = manualPeriodInput(from, to, view.policy?.revision ?? 0, Date.now());
    if (!command || (save && !preview?.can_apply)) {
      setError(null);
      previewed(null);
      setBusy(false);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      if (save) {
        onSaved(await budgetCycleAPI.save(accessToken, org, command));
        setEditing(false);
      } else {
        previewed(await budgetCycleAPI.preview(accessToken, org, command));
      }
    } catch (err) {
      previewed(null);
      setError(err);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className={box}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="flex items-center gap-2 text-base font-semibold">
          <CalendarDays className="size-5 text-primary" />
          {s("manualTitle")}
        </h3>
        {!editing && (!locked || legacy) && (
          <Button size="sm" onClick={begin}>
            {hasNext ? <Pencil /> : <CalendarPlus />}
            {s(legacy ? "manualConvert" : action)}
          </Button>
        )}
      </div>
      {active && (
        <div className="flex flex-wrap gap-x-5 gap-y-1 text-muted-foreground">
          <span>{s("nowPeriod")}</span>
          <span className="tabular-nums">
            {date(active.start_at)} — {date(active.end_at)}
          </span>
        </div>
      )}
      {legacy && (
        <p className="rounded-xl border border-amber-300/50 bg-amber-50 p-3 leading-6 text-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
          {s("manualLegacy")}
        </p>
      )}
      {!editing && hasNext && (
        <div className="rounded-xl border bg-muted/25 p-4 space-y-3">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <span className="rounded-md bg-primary/10 px-2 py-1 text-xs font-semibold text-primary">
              {s("upcomingPeriod")}
            </span>
            <strong className="text-base tabular-nums">
              {date(space.next)} — {date(space.end)}
            </strong>
          </div>
          {locked && (
            <div className="flex flex-wrap items-center gap-2">
              <LockKeyhole className="size-4 text-muted-foreground" />
              {s("manualLocked")}
              {titles.map((name, i) => (
                <span key={i} className="rounded-md bg-background px-2 py-1 border text-xs">
                  {name}
                </span>
              ))}
            </div>
          )}
          <Button variant="outline" size="sm" onClick={onCollect}>
            {s("openCollection")}
            <ArrowRight />
          </Button>
        </div>
      )}
      {!editing && !hasNext && (
        <p className="rounded-xl border border-dashed p-5 text-muted-foreground">{s("manualEmpty")}</p>
      )}
      {editing && (
        <div className="space-y-4 rounded-xl border bg-muted/15 p-4">
          <div className="grid gap-4 sm:grid-cols-2">
            {[from, to].map((value, i) => (
              <label key={i} className={column}>
                {s(i ? "manualTo" : "manualFrom")}
                <Input
                  type="datetime-local"
                  step={1}
                  value={value}
                  disabled={busy || locked}
                  onChange={(e) => editTime(i === 1, e.target.value)}
                />
              </label>
            ))}
          </div>
          {!input && (
            <p role="alert" className="text-destructive">
              {s("manualInvalid")}
            </p>
          )}
          <BudgetCycleError error={error} />
          {preview && (
            <p
              role="status"
              className={
                preview.can_apply
                  ? "flex gap-2 items-center text-emerald-700 dark:text-emerald-400"
                  : "text-destructive"
              }
            >
              {preview.can_apply ? (
                <>
                  <CheckCircle2 className="size-4" />
                  {s("manualChecked", { from: date(preview.effective_at), to: date(preview.next_end) })}
                </>
              ) : (
                s("periodInUse", { names: preview.published?.join("、") || "—" })
              )}
            </p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" disabled={busy} onClick={() => setEditing(false)}>
              {t("monthlyForms.cancel")}
            </Button>
            <Button
              disabled={busy || !input}
              variant={preview?.can_apply ? "outline" : "default"}
              onClick={() => apply(false)}
            >
              {t("budgetCycles.preview")}
            </Button>
            <Button disabled={busy || !preview?.can_apply} onClick={() => apply(true)}>
              {s("saveWindow")}
            </Button>
          </div>
        </div>
      )}
      <p className={hint}>{s("manualNote")}</p>
    </section>
  );
}
