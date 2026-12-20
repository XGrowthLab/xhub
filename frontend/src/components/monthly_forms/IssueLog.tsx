"use client";
import { useState } from "react";
import { deliveryProof } from "./dispatchChecks";
import { grantSource, issueReason, byBatch, Status } from "./DispatchBoard";
import { useStudioText, box, hint, type Operations } from "./studio";
import { MonthlySelect } from "./MonthlyControls";

/** 向方案详情或发放页返回授权范围内的记录，data 为回执和审批，org 用于显示操作人，
 * initialForm 限定单份方案。筛选只修改本地状态，金额和人员分列，补发成功后不重复计入失败。 */
export function IssueLog({ data, org, initialForm }: Operations & { initialForm?: string }) {
  const { s: translate, date, money } = useStudioText();
  const [filter, select] = useState(""),
    [choice, choose] = useState("");
  const form = initialForm || choice;
  const lookup = new Map(data.rows.map((r) => [r.form + ":" + r.user, r]));
  const options = new Map(data.rows.filter((r) => r.confirm && r.linked).map((r) => [r.form, r.title]));
  const history = data.history
    .filter((d) => (!filter || filter === "forms") && (!form || d.form === form))
    .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
  // 只汇总有发放权限的人员；有失败回执的成员在结果区列原因，避免在待发列表二次计数。
  const receipts = new Set(history.map((h) => h.form + ":" + h.user));
  const upcoming = new Map<string, typeof data.rows>();
  for (const r of data.rows) {
    if (
      !r.linked ||
      !r.automatic ||
      !r.confirm ||
      (filter && filter !== "forms") ||
      (form && r.form !== form) ||
      !["scheduled", "collecting", "blocked"].includes(r.state) ||
      receipts.has(r.form + ":" + r.user)
    )
      continue;
    if (!upcoming.has(r.form)) upcoming.set(r.form, []);
    upcoming.get(r.form)!.push(r);
  }
  const batches = new Map<string, typeof history>();
  for (const h of history) {
    if (!batches.has(h.batch)) batches.set(h.batch, []);
    batches.get(h.batch)!.push(h);
  }
  const changes = data.tickets.filter(
    (t) =>
      t.state === "applied" &&
      !!t.payload.steps?.length &&
      ["change", "department", "increase"].includes(t.kind) &&
      (!filter || filter === t.kind) &&
      (!form || form === t.form),
  );
  return (
    <section className={box}>
      <div className="flex flex-wrap gap-3">
        <MonthlySelect
          aria-label={translate("recordKind")}
          value={filter}
          onChange={(e) => {
            select(e.target.value);
            choose("");
          }}
        >
          {["", "forms", "change", "increase"].map((k) => (
            <option key={k} value={k}>
              {translate(k || "everyRecord")}
            </option>
          ))}
          {!initialForm && <option value="department">{translate("department")}</option>}
        </MonthlySelect>
        {!initialForm && filter !== "department" && (
          <MonthlySelect aria-label={translate("byForm")} value={form} onChange={(e) => choose(e.target.value)}>
            <option value="">{translate("everyForm")}</option>
            {Array.from(options).map(([key, name]) => (
              <option key={key} value={key}>
                {name}
              </option>
            ))}
          </MonthlySelect>
        )}
      </div>
      {Array.from(upcoming).map(([id, rows]) => {
        const blocked = rows.filter((r) => r.state === "blocked");
        return (
          <details key={id} className="rounded-xl border p-4">
            <summary className="cursor-pointer">
              <span className="font-semibold">{rows[0].title}</span>
              <span className="mx-3 text-muted-foreground">{translate("issuedPeople", { n: rows.length })}</span>
              <Status state={rows[0].state === "collecting" ? "collecting" : "scheduled"} />
              <p className="mt-2 text-sm">{translate("autoAt", { date: date(rows[0].start) })}</p>
              {blocked.length > 0 && (
                <p className="mt-1 font-medium text-destructive">{translate("autoHold", { n: blocked.length })}</p>
              )}
            </summary>
            <ul className="mt-3 max-h-96 divide-y overflow-auto border-t">
              {rows.map((r) => (
                <li key={r.user} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <span className="flex flex-wrap items-center gap-2">
                    <strong>{r.name}</strong>
                    <span className="rounded-md bg-muted px-2 py-1 text-sm">{r.team_name}</span>
                  </span>
                  <span>{translate(grantSource(r))}</span>
                  {r.state === "blocked" ? (
                    <span className="text-destructive">{translate(issueReason(r.detail))}</span>
                  ) : (
                    !(r.state === "collecting" && r.source === "unfilled") && (
                      <span className="flex flex-wrap items-center gap-2">
                        <span>{r.choice}</span>
                        <strong className="tabular-nums">{money(r.amount)}</strong>
                      </span>
                    )
                  )}
                </li>
              ))}
            </ul>
          </details>
        );
      })}
      {history.some(
        (d) => d.actor === "system" && d.state === "failed" && lookup.get(d.form + ":" + d.user)?.state !== "expired",
      ) && (
        <p className="rounded-lg bg-amber-50 p-3 text-amber-900 dark:bg-amber-950 dark:text-amber-200" role="alert">
          {translate("autoBlocked")}
        </p>
      )}
      {!upcoming.size && !changes.length && !history.length && <p className={hint}>{translate("emptyRecords")}</p>}
      {history.length > 0 && (
        <div className="space-y-3">
          <h4 className="flex items-center gap-2 font-semibold">
            {translate("history")} <span className="rounded-md bg-muted px-2 text-sm tabular-nums">{batches.size}</span>
          </h4>
          <div className="mt-3  space-y-2 overflow-auto">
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
                    <span className="ml-1 font-semibold">
                      {lookup.get(records[0].form + ":" + records[0].user)?.title}
                    </span>
                    {batchTeams.map((team) => (
                      <span key={team} className="ml-2 inline-block rounded-md bg-muted px-2 py-1 font-medium">
                        {team}
                      </span>
                    ))}
                    <span className="ml-2 text-sm text-muted-foreground">{date(records[0].updated_at)}</span>
                    <span className="ml-2 text-sm text-muted-foreground">
                      {records[0].actor === "system"
                        ? translate("issuedPeople", { n: records.length })
                        : translate("byBatch", { id: id.slice(0, 8), n: records.length })}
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
                      const inputSource = d.reason === "supplement" ? "supplement" : "self";
                      const origin = d.reason === "default" ? "unfilled" : inputSource;
                      const resolved = d.state === "failed" && row?.state === "applied";
                      const later = resolved ? deliveryProof(d, history) : undefined;
                      return (
                        <div key={d.batch + d.user} className="grid items-center gap-2 py-2 sm:grid-cols-[1fr_1fr_1fr]">
                          <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1 break-words font-medium">
                            <span>{row?.name}</span>
                            <strong className="tabular-nums">{money(d.amount)}</strong>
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
                                        org.members?.find((m) => m.id === later.actor)?.name || later.actor.slice(0, 8),
                                    })}
                                    <span className="block">{later.reason}</span>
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
                                  <p className="mt-1 text-xs text-destructive">{translate(issueReason(d.detail))}</p>
                                )}
                              </>
                            )}
                          </div>
                          <div className="break-words text-xs">
                            <p>{d.actor === "system" ? translate(origin) : d.reason}</p>
                            <p className="mt-1 text-muted-foreground">
                              {d.actor === "system"
                                ? translate("autoSystem")
                                : org.members?.find((m) => m.id === d.actor)?.name || d.actor.slice(0, 8)}
                              <time dateTime={d.updated_at} className="block tabular-nums">
                                {date(d.updated_at)}
                              </time>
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
        </div>
      )}

      {!!changes.length && (
        <div className="space-y-3">
          <h4 className="font-semibold">{translate("approvedLog")}</h4>
          {changes.map((t) => (
            <div key={t.id} className="rounded-lg border p-4 flex gap-3 items-center justify-between flex-wrap text-sm">
              <div className="space-y-1">
                <span className="font-semibold mr-3">{translate(t.kind)}</span>
                {t.payload.applicant}{" "}
                <div className={hint}>
                  {org.teams?.find((x) => x.id === t.team)?.name} {options.get(t.form) ?? t.payload.title}{" "}
                  {date(t.payload.votes?.at(-1)?.at ?? t.created_at)}
                </div>
              </div>
              <strong className="text-base tabular-nums">
                {money(t.payload.old)} → {money(t.payload.old + t.payload.accepted)}
              </strong>
              <Status state="applied" />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
