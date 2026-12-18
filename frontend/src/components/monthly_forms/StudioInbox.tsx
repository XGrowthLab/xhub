"use client";
import { useQuery } from "@tanstack/react-query";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { MonthlyErrorNotice } from "./MonthlyControls";
import { useState } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MonthlySelect } from "./MonthlyControls";
import { Status } from "./DispatchBoard";
import {
  box,
  column,
  hint,
  covers,
  canChooseIncrease,
  inboxStart,
  assignmentChanges,
  outcomeCounts,
  awaitingVotes,
  reviewAmount,
  reviewerNames,
  useStudioText,
  type Operations,
  type Ticket,
} from "./studio";
import type { MonthlyForm } from "./types";

/** 显示本人填报到执行之间的实际状态。同人多期显示汇总和优先扣款提示，申请仅改变本表所属周期。仅有效期内已经生效的表单提供申请，不让旧额度冒充本期额度。 */
export function MyPlan({
  form,
  data,
  user,
  org,
  send,
  accessToken,
}: Operations & { form: MonthlyForm; user?: string }) {
  const { s: translate, date, money } = useStudioText(),
    [kind, setKind] = useState("change"),
    [amount, setAmount] = useState(""),
    [reason, setReason] = useState(""),
    [option, setOption] = useState("");
  const r = data.rows.find((r) => r.form === form.id && r.user === user);
  const params = kind === "change" ? { option } : { amount: Number(amount) };
  const route = useQuery({
    queryKey: ["studio-route", accessToken, org.id, form.id, kind, params],
    enabled: false,
    retry: false,
    queryFn: () =>
      monthlyAPI.preview(accessToken, {
        organization_id: org.id,
        action: "preview",
        receipt: crypto.randomUUID(),
        kind,
        form: form.id,
        ...params,
      }),
  });
  if (!r) return null;
  const balance = r.own && r.state === "applied" ? data.balance : undefined;
  const pending = data.tickets.find(
    (t) => t.form === form.id && t.mine && t.kind === kind && ["pending", "failed"].includes(t.state),
  );
  const changed = data.tickets.some(
    (t) => t.mine && t.form === form.id && t.kind === "change" && t.state === "applied",
  );
  const selected = form.options.find((o) => o.id === option);
  const difference = selected?.amount_usd == null ? undefined : selected.amount_usd - r.amount;
  const target = kind === "change" ? difference : Number(amount) || 0;
  const remaining = r.own && target != null ? r.own.total + target - r.own.spend : undefined;
  const over = remaining != null && remaining < -1e-9;
  const closed = form.change_until && Date.parse(form.change_until) <= data.observedAt;
  const limited = kind === "change" && (changed || closed);
  const effect = r.state === "applied" ? "currentTip" : "notEffective";
  let explanation = translate(form.linked ? effect : "noGrant");
  if (r.automatic && ["collecting", "scheduled"].includes(r.state))
    explanation = translate("autoAt", { date: date(r.start) });
  if (r.automatic && ["blocked", "failed"].includes(r.state)) explanation = translate("autoBlocked");
  if (r.automatic && r.state === "expired") explanation = translate("expired");
  return (
    <section className={box}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-semibold">{translate("result")}</h3>
        <Status state={r.state === "collecting" && r.source === "self" ? "answered" : r.state} />
      </div>
      <p>
        {r.choice ? (
          <>
            {r.choice} · {translate(changed ? "changeSource" : r.source)} {form.linked && r.option && money(r.amount)}
          </>
        ) : (
          translate("noChoice")
        )}
      </p>
      {balance ? (
        <div className="space-y-2 rounded-xl border border-primary/15 bg-primary/5 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium">{translate("combinedAvailable", { count: balance.count })}</span>
            <strong className="text-xl tabular-nums text-primary">{money(balance.available)}</strong>
          </div>
          {balance.first_end && balance.first_amount > 0 && (
            <p className="leading-6">
              {translate("firstToSpend", { amount: money(balance.first_amount), date: date(balance.first_end) })}
            </p>
          )}
          <p className={hint}>{translate("thisCycle", { from: date(r.start), to: date(r.end) })}</p>
        </div>
      ) : (
        <p className={hint}>{explanation}</p>
      )}
      {r.state === "applied" && r.own && (
        <dl className="grid grid-cols-1 gap-2 rounded-xl bg-muted/40 p-4 sm:grid-cols-3">
          <div>
            <dt className={hint}>{translate("limitNow")}</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums">{money(r.own.total)}</dd>
          </div>
          <div>
            <dt className={hint}>{translate("settled")}</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums">{money(r.own.spend)}</dd>
          </div>
          <div>
            <dt className={hint}>{translate("leftNow")}</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums text-primary">
              {money(Math.max(0, r.own.total - r.own.spend))}
            </dd>
          </div>
        </dl>
      )}
      {r.state === "applied" && (
        <details>
          <summary className="cursor-pointer font-medium text-primary">{translate("newRequest")}</summary>
          <form
            className="mt-4 grid gap-3 sm:grid-cols-2"
            onSubmit={async (e) => {
              e.preventDefault();
              if (await send({ action: "submit", kind, form: form.id, reason, template: route.data?.id, ...params })) {
                setReason("");
                setOption("");
                setAmount("");
              }
            }}
          >
            <label className={column}>
              {translate("trigger")}
              <MonthlySelect value={kind} onChange={(e) => setKind(e.target.value)}>
                <option value="change">{translate("change")}</option>
                {covers(org, "quota.request", r.team) && r.amount > 0 && (
                  <option value="increase">{translate("increase")}</option>
                )}
              </MonthlySelect>
            </label>
            {kind === "change" ? (
              <label className={column}>
                {translate("target")}
                <MonthlySelect
                  aria-label={translate("target")}
                  required
                  value={option}
                  onChange={(e) => setOption(e.target.value)}
                >
                  <option value="">{translate("choose")}</option>
                  {form.options
                    .filter((o) => o.id !== r.option)
                    .map((o) => (
                      <option key={o.id} value={o.id}>
                        {o.label} · {money(o.amount_usd ?? 0)}
                      </option>
                    ))}
                </MonthlySelect>
              </label>
            ) : (
              <label className={column}>
                {translate("delta")}
                <Input
                  type="number"
                  step="any"
                  min="0.0001"
                  required
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                />
              </label>
            )}
            <div className="space-y-3 sm:col-span-2">
              {r.own && (
                <div className="grid gap-3 rounded-xl bg-muted/40 p-3 sm:grid-cols-3">
                  <p>
                    {translate("baseTotal")}
                    <b className="block tabular-nums">{money(r.own.total)}</b>
                  </p>
                  <p>
                    {translate("spent")}
                    <b className="block tabular-nums">{money(r.own.spend)}</b>
                  </p>
                  <p>
                    {translate("estimate")}
                    <b className="block tabular-nums">{remaining != null ? money(Math.max(0, remaining)) : "—"}</b>
                  </p>
                </div>
              )}
              {over && (
                <p role="alert" className="text-destructive">
                  {translate("overLimit")}
                </p>
              )}
              {kind === "change" && selected && (
                <p>
                  {selected.note} {selected.reimbursement_text}
                </p>
              )}
              <p className={hint}>
                {kind === "change"
                  ? translate("changeRule", { date: date(form.change_until || form.period_end) })
                  : translate("increaseRule")}
              </p>
              {pending && (
                <p>
                  {translate("hasPending")} <Status state={pending.state} />
                </p>
              )}
              {!pending && limited && <p>{translate(changed ? "alreadyChanged" : "ended")}</p>}
              {!pending && !limited && (
                <>
                  <label className={column}>
                    {translate("reason")}
                    <Input required maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} />
                  </label>
                  <MonthlyErrorNotice error={route.error} />
                  {route.data && (
                    <div className="rounded-lg bg-primary/5 p-3">
                      <b>{route.data.flow_name}</b>
                      <ol className="mt-2 space-y-2">
                        {route.data.path.map((step, index) => (
                          <li key={index} className="rounded-lg bg-background p-3 space-y-1">
                            <div className="font-medium">
                              {index + 1} · {step.name}
                            </div>
                            <div className="text-primary">
                              {translate(step.mode)} ·{" "}
                              {step.approver_names?.length === step.reviewers
                                ? step.approver_names.join(" · ")
                                : translate("reviewerCount", { n: step.reviewers })}
                            </div>
                            {!!step.cc_names?.length && (
                              <p className="text-sm text-muted-foreground">
                                {translate("copyLine", {
                                  time: translate("at_" + (step.notify || "enter")),
                                  names: step.cc_names.join(" · "),
                                })}
                              </p>
                            )}
                          </li>
                        ))}
                      </ol>
                      <p className="mt-2 text-xs text-muted-foreground">{translate("privateRoute")}</p>
                    </div>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => void route.refetch()}
                      disabled={route.isFetching || over || (kind === "change" ? !selected : !(Number(amount) > 0))}
                    >
                      {translate("flowPreview")}
                    </Button>
                    <Button
                      type="submit"
                      disabled={!reason.trim() || over || (kind === "change" ? !selected : !(Number(amount) > 0))}
                    >
                      {translate("submit")}
                    </Button>
                  </div>
                </>
              )}
            </div>
          </form>
        </details>
      )}
    </section>
  );
}
/** 只汇总启用了部门计入规则的已生效额度；申请数额由申请人填写，提交不直接增加上限。 */
export function PoolCards({ org, data, send }: Operations) {
  const { s: translate } = useStudioText();
  if (!data.pools.length) return null;
  /** 校验表单后发送当期部门增量。仅在服务确认后清空输入，以便失败时更正。 */
  async function request(e: React.FormEvent<HTMLFormElement>, team: string) {
    e.preventDefault();
    const node = e.currentTarget,
      fields = new FormData(node);
    if (
      await send({
        action: "submit",
        kind: "department",
        team,
        reason: fields.get("reason"),
        amount: Number(fields.get("amount")),
      })
    )
      node.reset();
  }
  return (
    <>
      {data.pools.map(
        (p) =>
          p.count > 0 &&
          p.mode !== "cumulative" &&
          covers(org, "pool.request", p.team) && (
            <section key={p.team} className="border-t pt-4">
              <details>
                <summary className="cursor-pointer font-medium text-primary">{translate("department")}</summary>
                <form className="mt-3 grid gap-3" onSubmit={(e) => request(e, p.team)}>
                  <label className={column}>
                    {translate("delta")}
                    <Input name="amount" required type="number" min="0.0001" step="any" />
                  </label>
                  <label className={column}>
                    {translate("reason")}
                    <Input name="reason" required maxLength={1000} />
                  </label>
                  <Button type="submit">{translate("submit")}</Button>
                </form>
              </details>
            </section>
          ),
      )}
    </>
  );
}
/** 以单据快照和工作区权限渲染审批卡。首个待审项展开，操作以服务端 can_vote 等逐项控制。
 * 仅抄送时不展示被裁剪的金额和理由。首次同意可批准部分增量，投票带版本，历史信息按需读取。
 */
function TicketCard({ ticket: t, ops, expanded }: { ticket: Ticket; ops: Operations; expanded: boolean }) {
  const [reason, setReason] = useState(""),
    [part, setPart] = useState(""),
    [targets, setTargets] = useState<Record<string, string>>({});
  const replacements = assignmentChanges(t, targets);
  const { s: translate, date, money } = useStudioText(),
    b = t.payload,
    node = b.steps?.[b.index],
    pending = t.state === "pending",
    locked = t.state === "failed";
  const proposed = reviewAmount(t, part);
  const remaining = awaitingVotes(t);
  const visibleAssignees = remaining
    .map((id) => t.people?.[id] || reviewerNames(ops.org, [id], translate("hiddenReviewer")))
    .join("、");
  const editable = canChooseIncrease(t);
  const copiedOnly = t.copied && !b.steps?.length;
  const approvalCount = b.votes?.filter((v) => v.action === "approve" && v.step === b.index).length ?? 0;
  const showAmounts = !!b.steps?.length && t.kind !== "archive" && t.kind !== "batch";
  const canAssign = t.can_manage && pending && !t.mine && node;
  const pool = ops.data.pools.find((p) => p.team === t.team);
  /** 向后台发送当前版本的决定，冲突时保留原因，不能对旧版本重复投票。 */
  async function act(action: string) {
    if (action === "approve" && proposed === null) return;
    const extra: Record<string, unknown> = {};
    if (action === "approve" && part && canChooseIncrease(t)) extra.amount = Number(part);
    if (action === "reassign") {
      if (!replacements.length) return;
      extra.replacements = replacements;
    }
    if (await ops.send({ action, id: t.id, version: t.revision, reason, ...extra })) {
      setReason("");
      setTargets({});
    }
  }
  return (
    <details
      open={expanded}
      className="group/ticket min-w-0 rounded-xl border bg-card open:border-primary/30 open:shadow-sm"
    >
      <summary className="relative cursor-pointer list-none px-4 py-3 pr-9">
        <ChevronDown size={16} aria-hidden className="absolute right-3 top-5 text-muted-foreground" />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <span className="min-w-0 break-words text-base font-semibold">
            {b.applicant} · {translate(t.kind)}
          </span>
          <Status state={t.state === "approved" ? "decisionPassed" : t.state} />
          {t.copied && <span className="text-xs text-muted-foreground">{translate("cc")}</span>}
          <span className="ml-auto flex items-center gap-2 text-xs text-muted-foreground">{date(t.created_at)}</span>
        </div>
        {pending && node && (
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
            {t.can_vote && <span className="font-semibold text-primary">{translate("yourDecision")}</span>}
            <span>{translate("currentNode", { n: b.index + 1, name: node.name })}</span>
            <span className="text-muted-foreground">
              {translate(node.mode)}
              {node.mode !== "single" &&
                " · " + translate("votedCount", { n: approvalCount, total: node.reviewers.length })}
            </span>
            <span className="inline-flex items-baseline gap-2 rounded-lg bg-primary/10 px-2 py-0.5 ml-auto font-medium text-foreground">
              {translate("assignees")}{" "}
              <strong className="text-sm text-sky-900 dark:text-sky-200">{visibleAssignees}</strong>
            </span>
            {node.mode !== "single" && <span>{translate(node.mode === "all" ? "allTrial" : "anyTrial")}</span>}
          </div>
        )}
        {showAmounts && proposed !== null && (
          <p className="mt-2 font-semibold tabular-nums group-open/ticket:hidden">
            {translate(t.state === "applied" ? "newLimit" : "targetPreview")} · {money(b.old)} →{" "}
            {money(b.old + proposed)}
          </p>
        )}
        {copiedOnly && <p className="mt-2 text-sm text-muted-foreground">{translate("copyOnly")}</p>}
      </summary>
      <div className="space-y-2 px-4 pb-4">
        {b.steps && (
          <>
            {showAmounts && (
              <div className="rounded-xl border border-primary/20 bg-primary/5 p-3">
                <dl className="grid grid-cols-1 gap-2 min-[460px]:grid-cols-3">
                  <div>
                    <dt className="text-xs text-muted-foreground">{translate("oldLimit")}</dt>
                    <dd className="mt-1 text-base font-medium tabular-nums">{money(b.old)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">{translate("changeAmount")}</dt>
                    <dd className="mt-1 text-lg font-semibold tabular-nums text-primary">
                      {proposed !== null && proposed > 0 ? "+" : ""}
                      {proposed === null ? "—" : money(proposed)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs text-muted-foreground">
                      {translate(t.state === "applied" ? "newLimit" : "targetPreview")}
                    </dt>
                    <dd className="mt-1 text-lg font-semibold tabular-nums">
                      {proposed === null ? "—" : money(b.old + proposed)}
                    </dd>
                  </div>
                </dl>
                {proposed !== null && b.delta !== proposed && (
                  <p className="mt-2 text-sm font-medium text-amber-800 dark:text-amber-300">
                    {translate("partialGap", { original: money(b.delta), difference: money(b.delta - proposed) })}
                  </p>
                )}
              </div>
            )}
            <p className="text-sm text-muted-foreground">
              {ops.org.teams.find((team) => team.id === t.team)?.name}{" "}
              {t.start && (
                <>
                  {" "}
                  · {date(t.start)} — {date(t.end)}
                </>
              )}
            </p>
            {t.kind === "change" && (
              <div className="grid gap-2 sm:grid-cols-2">
                {[
                  [translate("originalPlan"), t.before_plan || b.original, t.before_note],
                  [translate("replacementPlan"), t.after_plan || b.target, t.after_note],
                ].map(([label, plan, note]) => (
                  <div key={label} className="rounded-xl bg-muted/50 p-3">
                    <span className={hint}>{label}</span>
                    <p className="font-semibold">{plan}</p>
                    {note && <p className={hint}>{note}</p>}
                  </div>
                ))}
              </div>
            )}
            {t.execution && (
              <section className="space-y-3 rounded-xl border p-4" aria-label={translate("execution")}>
                <h4 className="font-semibold text-base">{translate("execution")}</h4>
                <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  {outcomeCounts(t).map(([label, n]) => (
                    <div key={label} className="rounded-lg bg-muted/40 px-3 py-2">
                      <dt className="text-sm text-muted-foreground">{translate(label)}</dt>
                      <dd
                        className={
                          "text-xl font-semibold tabular-nums " +
                          (n > 0 && label === "failed" ? "text-destructive" : "")
                        }
                      >
                        {n}
                      </dd>
                    </div>
                  ))}
                </dl>
                {!!t.execution.expired && (
                  <p className={hint}>{translate("expiredGrants", { n: t.execution.expired })}</p>
                )}
                {!!t.execution.batches?.length && (
                  <details>
                    <summary className="cursor-pointer text-sm font-medium text-primary">
                      {translate("executionRefs")}
                    </summary>
                    <div className="mt-2 flex gap-2 flex-wrap">
                      {t.execution.batches.map((id) => (
                        <code key={id} className="rounded bg-muted px-2 py-1">
                          {id.slice(0, 8)}
                        </code>
                      ))}
                    </div>
                  </details>
                )}
              </section>
            )}
            {t.kind === "batch" && (
              <p className="font-semibold">
                {translate("batchHead", { name: b.title ?? "", n: b.size ?? 0, amount: money(b.delta) })}
              </p>
            )}
            {b.reason && (
              <p className="break-words border-l-2 border-primary/50 px-3 py-1 text-base leading-6">
                <span className="mr-3 text-sm font-medium text-muted-foreground">{translate("applicantReason")}</span>
                {b.reason}
              </p>
            )}
          </>
        )}
        {locked && !copiedOnly && (
          <p role="alert" className="rounded-lg bg-destructive/5 p-3 text-destructive">
            {translate("executionError")} {b.failure}
          </p>
        )}
        {(t.can_vote || canAssign || ((pending || locked) && t.mine) || (t.can_manage && locked && !t.mine)) && (
          <div className="space-y-2 rounded-xl bg-muted/40 p-3">
            {t.can_vote && t.kind === "increase" && (
              <p className={hint}>{translate(canChooseIncrease(t) ? "partialTip" : "amountLocked")}</p>
            )}
            <div className="flex flex-wrap items-start gap-3">
              {editable && (
                <div className="grid min-w-0 flex-1 basis-48 gap-2">
                  <label className={column}>
                    {translate("partial")}
                    <Input
                      aria-invalid={proposed === null}
                      type="number"
                      min="0.0001"
                      max={b.delta}
                      step="any"
                      value={part}
                      onChange={(e) => setPart(e.target.value)}
                    />
                  </label>
                  {pool && pool.available < b.delta && (
                    <Button
                      variant="outline"
                      disabled={pool.available <= 0}
                      onClick={() => setPart(String(Math.min(pool.available, b.delta)))}
                    >
                      {translate("grantRest", { n: money(pool.available) })}
                    </Button>
                  )}
                </div>
              )}
              <label className={column + " flex-[2] basis-60"}>
                {translate("reason")}
                <Input maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} />
              </label>
              <div className="flex flex-wrap items-center gap-2 sm:pt-6">
                {t.can_vote && (
                  <>
                    <Button
                      className="min-w-28"
                      disabled={!reason.trim() || proposed === null}
                      onClick={() => act("approve")}
                    >
                      {translate("approve")}
                    </Button>
                    <Button variant="outline" disabled={!reason.trim()} onClick={() => act("reject")}>
                      {translate("reject")}
                    </Button>
                  </>
                )}
                {t.mine && (pending || locked) && (
                  <Button variant="outline" disabled={!reason.trim()} onClick={() => act("withdraw")}>
                    {translate("withdraw")}
                  </Button>
                )}
                {t.can_manage && locked && !t.mine && (
                  <Button onClick={() => act("resume")} disabled={!reason.trim()}>
                    {translate("resume")}
                  </Button>
                )}
              </div>
            </div>
            {proposed === null && editable && (
              <p role="alert" className="text-sm text-destructive">
                {translate("invalidIncrease", { max: money(b.delta) })}
              </p>
            )}
            {canAssign && (
              <details>
                <summary className="cursor-pointer font-medium">{translate("reassign")}</summary>
                <div className="mt-3 grid gap-3">
                  {remaining.length > 1 && <p className={hint}>{translate("replaceMany")}</p>}
                  {remaining.map((id) => {
                    const who = t.people?.[id] || reviewerNames(ops.org, [id], translate("hiddenReviewer"));
                    return (
                      <label key={id} className="grid gap-2 sm:grid-cols-[minmax(8rem,1fr)_2fr] items-center">
                        <span className="font-medium">{who} →</span>
                        <MonthlySelect
                          aria-label={translate("newHandler", { who })}
                          value={targets[id] ?? ""}
                          onChange={(e) => setTargets({ ...targets, [id]: e.target.value })}
                        >
                          <option value="">{translate("keepReviewer")}</option>
                          {ops.org.members
                            ?.filter((m) => m.id !== t.requester && !node.reviewers.includes(m.id))
                            .map((m) => (
                              <option
                                key={m.id}
                                value={m.id}
                                disabled={replacements.some((c) => c.from !== id && c.to === m.id)}
                              >
                                {m.name}
                              </option>
                            ))}
                        </MonthlySelect>
                      </label>
                    );
                  })}
                  <Button
                    className="justify-self-end"
                    disabled={!reason.trim() || !replacements.length}
                    onClick={() => act("reassign")}
                  >
                    {translate("replaceAction", { n: replacements.length })}
                  </Button>
                </div>
              </details>
            )}
          </div>
        )}
        {!!b.steps?.length && (
          <details className="border-t pt-3 text-sm">
            <summary className="cursor-pointer font-medium text-muted-foreground">{translate("traceRequest")}</summary>
            <p className="my-3 text-sm text-muted-foreground">
              <b className="mr-5 text-foreground">{b.template_name}</b>
              {translate("untilShort")} {date(t.end)}
            </p>
            <ol className="space-y-2">
              {b.steps.map((step, i) => (
                <li key={i} className="rounded-lg border p-3">
                  <strong>
                    <span className="mr-2 text-primary">{i + 1}</span>
                    {step.name}
                  </strong>{" "}
                  <span className="ml-2 rounded-md bg-muted px-2 py-1 text-sm">{translate(step.mode)}</span>
                  {step.cc?.length > 0 && (
                    <p className={hint}>
                      {translate("copyLine", {
                        time: translate("at_" + (step.notify || "enter")),
                        names: step.cc
                          .map((id) => t.people?.[id] || reviewerNames(ops.org, [id], translate("hiddenReviewer")))
                          .join(" · "),
                      })}
                    </p>
                  )}
                  {b.votes
                    ?.filter((v) => v.step === i)
                    .map((v, index) => (
                      <p key={index} className="mt-2 break-words border-l-2 pl-3 text-sm">
                        <b>{t.people?.[v.by] || reviewerNames(ops.org, [v.by], translate("hiddenReviewer"))}</b>
                        <span className="mx-3 font-semibold text-primary">{translate(v.action)}</span>
                        <span className="text-muted-foreground">{date(v.at)}</span>
                        {v.action === "reassign" && v.principal && v.delegation && (
                          <span className="mt-1 block">
                            {reviewerNames(ops.org, [v.principal], translate("hiddenReviewer"))} →{" "}
                            {reviewerNames(ops.org, [v.delegation], translate("hiddenReviewer"))}
                          </span>
                        )}
                        <span className="mt-1 block">{v.reason}</span>
                      </p>
                    ))}
                </li>
              ))}
            </ol>
          </details>
        )}
      </div>
    </details>
  );
}
/** 汇总我的申请、待审批与只读抄送。每次切换只过滤后端明确返回的单据。 */
export function Inbox(ops: Operations) {
  const { s: translate } = useStudioText(),
    [choice, setTab] = useState("");
  const tickets = ops.data.tickets;
  const tab = choice || inboxStart(tickets, ops.org.permissions.includes("quota.review"));
  const voteCount = tickets.filter((t) => t.can_vote).length;
  const list = tickets.filter(
    (t) =>
      tab === "total" || (tab === "vote" && t.can_vote) || (tab === "mine" && t.mine) || (tab === "cc" && t.copied),
  );
  const firstVote = list.find((item) => item.can_vote);
  return (
    <section className={box}>
      <div className="flex flex-wrap items-center gap-2">
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-1 p-1 rounded-xl border bg-muted/50 w-full sm:w-auto">
          {["vote", "mine", "cc", "total"].map((k) => (
            <Button
              size="sm"
              key={k}
              aria-pressed={k === tab}
              variant="ghost"
              className="h-9 min-w-24 px-3 text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
              onClick={() => setTab(k)}
            >
              {translate(k)}
              {k === "vote" && voteCount > 0 && (
                <span className="ml-1 rounded-full bg-primary/10 text-primary px-1.5 text-xs tabular-nums" aria-hidden>
                  {voteCount}
                </span>
              )}
            </Button>
          ))}
        </div>
        <Button size="sm" className="ml-auto" variant="outline" onClick={ops.refresh}>
          {translate("refresh")}
        </Button>
      </div>
      {list.length ? (
        list.map((t) => (
          <TicketCard
            // 同一审批人仍在同一节点时保留未提交意见；换步骤、改派或失权时卸载旧输入，始终用后台新版本重新确认。
            key={[
              t.id,
              t.payload.index,
              t.can_vote,
              t.can_manage,
              t.payload.steps?.[t.payload.index]?.reviewers.join(","),
            ].join(":")}
            ticket={t}
            ops={ops}
            expanded={t === firstVote}
          />
        ))
      ) : (
        <p className="rounded-xl bg-muted/40 p-6 text-center text-muted-foreground">
          {translate(tab === "vote" ? "noPendingVotes" : "emptyInbox")}
        </p>
      )}
    </section>
  );
}
