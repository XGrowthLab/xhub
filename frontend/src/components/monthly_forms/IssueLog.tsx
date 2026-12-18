"use client";
import { useState } from "react";
import { deliveryProof } from "./dispatchChecks";
import { issueReason, byBatch, Status } from "./DispatchBoard";
import { useStudioText, box, hint, type Operations } from "./studio";
import { MonthlySelect } from "./MonthlyControls";

/** 发放台账严格复用后端可见的发放回执与已执行审批，按单据来源和表单过滤。旧失败保留原因，补发成功后不重复计失败。 */
export function IssueLog({ data, org }: Operations) {
  const { s: translate, date, money } = useStudioText();
  const [filter, select] = useState(""),
    [form, choose] = useState("");
  const lookup = new Map(data.rows.map((r) => [r.form + ":" + r.user, r]));
  const options = new Map(data.rows.filter((r) => r.confirm && r.linked).map((r) => [r.form, r.title]));
  const history = data.history.filter((d) => (!filter || filter === "forms") && (!form || d.form === form));
  const batches = new Map<string, typeof history>();
  for (const h of history) {
    if (!batches.has(h.batch)) batches.set(h.batch, []);
    batches.get(h.batch)!.push(h);
  }
  const changes = data.tickets.filter(
    (t) =>
      !t.copied &&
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
          {["", "forms", "change", "increase", "department"].map((k) => (
            <option key={k} value={k}>
              {translate(k || "everyRecord")}
            </option>
          ))}
        </MonthlySelect>
        {filter !== "department" && (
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
      {!changes.length && !history.length && <p className={hint}>{translate("emptyRecords")}</p>}
      {history.length > 0 && (
        <div className="space-y-3">
          <h4 className="font-semibold">
            {translate("history")} · {batches.size}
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
                      {lookup.get(records[0].form + ":" + records[0].user)?.title} {batchTeams.join("、")}
                    </span>
                    <span className="ml-2 text-sm text-muted-foreground">{date(records[0].updated_at)}</span>
                    <span className="ml-2 text-sm text-muted-foreground">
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
                        <div key={d.batch + d.user} className="grid items-center gap-2 py-2 sm:grid-cols-[1fr_1fr_1fr]">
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
                                        org.members?.find((m) => m.id === later.actor)?.name || later.actor.slice(0, 8),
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
                                  <p className="mt-1 text-xs text-destructive">{translate(issueReason(d.detail))}</p>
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
