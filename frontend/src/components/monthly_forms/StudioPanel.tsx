"use client";
import MonthlyEntries from "./MonthlyEntries";
import { useState, useRef, useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { MonthlySelect, MonthlyErrorNotice } from "./MonthlyControls";
import { Button } from "@/components/ui/button";
import { useStudioText, box, hint, covers, type Operations } from "./studio";
import type { MonthlyAction, MonthlyForm, MonthlyOrganization } from "./types";
import { TemplateLibrary } from "./TemplateLibrary";
import { Binding } from "./TeamPlans";
import { DispatchBoard } from "./DispatchBoard";
import { MyPlan, Inbox, PoolCards } from "./StudioInbox";
import { LoaderCircle, CheckCircle2 } from "lucide-react";

/** 由额度周期页持有当前时间段。切换任务共用所选起止时间，跨页操作只传表单 ID，不共享勾选记录。 */
type CycleNavigation = {
  task: "plans" | "grants" | "pools";
  windowKey: string;
  select: (key: string) => void;
  navigate: (tab: string, period?: string) => void;
  openForm: (id?: string) => void;
};

/** 单组织工作区。表单、批次与审批共享同一份即时快照；刷新失败时收起写入口。回执与参数绑定，防止网络重试重复扣发。 */
export default function StudioPanel({
  org,
  accessToken,
  mode,
  form,
  forms = [],
  permissions = [],
  closed,
  go,
  focus,
  navigation,
  user,
}: {
  org: MonthlyOrganization;
  accessToken: string;
  mode: "mine" | "collection" | "cycles" | "approvals" | "flow" | "catalog";
  form?: MonthlyForm;
  forms?: MonthlyForm[];
  user?: string;
  permissions?: MonthlyAction[];
  closed?: boolean;
  go?: (team: string) => void;
  navigation?: CycleNavigation;
  focus?: { start: string; form: string; team: string };
}) {
  const { s: translate } = useStudioText(),
    cache = useQueryClient();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<unknown>(null),
    [done, setDone] = useState("");
  useEffect(() => {
    if (done) {
      const timeout = setTimeout(() => setDone(""), 4500);
      return () => clearTimeout(timeout);
    }
  }, [done]);
  const preflight = useRef("");
  const receipt = useRef({ body: "", id: "" });
  const workspace = useQuery({
    queryKey: ["cycle-studio", accessToken, org.id],
    queryFn: () => monthlyAPI.studio(accessToken, org.id),
    retry: false,
    refetchInterval: 30000,
    refetchOnMount: "always",
  });
  /** 每次明确预检均强制重读，缓存过期只影响展示，后端再次校验行版本。 */
  async function refresh() {
    await workspace.refetch();
  }
  /** 写入后刷新相关查询。业务失败保留用户输入，收到持久化回执才清空表单。 */
  async function send(body: Record<string, unknown>) {
    if (busy) return false;
    setBusy(true);
    setError(null);
    setDone("");
    const key = JSON.stringify(body);
    if (receipt.current.body !== key) receipt.current = { body: key, id: crypto.randomUUID() };
    try {
      const result = await monthlyAPI.operate(accessToken, {
        organization_id: org.id,
        ...body,
        ...(body.action === "confirm" ? { previous: preflight.current } : {}),
        receipt: receipt.current.id,
      });
      if (body.action === "preflight") preflight.current = result.id;
      receipt.current.body = "";
      const message = result.count
        ? translate("batchDone", { n: result.count, id: result.id.slice(0, 8) })
        : translate("saved");
      setDone(body.action === "preflight" ? "" : message);
      await cache.invalidateQueries({
        predicate: (q) =>
          ["monthly-forms", "monthly-detail", "cycle-studio", "monthly-entries"].includes(String(q.queryKey[0])) ||
          String(q.queryKey[0]).startsWith("budget-cycle"),
      });
      return true;
    } catch (err) {
      setError(err);
      await refresh();
      return false;
    } finally {
      setBusy(false);
    }
  }
  if (workspace.isError)
    return (
      <div className={box}>
        <MonthlyErrorNotice error={workspace.error} />
        <Button variant="outline" onClick={refresh}>
          {translate("refresh")}
        </Button>
      </div>
    );
  if (!workspace.data)
    return (
      <p className={hint} role="status">
        {translate("loading")}
      </p>
    );
  const data = { ...workspace.data, observedAt: workspace.dataUpdatedAt },
    ops: Operations = { accessToken, org, forms, send, refresh, data };

  return (
    <fieldset className="min-w-0 space-y-4" disabled={busy} aria-busy={busy}>
      {(error != null || done || busy) && (
        <div className="sticky top-2 z-sticky rounded-xl border bg-card p-3 shadow-sm">
          <MonthlyErrorNotice error={error} />
          {busy ? (
            <LoaderCircle className="animate-spin" aria-label={translate("loading")} />
          ) : (
            done && (
              <p role="status" className="flex items-center gap-2 text-sm text-emerald-700 dark:text-emerald-400">
                <CheckCircle2 size={16} />
                {done}
              </p>
            )
          )}
        </div>
      )}
      {mode === "catalog" && (
        <section className={box}>
          <h3 className="text-base font-semibold">{translate("catalog")}</h3>
          <p className={hint}>{translate("catalogHint")}</p>
          {data.resources?.map((r) => (
            <div key={r.team} className="grid gap-2 border-t pt-3 sm:grid-cols-[12rem_1fr]">
              <b>{r.name}</b>
              <span className="break-all">{r.models.join(" · ") || translate("noModel")}</span>
            </div>
          ))}
        </section>
      )}
      {mode === "flow" && <TemplateLibrary {...ops} kind="flow" />}
      {mode === "cycles" && navigation && <GrantWindow ops={ops} focus={focus} navigation={navigation} />}
      {mode === "collection" && form?.studio && (
        <>
          {form.status === "draft" && form.permissions?.includes("cycle.confirm") && <Binding {...ops} form={form} />}
          {form.status === "published" && !form.voided && (
            <MonthlyEntries
              key={form.id + String(closed)}
              ops={ops}
              form={form}
              accessToken={accessToken}
              permissions={permissions}
              closed={closed}
              go={go}
            />
          )}
        </>
      )}
      {mode === "mine" && form && <MyPlan {...ops} form={form} user={user} />}
      {mode === "approvals" && <Inbox {...ops} />}
    </fieldset>
  );
}

/** 对后端提供的有效起止时刻生成与时区表示无关的键。无效或缺失的结束时间不猜成其他期。 */
function grantKey(start: string, end?: string) {
  return Date.parse(start) + "/" + (end ? Date.parse(end) : "");
}

/** 按完整区间去重，旧工作区若未返回行结束时间，仅在同一表单中补齐，不把同日起不同结束日的人员混在一起。 */
export function grantWindows(ops: Operations) {
  const periods = new Map<string, { key: string; start: string; end?: string }>();
  const ends = new Map(ops.forms.filter((f) => f.linked && !f.voided).map((f) => [f.id, f.period_end]));
  /** 合并同一时段，忽略没有合法开始时间的授权摘要。 */
  function add(start: string, end?: string) {
    if (!Number.isFinite(Date.parse(start)) || (end && !(Date.parse(end) > Date.parse(start)))) return;
    const key = grantKey(start, end);
    periods.set(key, { key, start, end });
  }
  for (const form of ops.forms) if (form.studio && form.linked && !form.voided) add(form.period_start, form.period_end);
  for (const r of ops.data.rows) if (r.linked) add(r.start, r.end || ends.get(r.form));
  if (ops.data.next) add(ops.data.next, ops.data.end);
  return [...periods.values()].sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
}

/** 使用工作区观测时间标记周期。开始时刻算本期，结束时刻归历史，输入绝对时间，返回翻译键。 */
export function windowLabel(p: { start: string; end?: string }, now: number) {
  if (Date.parse(p.start) > now) return "upcomingPeriod";
  return !p.end || Date.parse(p.end) > now ? "nowPeriod" : "pastPeriod";
}

/** 概览可以包含没有关联表单的历史周期。接受精确的起止键并保留空周期，避免静默切换到有发放记录的其他月份。 */
export function scopedPeriods(ops: Operations, choice: string) {
  const periods = grantWindows(ops);
  if (!periods.some((p) => p.key === choice) && /^\d+\/\d+$/.test(choice)) {
    const [start, end] = choice.split("/").map(Number);
    if (start < end && Number.isFinite(new Date(end).getTime())) {
      periods.push({ key: choice, start: new Date(start).toISOString(), end: new Date(end).toISOString() });
      periods.sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
    }
  }
  return periods;
}

/** 根据上层任务与时段显示一项操作。未绑定草稿仅可用于下期，切换时段重置预检回执的界面状态，部门池独立展示。 */
function GrantWindow({
  ops,
  focus,
  navigation,
}: {
  ops: Operations;
  focus?: { start: string; form: string; team: string };
  navigation: CycleNavigation;
}) {
  const { org, data } = ops,
    { date, s: translate } = useStudioText(),
    now = data.observedAt;
  const [library, setLibrary] = useState(false);
  const { task, select, navigate, windowKey, openForm } = navigation;
  if (task === "pools")
    return data.pools.length ? <PoolCards {...ops} /> : <p className={box}>{translate("emptyPools")}</p>;
  const plans = task === "plans";
  const canEdit = plans && covers(org, "cycle.confirm");
  if (canEdit && library)
    return (
      <>
        <Button variant="ghost" onClick={() => setLibrary(false)}>
          ← {translate("backToPlans")}
        </Button>
        <TemplateLibrary {...ops} kind="plan" />
      </>
    );
  const ends = new Map(ops.forms.filter((f) => f.linked && !f.voided).map((f) => [f.id, f.period_end]));
  const nextKey = data.next ? grantKey(data.next, data.end) : "";
  const desired = windowKey === "next" ? nextKey : windowKey;
  const choice = focus
    ? grantKey(focus.start, ends.get(focus.form) || data.rows.find((r) => r.form === focus.form)?.end)
    : desired;
  const periods = scopedPeriods(ops, choice);
  const current = periods.find((p) => Date.parse(p.start) <= now && (!p.end || Date.parse(p.end) > now));
  const selected = choice
    ? periods.find((p) => p.key === choice)
    : current ?? periods.find((p) => p.key === nextKey) ?? periods[0];
  const next = !!selected && selected.key === nextKey;
  const scoped = {
    ...ops,
    forms: ops.forms.filter(
      (f) =>
        !f.voided &&
        (f.linked ? grantKey(f.period_start, f.period_end) === selected?.key : next && f.status === "draft"),
    ),
    data: {
      ...data,
      rows: data.rows.filter((r) => r.linked && grantKey(r.start, r.end || ends.get(r.form)) === selected?.key),
      next: next ? data.next : undefined,
      end: next ? data.end : undefined,
    },
  };
  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-3">
        {selected ? (
          <label className="grid min-w-0 gap-1.5 text-sm font-medium">
            {translate("periodRange")}
            <MonthlySelect
              className="max-w-full truncate"
              value={selected.key}
              onChange={(e) => select(e.target.value)}
            >
              {periods.map((p) => (
                <option key={p.key} value={p.key}>
                  {translate(windowLabel(p, now))} · {date(p.start)} — {date(p.end)}
                </option>
              ))}
            </MonthlySelect>
          </label>
        ) : (
          <p className={hint}>{translate(choice ? "periodUnavailable" : "noCycle")}</p>
        )}
        <div className="flex flex-wrap gap-2">
          {canEdit && (
            <Button variant="outline" size="sm" onClick={() => setLibrary(true)}>
              {translate("planLibrary")}
            </Button>
          )}
          {plans && nextKey && !next && (
            <Button size="sm" variant="outline" onClick={() => select(nextKey)}>
              {translate("configureNext")}
            </Button>
          )}
          {plans && next && org.permissions.includes("form.write") && (
            <Button size="sm" onClick={() => openForm()}>
              {translate("createDraft")}
            </Button>
          )}
          {plans && selected && scoped.data.rows.some((r) => r.state !== "collecting") && (
            <Button size="sm" onClick={() => navigate("grants", selected.key)}>
              {translate("toDispatch")} →
            </Button>
          )}
          {!plans && selected && org.permissions.includes("cycle.confirm") && (
            <Button size="sm" variant="outline" onClick={() => navigate("plans", selected.key)}>
              {translate("viewPlans")}
            </Button>
          )}
        </div>
      </div>
      {selected && (
        <div key={selected.key} className="monthly-arrival space-y-4">
          {plans ? (
            <Binding {...scoped} openForm={openForm} />
          ) : (
            <DispatchBoard
              {...scoped}
              focus={focus && scoped.data.rows.some((row) => row.form === focus.form) ? focus : undefined}
            />
          )}
        </div>
      )}
    </>
  );
}
