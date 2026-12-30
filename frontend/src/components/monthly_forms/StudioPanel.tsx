"use client";
import MonthlyEntries from "./MonthlyEntries";
import { useState, useRef, useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { MonthlySelect, MonthlyErrorNotice } from "./MonthlyControls";
import { Button } from "@/components/ui/button";
import { useStudioText, box, hint, type Operations } from "./studio";
import type { MonthlyAction, MonthlyForm, MonthlyOrganization } from "./types";
import { TemplateLibrary } from "./TemplateLibrary";
import { Binding, DraftCapacity } from "./TeamPlans";
import { IssueLog } from "./IssueLog";
import { DispatchBoard } from "./DispatchBoard";
import { MyPlan } from "./MyPlan";
import { Inbox } from "./StudioInbox";
import { LoaderCircle, CheckCircle2 } from "lucide-react";

import { PeopleLibrary } from "./PeopleLibrary";
import { TeamWallet, PersonalWallet, OrganizationSummary } from "./MonthlyWallet";
import { ActivateWallet } from "./CreditActions";
import { quotaHref } from "./quotaAccess";
import { PoolDashboard } from "./PoolDashboard";
import { poolRefreshDelay } from "./planScope";

/** 按选定方案派生发放台账。只使用当前身份可见、属于该方案的响应行、回执与申请。
 * 切换类型不能扩大到别的方案；历史的整表确认仍按后端快照判断是否允许。未指定方案时保留兼容读取。 */
export function recordsForPlan(data: Operations["data"], form?: string) {
  if (!form) return data;
  return {
    ...data,
    rows: data.rows.filter((row) => row.form === form),
    tickets: data.tickets.filter((ticket) => ticket.form === form),
    history: data.history.filter((item) => item.form === form),
  };
}

/** 将工作区已确认的请求映射到明确的操作反馈。body 为提交时的字段，不回显备注和人员。
 * 其他操作保留通用提示，预检与批量确认由调用处另行处理。 */
export function operationNotice(body: Record<string, unknown>) {
  if (body.action === "override_approve" || body.action === "override_reject") return "overrideSubmitted";
  if (body.action === "enable_monthly") return "credits.activated";
  if (body.action === "grant") return "credits.assigned";
  if (body.action === "submit" && body.kind !== "department") return "credits.requestDone";
  if (body.action === "remove_template") return "presetDeleted";
  if (body.action === "pool_policy") return "ceilingSaved";
  if (body.action === "submit" && body.kind === "department") return "teamSubmitted";
  if (body.action === "template") {
    if (body.kind === "audience") return "audienceSaved";
    if (body.kind === "plan") return "groupSaved";
    if (body.kind === "flow") return "flowSaved";
  }
  return "saved";
}

/** 在 accessToken 授权的 org 内按 mode 返回对应工作区。表单、批次、审批与组织汇总共用即时快照，刷新失败时收起写入口。
 * 月度团队额度页在最近方案到期后提前刷新同一快照。编辑器通过 onPlanSaved 选用已保存的选项，写入回执与参数绑定以防重试重复扣发。 */
export default function StudioPanel({
  org,
  accessToken,
  onPlanSaved,
  survey,
  mode,
  form,
  forms = [],
  permissions = [],
  closed,
  go,
  focus,
  openLedger,
  reviewTeam,
  requestID,
  openPool,
  user,
}: {
  org: MonthlyOrganization;
  survey?: boolean;
  onPlanSaved?: (id: string) => void;
  accessToken: string;
  requestID?: string;
  mode:
    | "wallet"
    | "summary"
    | "mine"
    | "collection"
    | "grants"
    | "records"
    | "pools"
    | "plans"
    | "people"
    | "approvals"
    | "flow"
    | "catalog";
  form?: MonthlyForm;
  forms?: MonthlyForm[];
  user?: string;
  permissions?: MonthlyAction[];
  closed?: boolean;
  go?: (team: string) => void;
  openLedger?: () => void;
  reviewTeam?: (team: string) => void;
  openPool?: () => void;
  focus?: { start: string; form: string; team: string };
}) {
  const { s: translate } = useStudioText(),
    cache = useQueryClient();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<unknown>(null),
    [request, setRequest] = useState(""),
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
    refetchInterval:
      mode === "pools"
        ? ({ state }) => (state.data?.wallet ? poolRefreshDelay(state.data.pools, Date.now()) : 30000)
        : 30000,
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
    setRequest("");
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
      if (body.action === "submit" && result.id) setRequest(result.id);
      receipt.current.body = "";
      const message = result.count
        ? translate("batchDone", { n: result.count, id: result.id.slice(0, 8) })
        : translate(
            body.action === "grant" && workspace.data?.wallet && String(body.month) > workspace.data.wallet.month
              ? "credits.scheduledDone"
              : operationNotice(body),
          );
      if (["submit", "approve", "reject", "reassign", "resume", "override_approve", "override_reject", "issue"].includes(String(body.action))) {
        window.dispatchEvent(new Event("xhub-notifications-changed"));
      }
      setDone(body.action === "preflight" ? "" : message);
      await cache.invalidateQueries({
        predicate: (q) =>
          [
            "pool-history",
            "monthly-context",
            "quota-navigation",
            "monthly-forms",
            "monthly-detail",
            "cycle-studio",
            "monthly-entries",
          ].includes(String(q.queryKey[0])) || String(q.queryKey[0]).startsWith("budget-cycle"),
      });
      if (body.action === "template" && body.kind === "plan" && result.id) onPlanSaved?.(result.id);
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
  // 进入组织详情时先核对最新授权，再显示预警，避免在撤权后的首次请求中短暂暴露缓存统计。
  if (!workspace.data || (mode === "summary" && !workspace.isFetchedAfterMount))
    return (
      <p className={hint} role="status">
        {translate("loading")}
      </p>
    );
  const full = { ...workspace.data, observedAt: workspace.dataUpdatedAt };
  const data = mode === "records" ? recordsForPlan(full, focus?.form) : full,
    ops: Operations = { accessToken, org, forms, send, refresh, data, busy, error };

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
      {request && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border bg-card px-4 py-3">
          <a
            className="text-sm font-semibold text-primary hover:underline"
            href={quotaHref("approvals", org.id, request)}
          >
            {translate("credits.viewRequest")}
          </a>
          <Button type="button" className="ml-auto" variant="ghost" size="sm" onClick={() => setRequest("")}>
            {translate("credits.close")}
          </Button>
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
      {mode === "people" && <PeopleLibrary {...ops} />}
      {mode === "plans" && <TemplateLibrary {...ops} kind="plan" survey={survey} />}
      {mode === "wallet" && data.wallet && <PersonalWallet {...ops} wallet={data.wallet} />}
      {mode === "summary" && data.wallet && <OrganizationSummary {...ops} wallet={data.wallet} />}
      {mode === "pools" &&
        (data.wallet ? (
          <TeamWallet {...ops} initialTeam={focus?.team} wallet={data.wallet} />
        ) : (
          <>
            {data.can_activate && <ActivateWallet ops={ops} />}
            <PoolDashboard {...ops} initialTeam={focus?.team} />
          </>
        ))}
      {mode === "records" && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-lg font-semibold">{translate("issueLog")}</h3>
            <div className="flex flex-wrap gap-2">
              {openLedger && (
                <Button variant="outline" size="sm" onClick={openLedger}>
                  {translate("ledger")}
                </Button>
              )}
              {openPool && (
                <Button variant="outline" size="sm" onClick={openPool}>
                  {translate("checkPool")}
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={refresh}>
                {translate("refresh")}
              </Button>
            </div>
          </div>
          <IssueLog {...ops} initialForm={focus?.form} />
          {data.rows.some(
            (r) => r.linked && !r.automatic && r.confirm && ["waiting", "ready", "warning", "failed"].includes(r.state),
          ) && (
            <details
              className={box}
              open={Boolean(focus?.form && data.rows.some((r) => r.form === focus.form && !r.automatic))}
            >
              <summary className="cursor-pointer font-medium">{translate("legacyIssue")}</summary>
              <GrantWindow
                ops={ops}
                focus={focus && data.rows.some((r) => r.form === focus.form && !r.automatic) ? focus : undefined}
              />
            </details>
          )}
        </>
      )}
      {mode === "grants" && <GrantWindow ops={ops} focus={focus} openLedger={openLedger} openPool={openPool} />}
      {mode === "collection" && form?.studio && (
        <>
          {form.status === "draft" && !data.wallet && permissions.includes("cycle.confirm") && (
            <>
              {form.linked && <DraftCapacity org={org} form={form} data={data} review={reviewTeam} />}
              <details className="rounded-xl border bg-card p-4 text-sm">
                <summary className="cursor-pointer font-medium">
                  {translate(form.linked ? "changeBinding" : "addBinding")}
                </summary>
                <div className="mt-3">
                  <Binding {...ops} form={form} review={reviewTeam} />
                </div>
              </details>
            </>
          )}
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
      {mode === "approvals" && <Inbox {...ops} requestID={requestID} />}
    </fieldset>
  );
}

/** 从授权发放行生成单选表单列表，同时携带不可编辑的周期。优先定位正在等待处理的本期，其次按时间排序，过滤独立问卷和无权处理的行。 */
export function grantForms(ops: Operations) {
  const all = new Map<
    string,
    { id: string; start: string; end?: string; title: string; month: string; rank: number }
  >();
  const ends = new Map(ops.forms.filter((f) => f.linked && !f.voided).map((f) => [f.id, f.period_end]));
  for (const row of ops.data.rows) {
    if (
      row.automatic ||
      !row.linked ||
      (!row.verify && !row.confirm) ||
      !row.form ||
      !Number.isFinite(Date.parse(row.start))
    )
      continue;
    const end = row.end || ends.get(row.form);
    if (end && !(Date.parse(end) > Date.parse(row.start))) continue;
    const state = windowLabel({ start: row.start, end }, ops.data.observedAt);
    let rank = ["waiting", "failed", "ready", "warning"].includes(row.state) ? 0 : 1;
    if (state === "pastPeriod") rank = 3;
    if (state === "upcomingPeriod") rank = 2;
    const old = all.get(row.form);
    if (!old || rank < old.rank)
      all.set(row.form, { id: row.form, start: row.start, end, title: row.title, month: row.month, rank });
  }
  return [...all.values()].sort(
    (a, b) =>
      a.rank - b.rank ||
      (a.rank === 2 ? 1 : -1) * (Date.parse(a.start) - Date.parse(b.start)) ||
      a.title.localeCompare(b.title),
  );
}

/** 使用工作区观测时间标记周期。开始时刻算本期，结束时刻归历史，输入绝对时间，返回翻译键。 */
export function windowLabel(p: { start: string; end?: string }, now: number) {
  if (Date.parse(p.start) > now) return "upcomingPeriod";
  return !p.end || Date.parse(p.end) > now ? "nowPeriod" : "pastPeriod";
}

/** 在独立发放入口按表单锁定起止和操作范围。跨页核对只传当前表单与团队，不复用旧勾选或预检凭据。 */
function GrantWindow({
  ops,
  focus: initial,
  openLedger,
  openPool,
}: {
  ops: Operations;
  focus?: { start: string; form: string; team: string };
  openLedger?: () => void;
  openPool?: () => void;
}) {
  const { data } = ops,
    { date, s: translate } = useStudioText(),
    now = data.observedAt;
  const forms = grantForms(ops);
  const [chosen, choose] = useState(initial?.form ?? "");
  const [fromCollection, setOrigin] = useState(!!initial);
  const selected = chosen ? forms.find((f) => f.id === chosen) : forms[0];
  const scoped = {
    ...ops,
    data: {
      ...data,
      rows: data.rows.filter((r) => r.form === selected?.id && r.linked),
      history: data.history.filter((d) => d.form === selected?.id),
    },
  };
  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-3">
        {forms.length ? (
          <div className="min-w-0 flex-1 space-y-2">
            <label className="grid gap-1.5 text-sm font-medium max-w-xl">
              {translate("byForm")}
              <MonthlySelect
                className="max-w-full truncate"
                value={selected?.id ?? ""}
                onChange={(e) => {
                  choose(e.target.value);
                  setOrigin(false);
                }}
              >
                {!selected && (
                  <option value="" disabled>
                    {translate("periodUnavailable")}
                  </option>
                )}
                {forms.map((f) => (
                  <option value={f.id} key={f.id}>
                    {translate(windowLabel(f, now))} · {f.title} · {f.month}
                  </option>
                ))}
              </MonthlySelect>
            </label>
            {selected && (
              <p className="text-xs text-muted-foreground tabular-nums">
                {translate("periodRange")} {date(selected.start)} — {date(selected.end)}
              </p>
            )}
          </div>
        ) : (
          <p className={hint}>{translate("noGrantForms")}</p>
        )}
        <div className="flex flex-wrap gap-2">
          {openPool && (
            <Button size="sm" variant="outline" onClick={openPool}>
              {translate("checkPool")}
            </Button>
          )}
          {openLedger && (
            <Button size="sm" variant="outline" onClick={openLedger}>
              {translate("ledger")}
            </Button>
          )}
        </div>
      </div>
      {selected && (
        <DispatchBoard
          key={selected.id}
          {...scoped}
          focus={{
            form: selected.id,
            team:
              fromCollection && initial && scoped.data.rows.some((r) => r.team === initial.team) ? initial.team : "",
          }}
        />
      )}
    </>
  );
}
