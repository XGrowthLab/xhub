"use client";
import { useQuery } from "@tanstack/react-query";
import { useT } from "@/i18n";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { MonthlyErrorNotice } from "./MonthlyControls";
import { useState, type FormEvent } from "react";
import { MonthlyEmptyState } from "./MonthlyLayout";
import { ShieldCheck, ChevronDown, Inbox as InboxIcon, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MonthlySelect } from "./MonthlyControls";
import { ActionDialog, ReviewPath, RaiseRequest } from "./CreditActions";
import { additions } from "./planScope";
import { choiceGap } from "./credit";
import { ChoiceName, displayChoices } from "./PlanPresentation";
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

/** 显示当前用户在该方案中的选择、已发额度与改选入口。使用工作区的原团队余额预判，不能把新团队的余额用于旧方案。
 * 接收工作区、表单和本人编号，返回实际方案余额与允许的操作。提额按表单锁定，改选只变更原选项。
 * 预览失败后隐藏旧成功路径，重新预览通过后才能沿用模板，提交仍由后台核验。 */
export function MyPlan(ops: Operations & { form: MonthlyForm; user?: string }) {
  const { form, data, user, org, send, accessToken } = ops;
  const [raising, setRaising] = useState(false);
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
  const monthly = !!data.wallet;
  const line = data.wallet?.mine.find(
    (item) => item.form === form.id && item.state === "applied" && item.kind === "plan",
  );
  const extra = additions(data.wallet, form.id);
  const activeTeam = !!line && data.wallet?.team === r.team && line.team === r.team;
  const canRaise = activeTeam && line.can_increase && r.state === "applied";
  const canChange = !monthly || (form.options.length > 1 && (!form.plan_scoped || (activeTeam && form.allow_change)));
  const submitting = data.tickets.some(
    (t) => t.mine && t.kind === "increase" && t.form === form.id && ["pending", "failed"].includes(t.state),
  );
  const codes = displayChoices(form.options);
  const choice = codes[form.options.findIndex((o) => o.id === r.option)];
  const balance = !monthly && r.own && r.state === "applied" ? data.balance : undefined;
  const pending = data.tickets.find(
    (t) => t.form === form.id && t.mine && t.kind === kind && ["pending", "failed"].includes(t.state),
  );
  const changed = data.tickets.some(
    (t) => t.mine && t.form === form.id && t.kind === "change" && t.state === "applied",
  );
  const selected = form.options.find((o) => o.id === option);
  const gap =
    kind === "change" && data.wallet?.team === r.team
      ? choiceGap(
          form.plan_scoped ? line?.plan_available : data.wallet?.requestable,
          form.options.find((o) => o.id === r.option),
          selected,
        )
      : 0;
  const difference = selected?.amount_usd == null ? undefined : selected.amount_usd - r.amount;
  const target = kind === "change" ? difference : Number(amount) || 0;
  const remaining = r.own && target != null ? r.own.total + target - r.own.spend : undefined;
  const over = remaining != null && remaining < -1e-9;
  const closed = form.change_until && Date.parse(form.change_until) <= data.observedAt;
  const limited = kind === "change" && (changed || closed);
  const previousChangeLabel = monthly ? "credits.changeDone" : "alreadyChanged";
  const missingTarget = kind === "change" ? !selected : !(Number(amount) > 0);
  const previewBlocked = route.isFetching || gap > 0 || over || missingTarget;
  const submitBlocked = previewBlocked || route.isError || !reason.trim();
  /** 员工在方案详情中提交改选或旧版提额。仅在所选方案、团队余额和状态可提交时发送请求。
   * 接收表单提交事件并阻止跳转；失败保留选择和理由，成功后清除本次输入。 */
  async function requestChange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (limited || pending || submitBlocked) return;
    if (await send({ action: "submit", kind, form: form.id, reason, template: route.data?.id, ...params })) {
      setReason("");
      setOption("");
      setAmount("");
    }
  }
  // 已生效和过期的月度卡片已有状态与明细，其余状态才需要说明后续动作。
  const showExplanation = !monthly || (r.state !== "applied" && r.state !== "expired");
  const effect = r.state === "applied" ? "currentTip" : "notEffective";
  let explanation = translate(form.linked ? effect : "noGrant");
  if (r.automatic && ["collecting", "scheduled"].includes(r.state))
    explanation = translate("autoAt", { date: date(r.start) });
  if (r.automatic && ["blocked", "failed"].includes(r.state)) explanation = translate("autoBlocked");
  if (r.automatic && r.state === "expired") explanation = translate("expired");
  return (
    <section className={box}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-semibold">{monthly ? form.title : translate("result")}</h3>
        <Status state={r.state === "collecting" && r.source === "self" ? "answered" : r.state} />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        {r.choice ? (
          <>
            {choice ? <ChoiceName choice={choice} /> : <strong>{r.choice}</strong>}
            <span className="rounded-md bg-muted px-2 py-1 text-sm">
              {translate(changed ? "changeSource" : r.source)}
            </span>
            {form.linked && r.option && !(monthly && r.state === "applied" && r.own) && (
              <b className="ml-auto tabular-nums">{money(r.amount)}</b>
            )}
          </>
        ) : (
          translate("noChoice")
        )}
      </div>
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
        showExplanation && <p className={hint}>{explanation}</p>
      )}
      {r.state === "applied" && r.own && (
        <dl className="grid grid-cols-1 gap-2 rounded-xl bg-muted/40 p-4 sm:grid-cols-3">
          <div>
            <dt className={hint}>{translate(monthly ? "credits.newPlan" : "limitNow")}</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums">{money(r.own.total + extra.amount)}</dd>
            {extra.amount > 0 && (
              <p className={hint}>{translate("credits.summaryRaise", { amount: money(extra.amount) })}</p>
            )}
          </div>
          <div>
            <dt className={hint}>{translate(monthly ? "credits.planSpend" : "settled")}</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums">{money(r.own.spend + extra.spent)}</dd>
          </div>
          <div>
            <dt className={hint}>{translate(monthly ? "credits.planBalance" : "leftNow")}</dt>
            <dd className="mt-1 text-xl font-semibold tabular-nums text-primary">
              {money(Math.max(0, r.own.total - r.own.spend + extra.amount - extra.spent))}
            </dd>
          </div>
        </dl>
      )}
      {monthly && r.state === "applied" && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {r.end && <p className={hint}>{translate("credits.planEnds", { date: date(r.end) })}</p>}
          {canRaise &&
            (submitting ? (
              <span className="text-sm font-semibold text-primary">{translate("credits.reviewingRaise")}</span>
            ) : (
              <Button type="button" onClick={() => setRaising(true)}>
                {translate("credits.planRequest")}
              </Button>
            ))}
        </div>
      )}
      {raising && canRaise && data.wallet && (
        <RaiseRequest ops={{ ...ops, wallet: data.wallet }} initialForm={form.id} close={() => setRaising(false)} />
      )}
      {r.state === "applied" && canChange && (
        <details>
          <summary className="inline-flex cursor-pointer items-center gap-2 rounded-md border px-3 py-2 font-medium shadow-xs hover:bg-muted">
            <ChevronDown className="size-4" aria-hidden />
            {translate(monthly ? "credits.confirmChange" : "newRequest")}
          </summary>
          <form className="mt-4 grid gap-3 sm:grid-cols-2" onSubmit={requestChange}>
            {!monthly && (
              <label className={column}>
                {translate("trigger")}
                <MonthlySelect value={kind} onChange={(e) => setKind(e.target.value)}>
                  <option value="change">{translate("change")}</option>
                  {covers(org, "quota.request", r.team) && r.amount > 0 && (
                    <option value="increase">{translate("increase")}</option>
                  )}
                </MonthlySelect>
              </label>
            )}
            {monthly && (
              <fieldset className="grid min-w-0 gap-2 sm:col-span-2 sm:grid-cols-2">
                <legend className="mb-2 font-medium">{translate("target")}</legend>
                {form.options.map(
                  (o, i) =>
                    o.id !== r.option && (
                      <label
                        key={o.id}
                        className="flex min-w-0 cursor-pointer items-center gap-2 rounded-xl border p-3 has-[:checked]:border-primary/60 has-[:checked]:bg-primary/5"
                      >
                        <input
                          type="radio"
                          name="replacement"
                          value={o.id}
                          checked={o.id === option}
                          required
                          onChange={() => setOption(o.id)}
                          className="accent-primary"
                        />
                        <ChoiceName choice={codes[i]} />
                        <b className="ml-auto tabular-nums">{money(o.amount_usd ?? 0)}</b>
                      </label>
                    ),
                )}
              </fieldset>
            )}
            {!monthly && kind === "change" && (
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
            )}
            {!monthly && kind !== "change" && (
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
              {r.own && (!monthly || selected) && (
                <div className="grid gap-3 rounded-xl bg-muted/40 p-3 sm:grid-cols-3">
                  <p>
                    {translate(monthly ? "credits.creditBefore" : "baseTotal")}
                    <b className="block tabular-nums">{money(r.own.total)}</b>
                  </p>
                  <p>
                    {translate("spent")}
                    <b className="block tabular-nums">{money(r.own.spend)}</b>
                  </p>
                  <p>
                    {translate(monthly ? "credits.remainingAfter" : "estimate")}
                    <b className="block tabular-nums">{remaining != null ? money(Math.max(0, remaining)) : "—"}</b>
                  </p>
                </div>
              )}
              {gap > 0 && (
                <p role="alert" className="text-destructive">
                  {translate("credits.gap", { amount: money(gap) })}
                </p>
              )}
              {over && (
                <p role="alert" className="text-destructive">
                  {monthly && r.own
                    ? translate("credits.spentBlock", { used: money(r.own.spend), gap: money(-(remaining ?? 0)) })
                    : translate("overLimit")}
                </p>
              )}
              {kind === "change" && selected && (
                <p>
                  {selected.note} {selected.reimbursement_text}
                </p>
              )}
              <p className={hint}>
                {kind === "change"
                  ? translate(monthly ? "credits.changeBy" : "changeRule", {
                      date: date(form.change_until || form.period_end),
                    })
                  : translate("increaseRule")}
              </p>
              {pending && (
                <p>
                  {translate("hasPending")} <Status state={pending.state} />
                </p>
              )}
              {!pending && limited && <p>{translate(changed ? previousChangeLabel : "ended")}</p>}
              {!pending && !limited && (
                <>
                  <label className={column}>
                    {translate("reason")}
                    <Input required maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} />
                  </label>
                  <MonthlyErrorNotice error={route.error} />
                  {route.isSuccess && !route.isFetching && <ReviewPath route={route.data} />}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => void route.refetch()}
                      disabled={previewBlocked}
                    >
                      {translate("flowPreview")}
                    </Button>
                    <Button type="submit" disabled={submitBlocked}>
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
/** 平台特批入口仅由获授权的在审卡片挂载。输入当前快照和写入上下文，返回独立确认框。
 * 禁止沿用普通审批意见、部分金额或改派选择。对话框明示最终结果和跳过范围，服务端复核版本及经办人。 */
function PlatformDecision({ ticket: t, ops }: { ticket: Ticket; ops: Operations }) {
  const { s, money } = useStudioText();
  const [open, setOpen] = useState(false);
  const [decision, setDecision] = useState("");
  const [note, setNote] = useState("");
  const b = t.payload;
  const team = ops.org.teams.find((item) => item.id === t.team)?.name;
  if (!t.can_override || t.state !== "pending" || !b.monthly) return null;
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        onClick={() => {
          setNote("");
          setDecision("");
          setOpen(true);
        }}
      >
        <ShieldCheck aria-hidden />
        {s("override")}
      </Button>
      {open && (
        <ActionDialog
          ops={ops}
          close={() => setOpen(false)}
          title={s("override")}
          valid={!!decision && !!note.trim()}
          destructive={decision === "override_reject"}
          confirm={s(decision === "override_reject" ? "overrideStop" : decision ? "overrideConfirm" : "override")}
          submit={() => ops.send({ id: t.id, version: t.revision, action: decision, reason: note.trim() })}
        >
          <div className="flex flex-wrap items-center gap-2">
            <strong className="break-words text-base">{b.applicant}</strong>
            <span>{s(t.kind)}</span>
            <strong className="ml-auto text-xl tabular-nums">
              {b.accepted > 0 ? "+" : ""}
              {money(b.accepted)}
            </strong>
          </div>
          <div className="grid gap-1 text-sm text-muted-foreground">
            <span>
              {team} {b.title}
            </span>
            {t.kind === "change" && (
              <span>
                {t.before_plan || b.original} → {t.after_plan || b.target}
              </span>
            )}
            {b.delta !== b.accepted && <span>{s("approvedValue", { amount: money(b.accepted) })}</span>}
          </div>
          <div
            role="note"
            className="rounded-xl bg-amber-500/10 p-3 text-sm leading-6 text-amber-900 dark:text-amber-200"
          >
            {t.mine && <strong className="block">{s("overrideOwn")}</strong>}
            {s("overrideRisk")}
          </div>
          <div className="grid grid-cols-2 gap-2">
            {["override_approve", "override_reject"].map((action) => (
              <Button
                type="button"
                key={action}
                variant="outline"
                aria-pressed={decision === action}
                className={
                  action === "override_approve"
                    ? "aria-pressed:border-primary aria-pressed:bg-primary/10 aria-pressed:text-primary"
                    : "aria-pressed:border-destructive aria-pressed:bg-destructive/10 aria-pressed:text-destructive"
                }
                onClick={() => setDecision(action)}
              >
                {s(action === "override_approve" ? "overridePass" : "overrideDeny")}
              </Button>
            ))}
          </div>
          <label className={column}>
            {s("overrideReason")}
            <Input maxLength={1000} value={note} onChange={(event) => setNote(event.target.value)} />
          </label>
        </ActionDialog>
      )}
    </>
  );
}

/** 以单据快照和工作区权限渲染审批卡。首个待审项展开，操作以服务端 can_vote 等逐项控制。
 * 已办记录保留当时的实际节点及经办人。首次同意可批准部分增量，投票带版本，历史信息按需读取。
 */
function TicketCard({ ticket: t, ops, expanded }: { ticket: Ticket; ops: Operations; expanded: boolean }) {
  const [reason, setReason] = useState(""),
    [part, setPart] = useState(""),
    [targets, setTargets] = useState<Record<string, string>>({});
  const replacements = assignmentChanges(t, targets);
  const [assignmentNote, setAssignmentNote] = useState("");
  const override = t.payload.votes?.find((v) => v.action === "override_approve" || v.action === "override_reject");
  const team = ops.org.teams.find((item) => item.id === t.team)?.name;
  const regular =
    t.can_vote ||
    (t.mine && ["pending", "failed"].includes(t.state)) ||
    (t.can_manage && !t.mine && t.state === "failed");
  const { s: translate, date, money } = useStudioText(),
    b = t.payload,
    node = b.steps?.[b.index],
    pending = t.state === "pending",
    locked = t.state === "failed";
  const text = useT();
  const failure =
    b.failure &&
    [
      "credit_insufficient",
      "credit_personal_used",
      "credit_settling",
      "monthly_audience_conflict",
      "credit_change_short",
      "quota_approval_stale",
      "quota_approval_expired",
    ].includes(b.failure)
      ? text("monthlyForms.errors." + b.failure)
      : translate("executionError");
  const monthlyBefore = t.kind === "change" ? "credits.creditBefore" : "credits.balancePre";
  const monthlyAfter = t.kind === "change" ? "credits.creditAfter" : "credits.balancePost";
  const legacyAfter = t.state === "applied" ? "newLimit" : "targetPreview";
  const oldTitle = b.monthly ? monthlyBefore : "oldLimit";
  const targetTitle = b.monthly ? monthlyAfter : legacyAfter;
  const proposed = reviewAmount(t, part);
  const remaining = awaitingVotes(t);
  const visibleAssignees = remaining
    .map((id) => t.people?.[id] || reviewerNames(ops.org, [id], translate("hiddenReviewer")))
    .join(translate("credits.separator"));
  const editable = canChooseIncrease(t);
  const approvalCount = b.votes?.filter((v) => v.action === "approve" && v.step === b.index).length ?? 0;
  // 团队申请独立于查余额授权，单据只展示申请金额；个人与方案继续列出申请时的前后对照。
  const teamRequest = b.monthly && t.kind === "department";
  const showAmounts = !!b.steps?.length && t.kind !== "archive" && t.kind !== "batch" && !teamRequest;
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
      extra.reason = assignmentNote;
    }
    if (await ops.send({ action, id: t.id, version: t.revision, reason, ...extra })) {
      setReason("");
      setTargets({});
      setAssignmentNote("");
    }
  }
  return (
    <details
      open={expanded}
      className="monthly-ticket group/ticket min-w-0 rounded-xl border bg-card open:border-primary/30 open:shadow-sm"
    >
      <summary className="relative cursor-pointer list-none px-4 py-4 pr-10 sm:px-5 sm:pr-12">
        <ChevronDown size={18} aria-hidden className="absolute right-4 top-5 text-muted-foreground" />
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <strong className="min-w-0 break-words text-base font-semibold">{b.applicant}</strong>
          <span className="text-sm font-medium">{translate(t.kind)}</span>
          <Status state={t.state === "approved" ? "decisionPassed" : t.state} />
          {override && <span className="text-sm font-medium text-primary">{translate(override.action)}</span>}
          {(teamRequest || showAmounts) && (
            <strong className="ml-auto text-xl tabular-nums tracking-tight text-primary">
              {proposed !== null && proposed > 0 ? "+" : ""}
              {proposed === null ? "—" : money(proposed)}
            </strong>
          )}
        </div>
        <div className="mt-1.5 flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm text-muted-foreground">
          {team && <span>{team}</span>}
          {b.monthly && b.title && t.kind !== "batch" && <span className="min-w-0 break-words">{b.title}</span>}
          {pending && node ? (
            <>
              <span className="ml-auto font-medium text-foreground">
                {t.can_vote ? (
                  <span className="text-primary">{translate(t.mine ? "credits.self" : "yourDecision")}</span>
                ) : (
                  translate("assignees")
                )}
                {(!t.can_vote || node.mode !== "single") && (
                  <strong className="ml-2 break-words">{visibleAssignees}</strong>
                )}
              </span>
            </>
          ) : (
            <span className="ml-auto">{date(t.created_at)}</span>
          )}
        </div>
      </summary>
      <div className="monthly-enter space-y-4 px-4 pb-4 sm:px-5 sm:pb-5">
        {pending && node && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t pt-3 text-sm">
            <span className="font-semibold">{translate("currentNode", { n: b.index + 1, name: node.name })}</span>
            {node.mode !== "single" && (
              <>
                <span className="text-muted-foreground">{translate(node.mode)}</span>
                <span className="font-medium text-primary">
                  {translate("votedCount", { n: approvalCount, total: node.reviewers.length })}
                </span>
              </>
            )}
            <span className="ml-auto text-muted-foreground">
              {translate("untilShort")} {date(t.end)}
            </span>
          </div>
        )}
        {t.state === "transferred" && (
          <p className="rounded-lg bg-muted/60 px-3 py-2 text-sm">{translate("credits.released")}</p>
        )}
        {b.steps && (
          <>
            {showAmounts && (
              <div className="rounded-xl bg-muted/45 px-4 py-3">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2 tabular-nums">
                  <span className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
                    {translate(oldTitle)}{" "}
                    <strong className="text-base font-medium text-foreground">{money(b.old)}</strong>
                  </span>
                  <span aria-hidden className="text-muted-foreground">
                    →
                  </span>
                  <span className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
                    {translate(targetTitle)}{" "}
                    <strong className="text-base font-semibold text-foreground">
                      {proposed === null ? "—" : money(b.old + proposed)}
                    </strong>
                  </span>
                </div>
                {proposed !== null && b.delta !== proposed && (
                  <p className="mt-2 text-sm font-medium text-amber-800 dark:text-amber-300">
                    {translate("partialGap", { original: money(b.delta), difference: money(b.delta - proposed) })}
                  </p>
                )}
              </div>
            )}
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
        {locked && (
          <p role="alert" className="rounded-lg bg-destructive/5 p-3 text-destructive">
            {failure}
          </p>
        )}
        {regular && (
          <div className="space-y-2 border-t pt-4">
            {t.can_vote && t.kind === "increase" && !editable && <p className={hint}>{translate("amountLocked")}</p>}
            <div className="flex flex-wrap items-start gap-3">
              {editable && (
                <div className="grid min-w-0 flex-1 basis-48 gap-2">
                  <label className={column}>
                    {translate("partial")}
                    <Input
                      placeholder={translate("fullValue", { amount: money(b.delta) })}
                      aria-invalid={proposed === null}
                      type="number"
                      min="0.0001"
                      max={b.delta}
                      step="any"
                      value={part}
                      onChange={(e) => setPart(e.target.value)}
                    />
                  </label>
                  {!b.monthly && pool && pool.available < b.delta && (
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
                <Input
                  placeholder={t.can_vote ? translate("reviewNote") : undefined}
                  maxLength={1000}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
              </label>
              <div className="flex flex-wrap items-center gap-2 self-end">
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
            {editable && <p className="text-sm text-muted-foreground">{translate("partialTip")}</p>}
          </div>
        )}
        {(canAssign || t.can_override) && (
          <div className="flex flex-wrap items-start justify-between gap-2">
            {canAssign && (
              <details className="min-w-0 flex-1 open:basis-full">
                <summary className="cursor-pointer py-2 text-sm font-medium text-muted-foreground">
                  {translate("reassign")}
                </summary>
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
                  <label className={column}>
                    {translate(regular ? "transferReason" : "reason")}
                    <Input
                      value={assignmentNote}
                      maxLength={1000}
                      onChange={(e) => setAssignmentNote(e.target.value)}
                    />
                  </label>
                  <Button
                    className="justify-self-end"
                    disabled={!assignmentNote.trim() || !replacements.length}
                    onClick={() => act("reassign")}
                  >
                    {translate("replaceAction", { n: replacements.length })}
                  </Button>
                </div>
              </details>
            )}
            {proposed === b.accepted ? (
              <PlatformDecision ticket={t} ops={ops} />
            ) : (
              t.can_override && <span className={hint}>{translate("overridePartial")}</span>
            )}
          </div>
        )}
        {!!b.steps?.length && (
          <details className="border-t pt-3 text-sm">
            <summary className="cursor-pointer font-medium text-muted-foreground">{translate("traceRequest")}</summary>
            <p className="my-3 text-sm text-muted-foreground">
              <b className="mr-5 text-foreground">{b.template_name}</b>
              {translate("submittedOn", { date: date(t.created_at) })}
              <span className="mt-1 block">
                {date(t.start)} — {date(t.end)}
              </span>
            </p>
            <ol className="space-y-2">
              {b.steps.map((step, i) => (
                <li key={i} className="rounded-lg border p-3">
                  <strong>
                    <span className="mr-2 text-primary">{i + 1}</span>
                    {step.name}
                  </strong>{" "}
                  <span className="ml-2 rounded-md bg-muted px-2 py-1 text-sm">{translate(step.mode)}</span>
                  {override && i > override.step && (
                    <span className="ml-2 text-muted-foreground">{translate("overrideSkip")}</span>
                  )}
                  {step.mode !== "single" && (
                    <p className="mt-2 text-muted-foreground">
                      {translate(step.mode === "all" ? "allTrial" : "anyTrial")}
                    </p>
                  )}
                  {b.votes
                    ?.filter((v) => v.step === i)
                    .map((v, index) => (
                      <p key={index} className="mt-2 break-words border-l-2 pl-3 text-sm">
                        <b>
                          {v.operator ||
                            t.people?.[v.by] ||
                            reviewerNames(
                              ops.org,
                              [v.by],
                              translate(v === override ? "overrideFallback" : "hiddenReviewer"),
                            )}
                        </b>
                        {v.by === t.requester &&
                          (v.action === "approve" || v.action === "reject" || v === override) && (
                            <span className="ml-2 rounded-md bg-muted px-2 py-1">{translate("credits.selfVoted")}</span>
                          )}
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
/** 汇总我的申请和待审批单据。每次切换只过滤后端明确返回的单据。 */
export function Inbox(ops: Operations & { requestID?: string }) {
  const { s: translate } = useStudioText(),
    [choice, setTab] = useState(""),
    [pendingOnly, setPendingOnly] = useState(false);
  const tickets = ops.data.tickets;
  // 只在自己的单据中处理提交回执。无权定位时按普通入口展示，不能从链接增加可见范围。
  const located = tickets.find((t) => t.mine && t.id === ops.requestID);
  const tab =
    choice ||
    (located
      ? "mine"
      : inboxStart(
          tickets,
          ops.org.permissions.some((p) => p === "quota.review" || p === "quota.increase.review"),
        ));
  const voteCount = tickets.filter((t) => t.can_vote).length;
  const list = tickets.filter((t) => {
    if (tab === "vote") return t.can_vote;
    if (tab === "mine") return t.mine;
    return tab === "total" && (!pendingOnly || t.state === "pending");
  });
  if (tab === "mine" && located) list.sort((l, r) => Number(r === located) - Number(l === located));
  const firstVote =
    tab === "mine" && located
      ? located
      : list.find((item) => item.can_vote) ?? list.find((item) => item.state === "pending");
  return (
    <section className={box}>
      <div className="flex flex-wrap items-center gap-2">
        <div
          role="group"
          aria-label={translate("total")}
          data-count="3"
          className="monthly-segment monthly-switcher w-full sm:w-auto"
        >
          {["vote", "mine", "total"].map((k) => (
            <Button
              size="sm"
              key={k}
              aria-pressed={k === tab}
              variant="ghost"
              className="h-auto min-h-9 min-w-0 flex-wrap gap-1 whitespace-normal px-1 sm:min-w-24 sm:px-3 text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground aria-pressed:shadow-sm"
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
        {tab === "total" && (pendingOnly || tickets.some((t) => t.can_override)) && (
          <label className="inline-flex items-center gap-2 px-1 text-sm">
            <input type="checkbox" checked={pendingOnly} onChange={(e) => setPendingOnly(e.target.checked)} />
            {translate("allPending")}
          </label>
        )}
        <Button className="ml-auto" variant="outline" onClick={ops.refresh}>
          <RefreshCw aria-hidden />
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
              t.revision,
              t.state,
              t.can_override,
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
        <MonthlyEmptyState
          embedded
          icon={InboxIcon}
          title={translate(tab === "vote" ? "noPendingVotes" : "emptyInbox")}
        />
      )}
    </section>
  );
}
