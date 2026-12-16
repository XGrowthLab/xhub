"use client";
import { useQuery } from "@tanstack/react-query";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { MonthlyErrorNotice } from "./MonthlyControls";
import { useState } from "react";
import { Inbox as InboxIcon, UsersRound } from "lucide-react";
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
  reviewAmount,
  reviewerNames,
  useStudioText,
  type Operations,
  type Ticket,
} from "./studio";
import type { MonthlyForm } from "./types";

/** 显示本人填报到执行之间的实际状态。仅有效期内已经生效的表单提供申请，不让旧额度冒充本期额度。 */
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
      <p className={hint}>{translate(form.linked ? effect : "noGrant")}</p>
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
                      <p className="mt-1">
                        {route.data.path
                          .map((step) => step.name + " · " + translate(step.mode) + " (" + step.reviewers + ")")
                          .join(" → ")}
                      </p>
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
  const { s: translate, date, money } = useStudioText();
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
    <section className={box}>
      <h3 className="flex items-center gap-2 text-base font-semibold">
        <UsersRound size={19} className="text-primary" />
        {translate("pools")}
      </h3>
      <p className={hint}>{translate("poolTip")}</p>
      <div className="grid gap-3 lg:grid-cols-2">
        {data.pools.map((p) => (
          <div key={p.team} className="space-y-3 rounded-xl border p-4">
            <div className="flex justify-between">
              <b>
                {p.name} · {translate("people", { n: p.count })}
              </b>
              <span className="text-muted-foreground">{date(p.end)}</span>
            </div>
            <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {(["base", "extra", "assigned", "available"] as const).map((k) => (
                <div key={k}>
                  <dt className="text-xs text-muted-foreground">{translate(k)}</dt>
                  <dd className="mt-1 font-medium tabular-nums">{money(p[k])}</dd>
                </div>
              ))}
            </dl>
            {covers(org, "pool.request", p.team) && (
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
                  <Button>{translate("submit")}</Button>
                </form>
              </details>
            )}
          </div>
        ))}
      </div>
    </section>
  );
}
/** 单据详情按最新权限呈现，抄送摘要没有投票入口。最终批准可明确输入部分增加额，失败只重试执行。 */
function TicketCard({ ticket: t, ops }: { ticket: Ticket; ops: Operations }) {
  const [reason, setReason] = useState(""),
    [part, setPart] = useState(""),
    [from, setFrom] = useState(""),
    [to, setTo] = useState("");
  const { s: translate, date, money } = useStudioText(),
    b = t.payload,
    node = b.steps?.[b.index],
    pending = t.state === "pending",
    locked = t.state === "failed";
  const proposed = reviewAmount(t, part);
  const canAssign = t.can_manage && pending && !t.mine && node;
  const pool = ops.data.pools.find((p) => p.team === t.team);
  /** 向后台发送当前版本的决定，冲突时保留原因，不能对旧版本重复投票。 */
  async function act(action: string) {
    if (action === "approve" && proposed === null) return;
    const extra: Record<string, unknown> = {};
    if (action === "approve" && part && canChooseIncrease(t)) extra.amount = Number(part);
    if (action === "reassign") {
      extra.previous = from;
      extra.option = to;
    }
    if (await ops.send({ action, id: t.id, version: t.revision, reason, ...extra })) setReason("");
  }
  return (
    <details open={t.can_vote} className="rounded-xl border p-4">
      <summary className="cursor-pointer">
        <span className="ml-1 font-semibold">
          {b.applicant} · {translate(t.kind)}
        </span>{" "}
        <Status state={t.state === "approved" ? "decisionPassed" : t.state} />
        {t.copied && <span className="ml-2 text-xs text-muted-foreground">{translate("cc")}</span>}
        <span className="float-right text-xs text-muted-foreground">{date(t.created_at)}</span>
      </summary>
      <div className="mt-3 space-y-3">
        <p className={hint}>
          {b.template_name} · v{b.version} · {translate("untilShort")} {date(t.end)}
        </p>
        {b.steps && (
          <>
            {t.kind !== "archive" && t.kind !== "batch" && (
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
                      {translate(pending ? "targetPreview" : "newLimit")}
                    </dt>
                    <dd className="mt-1 text-lg font-semibold tabular-nums">
                      {proposed === null ? "—" : money(b.old + proposed)}
                    </dd>
                  </div>
                </dl>
                {proposed !== null && b.delta !== proposed && (
                  <p className="mt-2 text-sm">{translate("requested", { amount: money(b.delta) })}</p>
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
              <div className="rounded-lg bg-muted/40 p-3">
                <b>{translate("execution")}</b>
                <p>
                  {translate("executionCounts", {
                    applied: t.execution.applied,
                    scheduled: t.execution.scheduled,
                    failed: t.execution.failed,
                    remaining: Math.max(
                      0,
                      (b.size ?? 0) -
                        t.execution.applied -
                        t.execution.scheduled -
                        t.execution.failed -
                        (t.execution.expired ?? 0),
                    ),
                  })}
                </p>
                {!!t.execution.expired && (
                  <p className={hint}>{translate("expiredGrants", { n: t.execution.expired })}</p>
                )}
                {!!t.execution.batches?.length && (
                  <p className={hint}>
                    {translate("executionRefs")} · {t.execution.batches.map((id) => id.slice(0, 8)).join(" / ")}
                  </p>
                )}
              </div>
            )}
            {pending && node && (
              <p className={hint}>
                {translate("assignees")} ·{" "}
                {reviewerNames(
                  ops.org,
                  node.reviewers.filter(
                    (id) => !(b.votes ?? []).some((v) => v.step === b.index && v.by === id && v.action === "approve"),
                  ),
                  translate("hiddenReviewer"),
                )}
              </p>
            )}
            <div className="flex flex-wrap gap-2">
              {b.steps.map((step, i) => (
                <span
                  className={i === b.index ? "rounded-md bg-primary/10 p-2 text-primary" : "rounded-md bg-muted p-2"}
                  key={i}
                >
                  {i + 1} · {step.name} · {translate(step.mode)} ·{" "}
                  {(b.votes ?? []).filter((v) => v.step === i && v.action === "approve").length}/{step.reviewers.length}
                </span>
              ))}
            </div>
            {t.kind === "batch" && (
              <p className="font-semibold">
                {translate("batchHead", { name: b.title ?? "", n: b.size ?? 0, amount: money(b.delta) })}
              </p>
            )}
            <p className="break-words">{b.reason}</p>
            {b.votes?.map((v, i) => (
              <p key={i} className="break-words border-l-2 pl-3 text-sm">
                {date(v.at)} · {ops.org.members?.find((m) => m.id === v.by)?.name || v.by.slice(0, 8)} ·{" "}
                {translate(v.action)} · {v.reason}
              </p>
            ))}
          </>
        )}
        {locked && (
          <p className="rounded-lg bg-destructive/5 p-3 text-destructive">
            {translate("executionError")} {b.failure}
          </p>
        )}
        {(t.can_vote || canAssign || ((pending || locked) && t.mine) || (t.can_manage && locked && !t.mine)) && (
          <label className={column}>
            {translate("reason")}
            <Input maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
        )}
        {t.can_vote && t.kind === "increase" && (
          <p className={hint}>{translate(canChooseIncrease(t) ? "partialTip" : "amountLocked")}</p>
        )}
        {canChooseIncrease(t) && (
          <div className="flex flex-wrap items-end gap-2">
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
        {proposed === null && canChooseIncrease(t) && (
          <p role="alert" className="text-sm text-destructive">
            {translate("invalidIncrease", { max: money(b.delta) })}
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {t.can_vote && (
            <>
              <Button disabled={!reason.trim() || proposed === null} onClick={() => act("approve")}>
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
        {canAssign && (
          <details>
            <summary className="cursor-pointer">{translate("reassign")}</summary>
            <div className="mt-3 flex flex-wrap gap-2">
              <MonthlySelect aria-label={translate("from")} value={from} onChange={(e) => setFrom(e.target.value)}>
                <option value="">{translate("from")}</option>
                {node.reviewers.map((id) => (
                  <option key={id} value={id}>
                    {ops.org.members?.find((m) => m.id === id)?.name || id.slice(0, 8)}
                  </option>
                ))}
              </MonthlySelect>
              <MonthlySelect aria-label={translate("to")} value={to} onChange={(e) => setTo(e.target.value)}>
                <option value="">{translate("to")}</option>
                {ops.org.members?.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </MonthlySelect>
              <Button disabled={!reason.trim() || !from || !to} onClick={() => act("reassign")}>
                {translate("reassign")}
              </Button>
            </div>
          </details>
        )}
      </div>
    </details>
  );
}
/** 汇总我的申请、待审批与只读抄送。每次切换只过滤后端明确返回的单据。 */
export function Inbox(ops: Operations) {
  const { s: translate } = useStudioText(),
    [tab, setTab] = useState("total");
  const tickets = ops.data.tickets;
  const list = tickets.filter(
    (t) =>
      tab === "total" || (tab === "vote" && t.can_vote) || (tab === "mine" && t.mine) || (tab === "cc" && t.copied),
  );
  return (
    <section className={box}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-base font-semibold">
          <InboxIcon size={19} className="text-primary" />
          {translate("requests")}
        </h3>
        <Button variant="outline" onClick={ops.refresh}>
          {translate("refresh")}
        </Button>
      </div>
      <div className="flex flex-wrap gap-2">
        {["total", "vote", "mine", "cc"].map((k) => (
          <Button size="sm" key={k} variant={k === tab ? "default" : "outline"} onClick={() => setTab(k)}>
            {translate(k)}
          </Button>
        ))}
      </div>
      {list.length ? (
        list.map((t) => <TicketCard key={t.id + t.revision} ticket={t} ops={ops} />)
      ) : (
        <p className="rounded-xl bg-muted/40 p-6 text-center text-muted-foreground">{translate("emptyInbox")}</p>
      )}
    </section>
  );
}
