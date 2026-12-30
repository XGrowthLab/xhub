"use client";
import { useQuery } from "@tanstack/react-query";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { MonthlyErrorNotice } from "./MonthlyControls";
import { useState, type FormEvent } from "react";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MonthlySelect } from "./MonthlyControls";
import { ReviewPath, RaiseRequest } from "./CreditActions";
import { additions } from "./planScope";
import { choiceGap } from "./credit";
import { ChoiceName, displayChoices } from "./PlanPresentation";
import { Status } from "./DispatchBoard";
import { box, column, hint, covers, useStudioText, type Operations } from "./studio";
import type { MonthlyForm } from "./types";

/** 显示当前用户在该方案中的选择、已发额度与改选入口。使用工作区的原团队余额预判，不能把新团队的余额用于旧方案。
 * 接收工作区、表单和本人编号，返回实际方案余额与允许的操作。提额按表单锁定，改选只变更原选项。
 * 预览失败后隐藏旧成功路径，重新预览通过后才能沿用模板，提交仍由后台核验。 */
export function MyPlan(ops: Operations & { form: MonthlyForm; user?: string }) {
  const { form, data, user, org, send, accessToken } = ops;
  const [raising, setRaising] = useState(false);
  const { s: translate, date, money } = useStudioText(),
    [preferred, setKind] = useState("change"),
    [amount, setAmount] = useState(""),
    [reason, setReason] = useState(""),
    [option, setOption] = useState("");
  const r = data.rows.find((r) => r.form === form.id && r.user === user);
  const monthly = !!data.wallet;
  const routes = data.request_routes;
  const canChange =
    !!routes?.change?.includes(form.id) &&
    form.options.length > 1 &&
    (!form.plan_scoped || form.allow_change) &&
    (!form.change_until || Date.parse(form.change_until) > data.observedAt);
  const legacyRaise =
    !monthly && !!routes?.increase?.includes(form.id) && !!r && covers(org, "quota.request", r.team) && r.amount > 0;
  const kind = legacyRaise && (!canChange || preferred === "increase") ? "increase" : "change";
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
  const line = data.wallet?.mine.find(
    (item) => item.form === form.id && item.state === "applied" && item.kind === "plan",
  );
  const extra = additions(data.wallet, form.id);
  const activeTeam = !!line && data.wallet?.team === r.team && line.team === r.team;
  // 资格和余额必须来自同一份有效方案。额度为零仍可查看不足提示，缺少余额时不能改用通用额度。
  const canRaise =
    routes?.personal &&
    activeTeam &&
    line.can_increase &&
    line.plan_available != null &&
    Date.parse(line.ends) > data.observedAt &&
    r.state === "applied";
  const changeEntry = canChange && (!form.plan_scoped || activeTeam);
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
    // 旧周期按实际个人余额结转，不包含模板额外贡献，不能从通用余额中多收一次。
    kind === "change" && !!form.quota_month && data.wallet?.team === r.team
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
    <section className={box} aria-label={monthly ? form.title : undefined}>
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
      {raising && canRaise && !submitting && data.wallet && (
        <RaiseRequest ops={{ ...ops, wallet: data.wallet }} initialForm={form.id} close={() => setRaising(false)} />
      )}
      {r.state === "applied" && !(monthly && changed) && (changeEntry || legacyRaise) && (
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
                  {changeEntry && <option value="change">{translate("change")}</option>}
                  {legacyRaise && <option value="increase">{translate("increase")}</option>}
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
                        className="grid min-w-0 cursor-pointer grid-cols-[auto_1fr] items-center gap-2 rounded-xl border p-3 has-[:checked]:border-primary/60 has-[:checked]:bg-primary/5"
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
                        <b className="col-start-2 tabular-nums text-primary">{money(o.amount_usd ?? 0)}</b>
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
