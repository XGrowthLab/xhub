"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarDays, ArrowRight, CalendarPlus, Pencil, LockKeyhole, CheckCircle2 } from "lucide-react";
import { budgetCycleAPI } from "@/lib/http/budgetCycles";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { useT } from "@/i18n";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import {
  calendarRanges,
  windowKey,
  type ScheduleRange,
  box,
  column,
  hint,
  useStudioText,
  type Workspace,
} from "../monthly_forms/studio";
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
  const end = hasNext ? wallInput(space.end!, zone) : followingMonth(start);
  const titles = Array.from(
    new Map(
      space.rows
        .filter(
          (r) =>
            r.linked &&
            hasNext &&
            Date.parse(r.start) === Date.parse(space.next!) &&
            Date.parse(r.end ?? "") === Date.parse(space.end!),
        )
        .map((r) => [r.form, r.title]),
    ).values(),
  );
  return { start, end, hasNext, titles, legacy: !!policy?.enabled && !policy.manual_end };
}

/** 按北京墙钟给新增期次建议一个月，月末截到目标月最后一天。传入已校验的本地时间，返回可修改的日期时间文本，不保存或触发续期。 */
export function followingMonth(start: string) {
  const d = new Date(start + "Z");
  if (!Number.isFinite(d.getTime())) return "";
  const day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() + 2, 0);
  d.setUTCDate(Math.min(day, d.getUTCDate()));
  return d.toISOString().slice(0, 19);
}

/** 判断新输入是否与本期或未来排期相交，供显示扣减说明。编辑时只排除原始起止均匹配的区间，结果不限制保存。 */
export function overlapsWindow(input: BudgetCycleInput | null, periods: ScheduleRange[], target?: ScheduleRange) {
  if (!input?.manual_start || !input.manual_end) return false;
  const a = Date.parse(input.manual_start),
    b = Date.parse(input.manual_end);
  return periods.some(
    (r) => (r.start !== target?.start || r.end !== target.end) && a < Date.parse(r.end) && b > Date.parse(r.start),
  );
}

/** 方案内的排期只编辑时间，视图和发放快照同时就绪后再允许预览。参数来自方案详情或编辑器，picking 表示保存后选用该周期，切换组织或版本时丢弃旧预览。 */
export default function ManualCycle({
  org,
  accessToken,
  onCollect,
  picking,
}: {
  org: string;
  accessToken: string;
  onCollect: (start: string) => void;
  picking?: boolean;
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
        picking={picking}
        onCollect={onCollect}
        onStart={() => setSaved(false)}
        onSaved={commit}
      />
    </div>
  );
}

/** 供方案管理展示未来排期与编辑器。可选择保存后直接带回方案。组织、令牌和两份快照由父组件提供，建方案、开始编辑和保存后分别通知父组件。
 * 已生效的区间仅用于建议新日期和判断重叠。编辑日期清空预览，校验失败保留输入，只有明确保存才写入排期。 */
function CalendarEditor({
  org,
  accessToken,
  view,
  space,
  onCollect,
  picking,
  onSaved,
  onStart,
}: {
  org: string;
  accessToken: string;
  view: BudgetCycleView;
  space: Workspace;
  onCollect: (start: string) => void;
  picking?: boolean;
  onSaved: (v: BudgetCycleView) => void;
  onStart: () => void;
}) {
  const { s, date } = useStudioText(),
    t = useT();
  const [now] = useState(() => Date.now());
  const { start, end, hasNext, legacy, titles } = manualWindow(view, space, now);
  const periods = calendarRanges(space);
  const [target, chooseTarget] = useState<ScheduleRange>();
  const [editing, setEditing] = useState(false);
  const [from, setFrom] = useState(start),
    [to, setTo] = useState(end);
  const [error, setError] = useState<unknown>(null),
    [busy, setBusy] = useState(false);
  const [preview, previewed] = useState<BudgetCyclePreview | null>(null);
  const locked = legacy && !!titles.length;
  /** 仅在用户明确点击修改时指定原区间，新增默认从末期结束起建议一个月，可自行修改。 */
  function begin(row?: ScheduleRange) {
    onStart();
    chooseTarget(row);
    const fromEnd = [...periods, ...active].sort((a, b) => Date.parse(b.end) - Date.parse(a.end))[0]?.end;
    const suggested = fromEnd ? wallInput(fromEnd, zone) : "";
    setFrom(row ? wallInput(row.start, zone) : suggested || start);
    setTo(row ? wallInput(row.end, zone) : followingMonth(suggested) || end);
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
  // 多名成员可共用一个区间。去重后的生效区间只参与新建日期建议和重叠提示。
  const active = Array.from(
    new Map(
      view.periods
        .filter((p) => Date.parse(p.start_at) <= now && Date.parse(p.end_at) > now)
        .map((p) => [windowKey(p.start_at, p.end_at), { start: p.start_at, end: p.end_at }]),
    ).values(),
  );
  const input = manualPeriodInput(from, to, view.policy?.revision ?? 0, now);
  const overlap = !legacy && overlapsWindow(input, [...active, ...periods], target);
  const sameDates =
    input &&
    periods.some(
      (r) =>
        Date.parse(r.start) === Date.parse(input.manual_start!) && Date.parse(r.end) === Date.parse(input.manual_end!),
    );
  /** 先请求只读预览，确认时重新按当前时间校验并提交同版本。失败只使当前预览失效，不改变已发布表单。 */
  async function apply(save: boolean) {
    const command = manualPeriodInput(from, to, view.policy?.revision ?? 0, Date.now());
    if (!command || (save && !preview?.can_apply)) {
      setError(null);
      previewed(null);
      setBusy(false);
      return;
    }
    if (!legacy) {
      if (target) {
        command.replace_start = target.start;
        command.replace_end = target.end;
      } else command.add_window = true;
    }
    setBusy(true);
    setError(null);
    try {
      if (save) {
        onSaved(await budgetCycleAPI.save(accessToken, org, command));
        setEditing(false);
        // 在编制方案时把已保存的完整区间带回，不改变外层草稿的人员、开始填报时间或审批。
        if (picking && command.manual_start && command.manual_end)
          onCollect(windowKey(command.manual_start, command.manual_end));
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
        {!editing && (
          <Button size="sm" onClick={() => begin(legacy ? periods[0] : undefined)}>
            <CalendarPlus />
            {s(legacy ? "manualConvert" : "manualCreate")}
          </Button>
        )}
      </div>
      {legacy && (
        <p className="rounded-xl border border-amber-300/50 bg-amber-50 p-3 leading-6 text-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
          {s("manualLegacy")}
        </p>
      )}
      {!editing && (
        <div className="divide-y">
          {periods.map((row, i) => {
            const bound = Array.from(
              new Map(
                space.rows
                  .filter(
                    (r) =>
                      r.linked &&
                      Date.parse(r.start) === Date.parse(row.start) &&
                      Date.parse(r.end ?? "") === Date.parse(row.end),
                  )
                  .map((r) => [r.form, r.title]),
              ).values(),
            );
            return (
              <div key={windowKey(row.start, row.end)} className="flex flex-wrap items-center gap-3 py-4">
                <span className="rounded-lg bg-primary/10 text-primary px-3 py-2 text-sm font-semibold tabular-nums">
                  {String(i + 1).padStart(2, "0")}
                </span>
                <div className="flex-1 min-w-56 space-y-2">
                  <strong className="tabular-nums">
                    {date(row.start)} — {date(row.end)}
                  </strong>
                  {bound.length > 0 ? (
                    <div className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                      <LockKeyhole className="size-4" />
                      {s("manualLocked")}
                      {bound.map((name, j) => (
                        <span key={j} className="rounded-md bg-muted px-2 py-1 text-foreground">
                          {name}
                        </span>
                      ))}
                    </div>
                  ) : (
                    <p className={hint}>{s("noBindings")}</p>
                  )}
                </div>
                {!legacy && !bound.length && (
                  <Button variant="ghost" size="sm" aria-label={s("manualEdit")} onClick={() => begin(row)}>
                    <Pencil />
                    {s("manualEdit")}
                  </Button>
                )}
                <Button variant="outline" size="sm" onClick={() => onCollect(windowKey(row.start, row.end))}>
                  {s(picking ? "selectPeriod" : "composeForPeriod")}
                  <ArrowRight />
                </Button>
              </div>
            );
          })}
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
          {overlap && (
            <p role="status" className="rounded-lg bg-primary/5 px-3 py-2 leading-6 text-foreground">
              {s(sameDates ? "sharedWindow" : "overlapWindow")}
            </p>
          )}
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
            <Button disabled={busy || !input || !preview?.can_apply} onClick={() => apply(true)}>
              {s("saveWindow")}
            </Button>
          </div>
        </div>
      )}
      <p className={hint}>{s("manualNote")}</p>
    </section>
  );
}
