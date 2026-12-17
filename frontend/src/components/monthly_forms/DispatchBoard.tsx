"use client";
import { retainedHeight, poolRisks, deliveryProof } from "./dispatchChecks";
import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import type { MonthlyEntry, MonthlyForm } from "./types";
import { ClipboardCheck, RefreshCw, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MonthlySelect } from "./MonthlyControls";
import {
  useStudioText,
  covers,
  box,
  column,
  hint,
  tokensFor,
  rowOperation,
  type Operations,
  type Dispatch,
} from "./studio";

/** 颜色只是辅助，状态与阻断原因同时以本地化文本展示。 */
export function Status({ state }: { state: string }) {
  const { s: translate } = useStudioText();
  let tone = "bg-muted text-muted-foreground";
  if (["applied", "archived", "ready", "answered"].includes(state))
    tone = "bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200";
  if (["rejected", "blocked", "failed"].includes(state))
    tone = "bg-red-50 text-red-800 dark:bg-red-950 dark:text-red-200";
  if (["waiting", "pending", "warning"].includes(state))
    tone = "bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-200";
  return <span className={"inline-flex rounded-md px-2 py-1 text-xs font-semibold " + tone}>{translate(state)}</span>;
}
/** 供发放表使用的选项来源。已改选优先显示审批结果，截止前不把预设方案显示为本人选择。 */
export function grantSource(row: Dispatch) {
  if (row.granted && row.answered !== row.option) return "changeSource";
  if (row.source !== "unfilled") return row.source;
  if (row.state === "collecting") return "unanswered";
  return row.option ? row.source : "noChoice";
}

/** 单人补录时展示本人的原始回答。只认条目记录，不从当前默认方案反推，原始未作答也不等同于选了零额度。 */
export function originalChoice(entry?: MonthlyEntry, form?: MonthlyForm) {
  if (!entry || entry.source !== "supplement") return undefined;
  if (!entry.original_option) return entry.revision === 1 ? null : undefined;
  return form?.options.find((option) => option.id === entry.original_option);
}

/** 只比较原始答卷和补录方案。接收可见答卷、模板与新额度，无答卷、无金额或版本不明时不计算差额，避免把未填当成零。 */
export function answerDelta(entry: MonthlyEntry | undefined, form: MonthlyForm, amount: number) {
  const original = originalChoice(entry, form);
  if (!original || original.amount_usd == null) return null;
  return amount - original.amount_usd;
}

/** 将服务端阻断代码限定为有对应文案的原因，未识别值使用通用核查提示，防止显示内部字段。 */
export function issueReason(code?: string) {
  return code && ["review", "default", "period", "team", "member", "cycle_waiting", "empty"].includes(code)
    ? "why_" + code
    : "why_failure";
}

/** 仅对勾选的单条补录且有明细权限时读取原始选项与差额。读失败不猜原值，预检始终使用服务端行令牌。 */
function OriginalAnswer({ token, form, row }: { token: string; form: MonthlyForm; row: Dispatch }) {
  const { s: translate, money } = useStudioText();
  const list = useQuery({
    queryKey: ["monthly-entries", token, form.id, true],
    queryFn: () => monthlyAPI.entries(token, form.id),
    retry: false,
    refetchOnMount: "always",
  });
  const entry = list.data?.entries.find((e) => e.user_id === row.user && e.option_id === row.option);
  const before = originalChoice(entry, form);
  const delta = answerDelta(entry, form, row.amount);
  if (list.isFetching) return <span role="status">{translate("loading")}</span>;
  if (list.isError || before === undefined) return <span>{translate("priorMissing")}</span>;
  return (
    <span>
      {translate("firstChoice")} ·{" "}
      {before === null ? (
        translate("priorBlank")
      ) : (
        <>
          {before.label} {before.amount_usd != null && money(before.amount_usd)}
          {delta !== null && (
            <span className="ml-2 font-medium">
              {translate("answerDifference", { amount: (delta > 0 ? "+" : "") + money(delta) })}
            </span>
          )}
        </>
      )}
    </span>
  );
}

/** 计算当前预检分组，未填默认项要专人核对，失败单独重试，不随成功记录一起重放。 */
export function segment(r: Dispatch) {
  if (r.batch_review === "pending") return "pending";
  if (r.batch_review === "failed") return "blockedGroup";
  if (rowOperation(r) === "submitBatch") return "batchGroup";
  if (["ready", "waiting"].includes(r.state)) return r.confirm ? "eligible" : "cannotIssue";
  if (["blocked", "failed"].includes(r.state)) return "blockedGroup";
  if (r.state === "warning") return "warning";
  return r.state;
}
/** 按已筛选范围汇总方案和金额，实发为零也算成功，异常与重试不进入实发总额。 */
export function byBatch<T extends { state: string; amount: number }>(rows: T[]) {
  const paid = rows.filter((x) => x.state === "applied");
  return {
    n: paid.length,
    zero: paid.filter((x) => x.amount === 0).length,
    amount: paid.reduce((sum, x) => sum + x.amount, 0),
    failed: rows.filter((x) => x.state === "failed").length,
  };
}
/** 将本次范围按团队汇总。相同选项名而金额不同的行，分别列出，供额度管理员二次核对。 */
function TeamRollup({ rows, preview }: { rows: Dispatch[]; preview: boolean }) {
  const { s: translate, money } = useStudioText();
  const groups = new Map<string, Dispatch[]>();
  for (const r of rows) {
    if (!groups.has(r.team)) groups.set(r.team, []);
    groups.get(r.team)!.push(r);
  }
  if (!rows.length) return null;
  return (
    <div className="grid gap-2 sm:grid-cols-2">
      {Array.from(groups.entries()).map(([team, list]) => {
        const options = new Map<string, number>();
        for (const r of list) {
          const k = r.choice + " " + money(r.amount);
          options.set(k, (options.get(k) ?? 0) + 1);
        }
        return (
          <div key={team} className="rounded-xl border bg-card px-3 py-2">
            <b className="font-medium">
              {preview
                ? translate("planSubtotal", {
                    team: list[0].team_name,
                    n: list.length,
                    amount: money(list.reduce((a, r) => a + r.amount, 0)),
                  })
                : list[0].team_name}
            </b>
            <div className="mt-1 text-xs leading-5 text-muted-foreground">
              {preview
                ? Array.from(options.entries())
                    .map(([choice, n]) => translate("planCalc", { choice, n }))
                    .join("  +  ")
                : translate("byTeam", {
                    ok: list.filter((r) => segment(r) === "eligible").length,
                    warn: list.filter((r) => segment(r) === "warning").length,
                    block: list.filter((r) => segment(r) === "blockedGroup").length,
                  })}
            </div>
          </div>
        );
      })}
    </div>
  );
}
/** 复核与发放使用相同快照，但分开授权和提交。改变筛选后清空勾选，避免操作已隐藏的人员。 */
export function DispatchBoard({
  org,
  accessToken,
  forms: formList,
  data,
  send,
  refresh,
  focus,
}: Operations & { focus?: { form: string; team: string } }) {
  const { s: translate, money, date } = useStudioText();
  const [team, setTeam] = useState(focus?.team ?? ""),
    [filter, setFilter] = useState(""),
    [search, setSearch] = useState(""),
    [picked, setPicked] = useState<string[]>([]),
    [reason, setReason] = useState(""),
    [preview, setPreview] = useState(""),
    [page, setPage] = useState(0);
  const board = useRef<HTMLElement>(null);
  const [visibleHeight, holdHeight] = useState(0);
  const [formId, setFormId] = useState(focus?.form ?? ""),
    [detail, setDetail] = useState("");
  const all = data.rows.filter((r) => r.linked && (r.confirm || r.verify));
  const start = all[0]?.start;
  const inPeriod = all;
  const teams = new Map(inPeriod.map((r) => [r.team, r.team_name]));
  const forms = new Map(inPeriod.map((r) => [r.form, r.title]));
  const details = new Set(inPeriod.map((r) => r.detail).filter(Boolean));
  const scoped = inPeriod.filter(
    (r) =>
      (!formId || r.form === formId) &&
      (!detail || detail === r.detail) &&
      (!team || team === r.team) &&
      (r.name + " " + r.title + " " + r.team_name).toLowerCase().includes(search.trim().toLowerCase()),
  );
  // 同一表单含多种金额时允许按选项独立核对，其他表单即使选项同名也不能混入。
  const [choice, setChoice] = useState("");
  const options = new Map(
    inPeriod.filter((row) => row.form === formId && row.option).map((row) => [row.option, row.choice]),
  );
  const byChoice = scoped.filter((r) => !choice || r.option === choice);
  const rows = byChoice.filter((r) => !filter || filter === segment(r));
  const eligible = rows.filter((r) => rowOperation(r));
  const operation = rowOperation(eligible.find((r) => picked.includes(r.token)) ?? eligible[0] ?? ({} as Dispatch));
  const reference = eligible.find((r) => picked.includes(r.token)) ?? eligible[0];
  const available = eligible.filter(
    (r) =>
      rowOperation(r) === operation &&
      (operation !== "submitBatch" || (r.form === reference?.form && r.team === reference?.team)),
  );
  const needsCheck = operation === "confirm" || operation === "submitBatch";
  const tokens = tokensFor(available, picked, operation);
  const selectedTokens = new Set(tokens);
  const selection = available.filter((r) => selectedTokens.has(r.token));
  const risks = poolRisks(selection, [...(data.pool_options ?? []), ...(data.pools ?? [])], formList);
  const single = selection.length === 1 ? selection[0] : undefined;
  const originalForm =
    single?.source === "supplement" && covers(org, "entry.read", single.team)
      ? formList.find((f) => f.id === single.form)
      : undefined;
  const observedAt = data.observedAt;
  const due = Date.parse(start) <= observedAt;
  const key = tokens.length ? JSON.stringify([operation, tokens, reason, due]) : "";
  const ready = key !== "" && preview === key;
  const total = selection.reduce((v, r) => v + r.amount, 0);
  let timing = "futureIssue";
  if (due) {
    timing = "lateIssue";
    if (operation === "submitBatch") timing = "lateReview";
    if (operation === "retry") timing = "lateRetry";
  }
  const [expires, setExpires] = useState(0);
  // 只要跨过生效时刻或预检有效期，就必须重新看到新的风险提示。后台仍独立校验回执及行版本。
  useEffect(() => {
    if (!preview || !expires) return;
    const cutoff = due ? expires : Math.min(expires, Date.parse(start));
    const timer = setTimeout(
      () => {
        setPreview("");
        void refresh();
      },
      Math.max(0, cutoff - new Date().getTime()),
    );
    return () => clearTimeout(timer);
  }, [preview, expires, due, start, refresh]);
  const waiting = byChoice.filter(
    (r) => r.state === "waiting" || (r.linked && r.state === "warning" && Date.parse(r.start) <= observedAt),
  ).length;
  const lookup = new Map(byChoice.map((r) => [r.form + ":" + r.user, r]));
  const history = data.history.filter((d) => {
    const r = lookup.get(d.form + ":" + d.user);
    return Boolean(r);
  });
  const batches = new Map<string, typeof history>();
  for (const h of history) {
    if (!batches.has(h.batch)) batches.set(h.batch, []);
    batches.get(h.batch)!.push(h);
  }
  /** 更换表单时清除不兼容的团队与选项；所有范围变化都作废勾选和回执。 */
  function filterScope(field: "Team" | "FormId" | "Choice", value: string) {
    if (field === "FormId") {
      setFormId(value);
      setChoice("");
      setDetail("");
      setTeam("");
    }
    if (field === "Team") setTeam(value);
    if (field === "Choice") setChoice(value);
    holdHeight(0);
    setFilter("");
    reset();
  }
  /** 用户点击状态筛选时按当前可视区域保留最小高度，同时清空此前选择和过期的预检回执。回到全部后恢复自然高度。 */
  function changeSegment(key: string) {
    holdHeight(retainedHeight(key, board.current?.getBoundingClientRect(), window.innerHeight));
    setFilter(key);
    reset();
  }
  const pageNow = Math.min(page, Math.max(0, Math.ceil(rows.length / 25) - 1));
  /** 重置仅影响本次操作的 UI 状态，服务端原有确认保留。 */
  function reset() {
    setPicked([]);
    setReason("");
    setPreview("");
    setExpires(0);
    setPage(0);
  }
  /** 明确分两步复核权限和预算；任何一个人员的版本变化均使之前的预检失效。 */
  async function commit(action: string) {
    if (!tokens.length || !reason.trim()) return;
    const requestedAt = new Date().getTime();
    if (action === "confirm" || action === "submitBatch") {
      if (!ready || requestedAt >= expires || (!due && requestedAt >= Date.parse(start))) {
        setPreview("");
        void refresh();
        return;
      }
    }
    const request =
      action === "submitBatch"
        ? { action: "submit", kind: "batch", form: reference.form, team: reference.team, tokens, reason }
        : { action, tokens, reason };
    if (await send(request)) {
      if (action === "preflight") {
        setPreview(key);
        setExpires(requestedAt + 15 * 60 * 1000);
      } else {
        reset();
        setReason("");
      }
    } else setPreview("");
  }
  return (
    <section ref={board} className={box} style={visibleHeight ? { minHeight: visibleHeight } : undefined}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-base font-semibold">
          <ClipboardCheck size={19} className="text-primary" />
          {translate("board")}
        </h3>
        <Button
          variant="outline"
          size="sm"
          onClick={() => {
            reset();
            void refresh();
          }}
        >
          <RefreshCw size={14} />
          {translate("refresh")}
        </Button>
      </div>
      {!!all.length && (
        <p className={hint}>{translate(all.every((r) => r.state === "collecting") ? "collectFirst" : "boardTip")}</p>
      )}
      {waiting > 0 && (
        <p role="status" className="rounded-lg bg-amber-50 p-3 text-amber-900 dark:bg-amber-950 dark:text-amber-200">
          {translate("reminder", { n: waiting })}
        </p>
      )}
      {!all.length ? (
        <p className="rounded-lg bg-muted/50 py-5 text-center text-muted-foreground">{translate("emptyRows")}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-3">
            <label className={column}>
              {translate("team")}
              <MonthlySelect value={team} onChange={(e) => filterScope("Team", e.target.value)}>
                <option value="">{translate("allTeams")}</option>
                {Array.from(teams.entries()).map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </MonthlySelect>
            </label>
            {forms.size > 0 && (
              <label className={column}>
                {translate("byForm")}
                <MonthlySelect value={formId} onChange={(e) => filterScope("FormId", e.target.value)}>
                  <option value="">{translate("allForms")}</option>
                  {Array.from(forms.entries()).map(([id, name]) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </MonthlySelect>
              </label>
            )}
            {formId && options.size > 0 && (
              <label className={column}>
                {translate("optionScope")}
                <MonthlySelect value={choice} onChange={(e) => filterScope("Choice", e.target.value)}>
                  <option value="">{translate("allOptions")}</option>
                  {Array.from(options).map(([id, label]) => (
                    <option key={id} value={id}>
                      {label}
                    </option>
                  ))}
                </MonthlySelect>
              </label>
            )}
            {(details.size > 0 || detail) && (
              <label className={column}>
                {translate("byDetail")}
                <MonthlySelect
                  value={detail}
                  onChange={(e) => {
                    setDetail(e.target.value);
                    reset();
                  }}
                >
                  <option value="">{translate("allDetails")}</option>
                  {Array.from(details).map((k) => (
                    <option key={k} value={k}>
                      {translate(
                        "why_" +
                          (["review", "default", "period", "team", "member", "cycle_waiting", "empty"].includes(k)
                            ? k
                            : "failure"),
                      )}
                    </option>
                  ))}
                </MonthlySelect>
              </label>
            )}
            <label className="relative min-w-40 flex-1">
              <Search size={15} className="absolute left-3 top-3 text-muted-foreground" />
              <Input
                className="h-10 pl-9"
                type="search"
                value={search}
                placeholder={translate("search")}
                aria-label={translate("search")}
                onChange={(e) => {
                  reset();
                  setSearch(e.target.value);
                }}
              />
            </label>
          </div>
          <div className="flex flex-wrap gap-2">
            {Array.from(new Set(["", ...byChoice.map(segment), filter])).map((k) => (
              <button
                type="button"
                key={k}
                aria-pressed={k === filter}
                onClick={() => changeSegment(k)}
                className="inline-flex min-w-24 justify-between items-center gap-2 rounded-lg border px-3 py-2 text-left transition-colors hover:bg-muted/40 aria-pressed:border-primary/50 aria-pressed:bg-primary/5"
              >
                <span className="text-xs text-muted-foreground">{translate(k || "total")}</span>
                <b className="text-base tabular-nums">{byChoice.filter((r) => !k || segment(r) === k).length}</b>
              </button>
            ))}
          </div>

          {!rows.length ? (
            <p className={hint}>{translate("emptySearch")}</p>
          ) : (
            <div className="@container/grants overflow-hidden rounded-xl border">
              <table className="w-full table-fixed text-left text-sm [overflow-wrap:anywhere] @max-xl/grants:block">
                <thead className="@max-xl/grants:sr-only bg-muted/40 text-xs text-muted-foreground">
                  <tr>
                    {byChoice.some((r) => rowOperation(r)) && (
                      <th className="w-10 p-3">
                        <input
                          type="checkbox"
                          disabled={!available.length}
                          aria-label={translate("pickAll")}
                          checked={available.length > 0 && available.every((r) => tokens.includes(r.token))}
                          onChange={(e) => {
                            setPreview("");
                            setPicked(e.target.checked ? available.slice(0, 1000).map((r) => r.token) : []);
                          }}
                        />
                      </th>
                    )}
                    {["person", "choice", "source", "state"].map((k) => (
                      <th
                        key={k}
                        className="px-2 py-3 text-left font-medium"
                        style={{
                          width: ({ person: "32%", choice: "26%", source: "16%" } as Record<string, string>)[k],
                        }}
                      >
                        {translate(k)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y @max-xl/grants:block">
                  {rows.slice(pageNow * 25, pageNow * 25 + 25).map((r) => (
                    <tr
                      key={r.token}
                      className="hover:bg-muted/20 @max-xl/grants:grid @max-xl/grants:grid-cols-2 @max-xl/grants:items-center @max-xl/grants:gap-2 @max-xl/grants:p-3 @max-xl/grants:[&>td]:p-0"
                    >
                      {byChoice.some((r) => rowOperation(r)) && (
                        <td className="p-3">
                          {rowOperation(r) && (
                            <input
                              type="checkbox"
                              aria-label={translate("pick", { person: r.name })}
                              disabled={
                                (tokens.length > 0 && !available.includes(r)) ||
                                (tokens.length >= 1000 && !tokens.includes(r.token))
                              }
                              checked={tokens.includes(r.token)}
                              onChange={(e) => {
                                setPreview("");
                                setPicked(
                                  e.target.checked ? [...tokens, r.token] : tokens.filter((k) => k !== r.token),
                                );
                              }}
                            />
                          )}
                        </td>
                      )}
                      <td className="px-2 py-3">
                        <b className="font-medium">{r.name}</b>
                        <div className="mt-1 text-xs text-muted-foreground">
                          {r.team_name} · {r.title}
                        </div>
                      </td>
                      <td className="p-2">
                        {r.state === "collecting" && r.source === "unfilled" ? translate("noReply") : r.choice || "—"}
                        {r.linked && r.option && !(r.state === "collecting" && r.source === "unfilled") && (
                          <p className="font-semibold tabular-nums">
                            {!r.granted && ["ready", "waiting", "warning"].includes(r.state)
                              ? translate("plannedAmount", { amount: money(r.amount) })
                              : money(r.amount)}
                          </p>
                        )}
                        {r.limit != null && r.limit !== r.amount && (
                          <p className="text-xs text-muted-foreground">
                            {translate("inclAdjustments", { n: money(r.limit) })}
                          </p>
                        )}
                      </td>
                      <td className="p-2">{translate(grantSource(r))}</td>
                      <td className="p-2">
                        <Status state={r.batch_review === "pending" ? "pending" : r.state} />
                        {r.batch_review && r.batch_review !== "pending" && r.state !== "scheduled" && (
                          <p className="mt-1 text-xs text-primary">{translate(r.batch_review)}</p>
                        )}
                        {r.detail && (
                          <p className="mt-1 text-xs text-muted-foreground">{translate(issueReason(r.detail))}</p>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {rows.length > 25 && (
            <div className="flex items-center justify-end gap-2">
              <Button variant="outline" size="sm" disabled={!pageNow} onClick={() => setPage(pageNow - 1)}>
                {translate("back")}
              </Button>
              {pageNow + 1} / {Math.ceil(rows.length / 25)}
              <Button
                variant="outline"
                size="sm"
                disabled={(pageNow + 1) * 25 >= rows.length}
                onClick={() => setPage(pageNow + 1)}
              >
                {translate("next")}
              </Button>
            </div>
          )}
          {tokens.length > 0 && (
            <div className="space-y-2 rounded-xl bg-muted/40 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <b>{translate("selected", { n: tokens.length })}</b>
                {operation && available.length > 1 && (
                  <span>
                    {translate("selectHint", { op: translate(operation === "confirm" ? "preflight" : operation) })}
                  </span>
                )}
              </div>
              {(needsCheck || operation === "retry") && (
                <section aria-label={translate("impact")} className="min-w-0 space-y-3 rounded-xl border bg-card p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1 break-words">
                      <h4 className="font-semibold">
                        {single ? single.name + " · " + translate(grantSource(single)) : translate("impact")}
                      </h4>
                      <p className="text-xs text-muted-foreground">
                        {org.name} · {Array.from(new Set(selection.map((r) => r.title))).join(" / ")}
                      </p>
                    </div>
                    <div>
                      <p className="text-lg font-semibold tabular-nums text-primary">
                        {translate("plannedAmount", { amount: money(total) })}
                      </p>
                      <p className="text-xs text-muted-foreground">{translate("unissuedPlan")}</p>
                    </div>
                  </div>
                  {single && (
                    <div className="flex flex-wrap items-center gap-2 break-words text-sm">
                      {originalForm ? (
                        <OriginalAnswer token={accessToken} form={originalForm} row={single} />
                      ) : (
                        <span className="text-muted-foreground">
                          {translate(single.source === "supplement" ? "priorMissing" : "notIssuedYet")}
                        </span>
                      )}
                      <span aria-hidden>→</span>
                      <strong>
                        {single.choice} · {money(single.amount)}
                      </strong>
                    </div>
                  )}
                  {risks.map((x, i) => (
                    <p
                      key={i}
                      role="alert"
                      className="rounded-lg bg-amber-500/10 px-3 py-2 text-sm text-amber-900 dark:text-amber-200"
                    >
                      {translate("shortfall", {
                        team: x.name,
                        amount: money(x.cost),
                        gap: money(x.cost - x.available),
                      })}
                    </p>
                  ))}
                  {!single && (
                    <>
                      <TeamRollup rows={selection} preview={ready} />
                      <details>
                        <summary className="cursor-pointer text-sm text-primary">
                          {translate("impactRows", { n: selection.length })}
                        </summary>
                        <ul className="mt-2 max-h-56 divide-y overflow-y-auto">
                          {selection.map((r) => (
                            <li key={r.token} className="flex flex-wrap justify-between gap-1 py-2 text-sm">
                              <span>
                                {r.name} · {r.team_name} · {translate(grantSource(r))}
                              </span>
                              <span className="tabular-nums">
                                {translate("notIssuedYet")} → {r.choice} · {money(r.amount)}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </details>
                    </>
                  )}
                  <p
                    className={
                      due
                        ? "rounded-lg bg-amber-500/10 p-3 text-sm font-medium text-amber-900 dark:text-amber-200"
                        : "text-sm text-muted-foreground"
                    }
                  >
                    {translate(timing, { date: date(start) })}
                  </p>
                  {ready && (
                    <p role="status" className="text-sm font-medium text-emerald-700 dark:text-emerald-400">
                      {translate(operation === "submitBatch" ? "passedReview" : "passed", {
                        n: tokens.length,
                        amount: money(total),
                      })}
                    </p>
                  )}
                </section>
              )}
              {expires > 0 && !ready && needsCheck && (
                <p role="status" className="text-sm text-amber-800 dark:text-amber-300">
                  {translate("checkAgain")}
                </p>
              )}
              <div className="flex flex-wrap items-end gap-2">
                <label className={column + " flex-1 basis-48"}>
                  {translate("reason")}
                  <Input
                    maxLength={1000}
                    value={reason}
                    onChange={(e) => {
                      setReason(e.target.value);
                      setPreview("");
                    }}
                  />
                </label>
                {needsCheck && (
                  <Button
                    variant={ready ? "outline" : "default"}
                    disabled={!tokens.length || !reason.trim()}
                    onClick={() => commit("preflight")}
                  >
                    {translate("preflight")}
                  </Button>
                )}
                {(!needsCheck || ready) && (
                  <Button
                    disabled={!tokens.length || !reason.trim() || (needsCheck && !ready)}
                    onClick={() => commit(operation)}
                  >
                    {translate(operation || "verify")}
                  </Button>
                )}
              </div>
              {operation === "submitBatch" && <p className={hint}>{translate("batchExplanation")}</p>}
            </div>
          )}
          {history.length > 0 && (
            <details className="rounded-xl border bg-muted/15 p-3">
              <summary className="cursor-pointer font-semibold">
                {translate("history")} · {batches.size}
              </summary>
              <div className="mt-3 max-h-96 space-y-2 overflow-auto">
                {Array.from(batches.entries()).map(([id, records]) => {
                  const totals = byBatch(records);
                  const recovered = records.filter(
                    (r) => r.state === "failed" && lookup.get(r.form + ":" + r.user)?.state === "applied",
                  ).length;
                  const batchTeams = Array.from(
                    new Set(records.map((d) => lookup.get(d.form + ":" + d.user)?.team_name).filter(Boolean)),
                  );
                  return (
                    <details key={id} className="rounded-lg border bg-card p-3">
                      <summary className="cursor-pointer text-sm">
                        <span className="ml-1 font-semibold">{batchTeams.join(" · ")}</span>
                        <span className="ml-2 text-xs text-muted-foreground">{date(records[0].updated_at)}</span>
                        <span className="ml-2 text-xs text-muted-foreground">
                          {translate("byBatch", { id: id.slice(0, 8), n: records.length })}
                        </span>
                        <span className="mt-1 flex flex-wrap gap-2 pl-5 text-xs font-medium">
                          {totals.n > 0 &&
                            translate(totals.zero ? "paidSummary" : "paidNonzero", {
                              n: totals.n,
                              zero: totals.zero,
                              amount: money(totals.amount),
                            })}
                          {totals.failed > recovered && (
                            <span className="mr-2 text-destructive">
                              {translate("failedSummary", { n: totals.failed - recovered })}
                            </span>
                          )}
                          {recovered > 0 && (
                            <span className="text-emerald-700 dark:text-emerald-400">
                              {translate("recoveredCount", { n: recovered })}
                            </span>
                          )}
                          {records.length > totals.n + totals.failed &&
                            translate("remainingBatch", { n: records.length - totals.n - totals.failed })}
                        </span>
                      </summary>
                      <div className="mt-3 divide-y border-t">
                        {records.map((d) => {
                          const row = lookup.get(d.form + ":" + d.user);
                          const resolved = d.state === "failed" && row?.state === "applied";
                          const later = resolved ? deliveryProof(d, history) : undefined;
                          return (
                            <div
                              key={d.batch + d.user}
                              className="grid items-center gap-2 py-2 sm:grid-cols-[1fr_1fr_1fr]"
                            >
                              <span className="break-words font-medium">
                                {row?.name} · {money(d.amount)}
                              </span>
                              <div>
                                {resolved ? (
                                  <div className="space-y-1">
                                    <span className="font-medium text-emerald-700 dark:text-emerald-400">
                                      {translate("reissued")}
                                    </span>
                                    {later && (
                                      <p className="text-xs text-muted-foreground">
                                        {translate("recoveryBatch", {
                                          id: later.batch.slice(0, 8),
                                          date: date(later.updated_at),
                                          actor:
                                            org.members?.find((m) => m.id === later.actor)?.name ||
                                            later.actor.slice(0, 8),
                                        })}{" "}
                                        · {later.reason}
                                      </p>
                                    )}
                                    <details className="text-xs text-muted-foreground">
                                      <summary className="cursor-pointer">{translate("oldFailure")}</summary>
                                      {translate(issueReason(d.detail))}
                                    </details>
                                  </div>
                                ) : (
                                  <>
                                    <Status state={d.state} />
                                    {d.state === "failed" && (
                                      <p className="mt-1 text-xs text-destructive">
                                        {translate(issueReason(d.detail))}
                                      </p>
                                    )}
                                  </>
                                )}
                              </div>
                              <div className="break-words text-xs">
                                <p>{d.reason}</p>
                                <p className="mt-1 text-muted-foreground">
                                  {org.members?.find((m) => m.id === d.actor)?.name || d.actor.slice(0, 8)} ·{" "}
                                  {date(d.updated_at)}
                                </p>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </details>
                  );
                })}
              </div>
            </details>
          )}
        </>
      )}
    </section>
  );
}
