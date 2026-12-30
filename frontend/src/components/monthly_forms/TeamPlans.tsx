"use client";
import { ChoiceName, displayChoices } from "./PlanPresentation";
import { useState } from "react";
import { useI18n } from "@/i18n";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MonthlySelect } from "./MonthlyControls";
import { PlanDateFields, usePlanWindow } from "./PlanDates";
import { wallISO, wallInput } from "./zone";
import { calendarRanges, selectWindow, windowKey, useStudioText, box, column, hint, type Operations } from "./studio";
import type { MonthlyForm } from "./types";

import { canOpenPools } from "./quotaAccess";
import { draftRisks } from "./dispatchChecks";
import { teamColumn } from "./teamExtra";
/** 以已发布表单或模板快照展示真实选项。网关额度与团队额度在选项文字下方对齐。金额缺失、金额为零、默认项各自独立，备注和报销要求保留原文。
 * 总览与关联草稿按选项组口径展示团队额外金额，历史不足额组仍显示计入总额；不将报销上限并入网关额度，也不修改表单。
 */
export function PlanOptions({ options, defaultID }: { options: MonthlyForm["options"]; defaultID?: string }) {
  const { s: translate, money } = useStudioText();
  const { t } = useI18n();
  const labels = displayChoices(options);
  const team = teamColumn(options);
  const showAmounts = options.some((o) => o.amount_usd != null);
  // 简短问卷保持紧凑。若有金额或说明，整组选项采用相同宽度，便于比较。
  const hasDetails = options.some((o) => {
    const hasReimbursement = o.reimbursement_text || o.reimbursement_usd != null;
    return o.note || hasReimbursement || o.pool_usd != null;
  });
  return (
    <ul
      className={
        showAmounts || hasDetails
          ? "grid gap-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,14rem),1fr))]"
          : "flex flex-wrap gap-3"
      }
    >
      {options.map((o, index) => (
        <li
          key={o.id}
          className={`grid min-w-0 max-w-full grid-cols-1 grid-rows-[1fr_auto_auto] items-start gap-y-1.5 rounded-xl border bg-background p-3 text-sm ${showAmounts || hasDetails ? "w-full" : "w-fit"}`}
        >
          <div className="flex flex-wrap items-center gap-1.5 break-words [overflow-wrap:anywhere]">
            <ChoiceName choice={labels[index]} />
            {o.id === defaultID && (
              <span className="rounded-md bg-emerald-500/10 px-2 py-0.5 text-xs font-medium text-emerald-800 dark:text-emerald-300">
                {translate("def")}
              </span>
            )}
          </div>
          {showAmounts && (
            <span className="flex flex-wrap items-center gap-x-2 text-muted-foreground">
              {translate("gateway")}
              <span className="font-semibold tabular-nums text-foreground [overflow-wrap:anywhere]">
                {o.amount_usd == null ? "—" : money(o.amount_usd)}
              </span>
            </span>
          )}
          {team.values[index] != null && (
            <span className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
              {translate(team.label)}
              <span className="font-medium tabular-nums text-foreground">{money(team.values[index])}</span>
            </span>
          )}
          {(o.note || o.reimbursement_text || o.reimbursement_usd != null) && (
            <div className="space-y-0.5 whitespace-pre-wrap text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]">
              {o.note && <p>{o.note}</p>}
              {o.reimbursement_usd != null && (
                <p>{t("monthlyForms.reimburseDisplay", { amount: money(o.reimbursement_usd) })}</p>
              )}
              {o.reimbursement_text && (
                <p>
                  <span className="mr-2 font-medium">{translate("reimbursement_text")}</span>
                  {o.reimbursement_text}
                </p>
              )}
            </div>
          )}
        </li>
      ))}
      {!defaultID && <li className="w-full text-xs text-muted-foreground">{translate("noDef")}</li>}
    </ul>
  );
}

/** 对比已绑定草稿与本次手填或选择的起止时间，按绝对时刻判断。仅日期变化时提示重新关联，不覆盖草稿或已发布表单。 */
export function draftDatesChanged(form: MonthlyForm, next?: string, end?: string) {
  return (
    form.status === "draft" &&
    !!form.linked &&
    !!next &&
    !!end &&
    (Date.parse(form.period_start) !== Date.parse(next) || Date.parse(form.period_end) !== Date.parse(end))
  );
}

/** 为草稿和发布复核显示团队容量不足的估算。使用当前授权数据、实际预览人员及选项，缺失数据不推断。
 * 仅有相应团队权限且提供回调时展示核对入口。提醒不代替实际发放时的校验。 */
export function DraftCapacity({
  org,
  form,
  data,
  options = form.options,
  review,
}: Pick<Operations, "org"> & {
  form: MonthlyForm;
  data: Pick<Operations["data"], "pools" | "pool_options">;
  options?: MonthlyForm["options"];
  review?: (team: string) => void;
}) {
  const { s: translate, money } = useStudioText();
  const warnings = draftRisks(org, form, options, [...data.pools, ...(data.pool_options ?? [])]);
  return (
    <>
      {warnings.map((item) => (
        <div
          key={item.id}
          role="alert"
          className="flex flex-wrap gap-3 items-center justify-between rounded-lg bg-amber-500/10 p-3 text-sm text-amber-900 dark:text-amber-200"
        >
          <span className="flex-1 min-w-48">
            {translate("planCapacity", { team: item.name, n: item.count, choice: item.choice, gap: money(item.gap) })}
          </span>
          {review && canOpenPools(org, item.id) && (
            <Button type="button" size="sm" variant="outline" onClick={() => review(item.id)}>
              {translate("checkPool")}
            </Button>
          )}
        </div>
      ))}
    </>
  );
}

/** 在草稿详情直接修改生效及到期时间，受限经办人只能套用已授权日期，保留原有的独立收集转额度方案流程；对已绑定的草稿不重复选人。 */
export function Binding({
  org,
  data: workspace,
  form: target,
  send,
  review,
}: Operations & { form: MonthlyForm; review?: (team: string) => void }) {
  const { s: translate, date } = useStudioText();
  const [tpl, setTpl] = useState(""),
    [until, setUntil] = useState("");
  const [range, pick] = useState("");
  const periods = calendarRanges(workspace);
  const [manual, setManual] = useState(() => ({
    start: target.linked ? wallInput(target.period_start, "Asia/Shanghai") : "",
    end: target.linked ? wallInput(target.period_end, "Asia/Shanghai") : "",
  }));
  const manualWindow = usePlanWindow(manual);
  const selected = org.can_manage_roles
    ? manualWindow
    : selectWindow(periods, range || (target.linked ? windowKey(target.period_start, target.period_end) : ""));
  const data = { ...workspace, next: selected?.next, end: selected?.end };
  const plans = data.templates.filter((t) => t.kind === "plan");
  const plan = plans.find((t) => t.id === tpl);
  const changed = draftDatesChanged(target, data.next, data.end);
  const expiredLimit =
    changed &&
    !!target.change_until &&
    (Date.parse(target.change_until) < Date.parse(data.next!) ||
      Date.parse(target.change_until) > Date.parse(data.end!));
  const assigned = plans.find((t) => t.id === target.template_id);
  return (
    <section className={box}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-semibold">{translate("bindTitle")}</h3>
        <span className="text-sm font-medium text-primary">
          {target.linked && assigned
            ? translate("versionLabel", { name: assigned.name, version: assigned.version })
            : translate("standalone")}
        </span>
      </div>
      <p className={hint}>{translate("bindFlow")}</p>
      <div className="rounded-lg bg-muted/40 p-3 text-sm">
        <b>{translate("periodRange")}</b>
        {org.can_manage_roles ? <PlanDateFields dates={manual} change={setManual} /> : null}
        {!org.can_manage_roles && periods.length > 0 && (
          <MonthlySelect
            aria-label={translate("periodRange")}
            value={selected ? windowKey(selected.next, selected.end) : ""}
            onChange={(e) => pick(e.target.value)}
          >
            <option value="" disabled>
              {translate("chooseWindow")}
            </option>
            {periods.map((w) => (
              <option key={windowKey(w.start, w.end)} value={windowKey(w.start, w.end)}>
                {date(w.start)} — {date(w.end)}
              </option>
            ))}
          </MonthlySelect>
        )}
        {!org.can_manage_roles && !periods.length && <p>{translate("needCalendar")}</p>}
      </div>
      {changed && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl bg-amber-500/10 p-3 text-sm text-amber-900 dark:text-amber-200"
        >
          <span>
            {translate(expiredLimit ? "relinkUntil" : "relinkInfo", {
              from: date(target.period_start),
              to: date(target.period_end),
            })}
          </span>
          {assigned && !expiredLimit && (
            <Button
              type="button"
              size="sm"
              disabled={Date.parse(target.closes_at) > Date.parse(data.next!)}
              onClick={() =>
                send({
                  action: "bind",
                  direct_window: org.can_manage_roles || undefined,
                  form: target.id,
                  start: data.next,
                  end: data.end,
                  template: assigned.id,
                  version: target.revision,
                  until: target.change_until || null,
                })
              }
            >
              {translate("relinkDates")}
            </Button>
          )}
        </div>
      )}
      {!target.linked && plan && (
        <DraftCapacity org={org} form={target} data={workspace} review={review} options={plan.spec.options} />
      )}
      <div className="grid items-end gap-3 sm:grid-cols-2">
        {!target.linked && (
          <>
            <label className={column}>
              {translate("plan")}
              <MonthlySelect value={tpl} onChange={(e) => setTpl(e.target.value)}>
                <option value="">{translate("choose")}</option>
                {plans.map((p) => (
                  <option key={p.id} value={p.id}>
                    {translate("versionLabel", { name: p.name, version: p.version })}
                  </option>
                ))}
              </MonthlySelect>
            </label>
            <label className={column}>
              {translate("until")}
              <Input type="datetime-local" value={until} onChange={(e) => setUntil(e.target.value)} />
            </label>
          </>
        )}
        <Button
          variant={target.linked ? "outline" : "default"}
          disabled={!target.linked && (!plan || !data.next || Date.parse(target.closes_at) > Date.parse(data.next))}
          onClick={() =>
            send({
              action: target.linked ? "unbind" : "bind",
              direct_window: (!target.linked && org.can_manage_roles) || undefined,
              form: target.id,
              start: target.linked ? undefined : data.next,
              end: target.linked ? undefined : data.end,
              template: tpl,
              version: target.revision,
              until: until ? wallISO(until, "Asia/Shanghai") : null,
            })
          }
        >
          {translate(target.linked ? "unbind" : "bind")}
        </Button>
      </div>
      {!target.linked && !plans.length && <p className="mt-3 text-muted-foreground">{translate("noPlanYet")}</p>}
      {data.next && (!target.linked || changed) && Date.parse(target.closes_at) > Date.parse(data.next) && (
        <p className="mt-2 text-destructive">{translate("tooLate")}</p>
      )}
      {plan && !target.linked && (
        <div className="mt-3 space-y-2 rounded-lg bg-primary/5 p-3">
          <p>{translate("replace")}</p>
          <PlanOptions options={plan.spec.options ?? []} defaultID={plan.spec.default} />
        </div>
      )}
    </section>
  );
}
