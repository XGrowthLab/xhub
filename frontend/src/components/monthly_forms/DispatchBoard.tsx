"use client";
import { useState } from "react";
import { ClipboardCheck, RefreshCw, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MonthlySelect } from "./MonthlyControls";
import { useStudioText, box, column, hint, tokensFor, rowOperation, type Operations, type Dispatch } from "./studio";
import type { MonthlyForm } from "./types";

/** 颜色只是辅助，状态与阻断原因同时以本地化文本展示。 */
export function Status({ state }: { state: string }) {
  const { s } = useStudioText();
  let tone = "bg-muted text-muted-foreground";
  if (["applied", "archived", "ready", "answered"].includes(state))
    tone = "bg-emerald-50 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200";
  if (["rejected", "blocked", "failed"].includes(state))
    tone = "bg-red-50 text-red-800 dark:bg-red-950 dark:text-red-200";
  if (["waiting", "pending", "warning"].includes(state))
    tone = "bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-200";
  return <span className={"inline-flex rounded-md px-2 py-1 text-xs font-semibold " + tone}>{s(state)}</span>;
}
/** 计算当前预检分组，未填默认项要专人核对，失败单独重试，不随成功记录一起重放。 */
export function segment(r: Dispatch) {
  if (["ready", "waiting"].includes(r.state)) return "eligible";
  if (["blocked", "failed"].includes(r.state)) return "blockedGroup";
  if (r.state === "warning") return "warning";
  return "processed";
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
  const { s, money } = useStudioText();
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
                ? s("planSubtotal", {
                    team: list[0].team_name,
                    n: list.length,
                    amount: money(list.reduce((a, r) => a + r.amount, 0)),
                  })
                : list[0].team_name}
            </b>
            <div className="mt-1 text-xs leading-5 text-muted-foreground">
              {preview
                ? Array.from(options.entries())
                    .map(([choice, n]) => s("planCalc", { choice, n }))
                    .join("  +  ")
                : s("byTeam", {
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
export function DispatchBoard({ org, data, send, refresh, form }: Operations & { form?: MonthlyForm }) {
  const { s, money, date } = useStudioText();
  const [team, setTeam] = useState(""),
    [period, setPeriod] = useState(""),
    [filter, setFilter] = useState(""),
    [search, setSearch] = useState(""),
    [picked, setPicked] = useState<string[]>([]),
    [reason, setReason] = useState(""),
    [preview, setPreview] = useState(""),
    [page, setPage] = useState(0);
  const [formId, setFormId] = useState(""),
    [detail, setDetail] = useState("");
  const all = data.rows.filter((r) => (form ? r.form === form.id && r.verify : r.linked && (r.confirm || r.verify)));
  const starts = Array.from(new Set(all.map((r) => r.start)))
    .sort()
    .reverse();
  const start = starts.includes(period)
    ? period
    : starts.find((x) => all.some((r) => r.start === x && (rowOperation(r) || r.state === "blocked"))) ?? starts[0];
  const inPeriod = all.filter((r) => r.start === start);
  const teams = new Map(inPeriod.map((r) => [r.team, r.team_name]));
  const forms = new Map(inPeriod.map((r) => [r.form, r.title]));
  const details = new Set(inPeriod.map((r) => r.detail).filter(Boolean));
  const scoped = inPeriod.filter(
    (r) =>
      (!formId || r.form === formId) &&
      (!detail || detail === r.detail) &&
      (!team || team === r.team) &&
      (r.name + " " + r.title + " " + r.team_name).toLowerCase().includes(search.toLowerCase()),
  );
  const rows = scoped.filter((r) => !filter || filter === segment(r));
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
  const key = tokens.length ? JSON.stringify([tokens, reason]) : "";
  const ready = key !== "" && preview === key;
  const observedAt = data.observedAt;
  const waiting = all.filter(
    (r) => r.state === "waiting" || (r.linked && r.state === "warning" && Date.parse(r.start) <= observedAt),
  ).length;
  const lookup = new Map(all.map((r) => [r.form + ":" + r.user, r]));
  const history = data.history.filter((d) => {
    const r = lookup.get(d.form + ":" + d.user);
    return r && scoped.includes(r);
  });
  const batches = new Map<string, typeof history>();
  for (const h of history) {
    if (!batches.has(h.batch)) batches.set(h.batch, []);
    batches.get(h.batch)!.push(h);
  }
  const pageNow = Math.min(page, Math.max(0, Math.ceil(rows.length / 25) - 1));
  /** 切换周期时清空旧筛选和预检，禁止沿用其他周期的批次。 */
  function choosePeriod(value: string) {
    setPeriod(value);
    setTeam("");
    setDetail("");
    setFormId("");
    reset();
  }
  /** 重置仅影响本次操作的 UI 状态，服务端原有确认保留。 */
  function reset() {
    setPicked([]);
    setPreview("");
    setPage(0);
  }
  /** 明确分两步复核权限和预算；任何一个人员的版本变化均使之前的预检失效。 */
  async function commit(action: string) {
    if (!tokens.length || !reason.trim()) return;
    const request =
      action === "submitBatch"
        ? { action: "submit", kind: "batch", form: reference.form, team: reference.team, tokens, reason }
        : { action, tokens, reason };
    if (await send(request)) {
      if (action === "preflight") setPreview(key);
      else {
        reset();
        setReason("");
      }
    } else setPreview("");
  }
  return (
    <section className={box}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-base font-semibold">
          <ClipboardCheck size={19} className="text-primary" />
          {s(form ? "check" : "board")}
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
          {s("refresh")}
        </Button>
      </div>
      <p className={hint}>{s(form && !form.linked ? "archiveTip" : "boardTip")}</p>
      {waiting > 0 && (
        <p role="status" className="rounded-lg bg-amber-50 p-3 text-amber-900 dark:bg-amber-950 dark:text-amber-200">
          {s("reminder", { n: waiting })}
        </p>
      )}
      {!all.length ? (
        <p className="rounded-lg bg-muted/50 py-5 text-center text-muted-foreground">{s("emptyRows")}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-3">
            {!form && (
              <label className={column}>
                {s("period")}
                <MonthlySelect value={start} onChange={(e) => choosePeriod(e.target.value)}>
                  {starts.map((k) => (
                    <option key={k} value={k}>
                      {date(k)}
                    </option>
                  ))}
                </MonthlySelect>
              </label>
            )}
            <label className={column}>
              {s("team")}
              <MonthlySelect
                value={team}
                onChange={(e) => {
                  setTeam(e.target.value);
                  reset();
                }}
              >
                <option value="">{s("allTeams")}</option>
                {Array.from(teams.entries()).map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </MonthlySelect>
            </label>
            {!form && (
              <label className={column}>
                {s("byForm")}
                <MonthlySelect
                  value={formId}
                  onChange={(e) => {
                    setFormId(e.target.value);
                    reset();
                  }}
                >
                  <option value="">{s("allForms")}</option>
                  {Array.from(forms.entries()).map(([id, name]) => (
                    <option key={id} value={id}>
                      {name}
                    </option>
                  ))}
                </MonthlySelect>
              </label>
            )}
            {(details.size > 0 || detail) && (
              <label className={column}>
                {s("byDetail")}
                <MonthlySelect
                  value={detail}
                  onChange={(e) => {
                    setDetail(e.target.value);
                    reset();
                  }}
                >
                  <option value="">{s("allDetails")}</option>
                  {Array.from(details).map((k) => (
                    <option key={k} value={k}>
                      {s(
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
                placeholder={s("search")}
                aria-label={s("search")}
                onChange={(e) => {
                  reset();
                  setSearch(e.target.value);
                }}
              />
            </label>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
            {["", "eligible", "warning", "blockedGroup", "processed"].map((k) => (
              <button
                type="button"
                key={k}
                aria-pressed={k === filter}
                onClick={() => {
                  setFilter(k);
                  reset();
                }}
                className="rounded-xl border p-3 text-left transition hover:bg-muted/40 aria-pressed:border-primary/50 aria-pressed:bg-primary/5"
              >
                <span className="text-xs text-muted-foreground">{s(k || "total")}</span>
                <b className="mt-1 block text-xl tabular-nums">{scoped.filter((r) => !k || segment(r) === k).length}</b>
              </button>
            ))}
          </div>
          {!form && teams.size > 1 && <TeamRollup rows={scoped} preview={false} />}
          {!rows.length ? (
            <p className={hint}>{s("emptySearch")}</p>
          ) : (
            <div className="overflow-x-auto rounded-xl border">
              <table className="w-full min-w-[580px] text-left text-sm">
                <thead className="bg-muted/40 text-xs text-muted-foreground">
                  <tr>
                    <th className="w-10 p-3">
                      <input
                        type="checkbox"
                        disabled={!available.length}
                        aria-label={s("pickAll")}
                        checked={available.length > 0 && available.every((r) => tokens.includes(r.token))}
                        onChange={(e) => {
                          setPreview("");
                          setPicked(e.target.checked ? available.slice(0, 1000).map((r) => r.token) : []);
                        }}
                      />
                    </th>
                    {["person", "choice", "source", "state"].map((k) => (
                      <th key={k} className="px-2 py-3 font-medium">
                        {s(k)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {rows.slice(pageNow * 25, pageNow * 25 + 25).map((r) => (
                    <tr key={r.token} className="hover:bg-muted/20">
                      <td className="p-3">
                        <input
                          type="checkbox"
                          aria-label={s("pick", { person: r.name })}
                          disabled={!rowOperation(r) || (tokens.length > 0 && !available.includes(r))}
                          checked={tokens.includes(r.token)}
                          onChange={(e) => {
                            setPreview("");
                            setPicked(e.target.checked ? [...tokens, r.token] : tokens.filter((k) => k !== r.token));
                          }}
                        />
                      </td>
                      <td className="px-2 py-3">
                        <b className="font-medium">{r.name}</b>
                        <div className="mt-1 text-xs text-muted-foreground">
                          {r.team_name} · {r.title}
                        </div>
                      </td>
                      <td className="p-2">
                        {r.choice || "—"}
                        {r.linked && r.option && <p className="font-semibold tabular-nums">{money(r.amount)}</p>}
                      </td>
                      <td className="p-2">{s(r.source === "unfilled" && !r.option ? "noChoice" : r.source)}</td>
                      <td className="p-2">
                        <Status state={r.state} />
                        {r.batch_review && <p className="mt-1 text-xs text-primary">{s(r.batch_review)}</p>}
                        {r.detail && (
                          <p className="mt-1 text-xs text-muted-foreground">
                            {s(
                              "why_" +
                                (["review", "default", "period", "team", "member", "cycle_waiting", "empty"].includes(
                                  r.detail,
                                )
                                  ? r.detail
                                  : "failure"),
                            )}
                          </p>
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
                {s("back")}
              </Button>
              {pageNow + 1} / {Math.ceil(rows.length / 25)}
              <Button
                variant="outline"
                size="sm"
                disabled={(pageNow + 1) * 25 >= rows.length}
                onClick={() => setPage(pageNow + 1)}
              >
                {s("next")}
              </Button>
            </div>
          )}
          {!!eligible.length && (
            <div className="space-y-2 rounded-xl bg-muted/40 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <b>{s("selected", { n: tokens.length })}</b>
                {operation && <span>{s("selectHint", { op: s(operation) })}</span>}
              </div>
              <div className="flex flex-wrap items-end gap-2">
                <label className={column + " flex-1 basis-48"}>
                  {s("reason")}
                  <Input maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} />
                </label>
                {needsCheck && (
                  <Button
                    variant="outline"
                    disabled={!tokens.length || !reason.trim()}
                    onClick={() => commit("preflight")}
                  >
                    {s("preflight")}
                  </Button>
                )}
                <Button
                  disabled={!tokens.length || !reason.trim() || (needsCheck && !ready)}
                  onClick={() => commit(operation)}
                >
                  {s(operation || "verify")}
                </Button>
              </div>
              {operation === "submitBatch" && <p className={hint}>{s("batchExplanation")}</p>}
              {ready && <TeamRollup rows={rows.filter((r) => tokens.includes(r.token))} preview />}
              {ready && (
                <p className="text-sm font-medium text-emerald-700 dark:text-emerald-400">
                  {s("passed", {
                    n: tokens.length,
                    amount: money(rows.filter((r) => tokens.includes(r.token)).reduce((v, r) => v + r.amount, 0)),
                    date: date(start),
                  })}
                </p>
              )}
            </div>
          )}
          {form &&
            !form.linked &&
            Array.from(teams.keys()).map(
              (id) =>
                scoped.some((r) => r.team === id && r.approval && r.state === "warning") && (
                  <div key={id} className="flex flex-wrap items-end gap-3">
                    <label className={column}>
                      {teams.get(id)} · {s("reason")}
                      <Input value={reason} onChange={(e) => setReason(e.target.value)} />
                    </label>
                    <Button
                      disabled={!reason.trim()}
                      onClick={() => send({ action: "submit", kind: "archive", form: form.id, team: id, reason })}
                    >
                      {s("archive")}
                    </Button>
                  </div>
                ),
            )}
          {history.length > 0 && (
            <details>
              <summary className="cursor-pointer font-medium">
                {s("history")} · {batches.size}
              </summary>
              <div className="mt-2 max-h-96 divide-y overflow-auto">
                {Array.from(batches.entries()).map(([id, records]) => {
                  const totals = byBatch(records);
                  return (
                    <details key={id} className="py-2">
                      <summary className="cursor-pointer font-medium">
                        {s("byBatch", { id: id.slice(0, 8), n: records.length })}
                        <span className="ml-3 text-xs font-normal text-muted-foreground">
                          {s("batchResult", { ...totals, amount: money(totals.amount) })}
                        </span>
                      </summary>
                      {records.map((d) => (
                        <div key={d.batch + d.user} className="flex flex-wrap items-center justify-between gap-2 py-2">
                          <code>{d.batch.slice(0, 8)}</code>
                          <span>
                            {lookup.get(d.form + ":" + d.user)?.name} · {money(d.amount)}
                          </span>
                          <Status state={d.state} />
                          <span className="break-all">{d.reason}</span>
                          <span className="text-xs text-muted-foreground">
                            {org.members?.find((m) => m.id === d.actor)?.name || d.actor.slice(0, 8)} ·{" "}
                            {date(d.updated_at)}
                          </span>
                        </div>
                      ))}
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
