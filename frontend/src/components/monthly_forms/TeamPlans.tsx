"use client";
import { useState } from "react";
import { useI18n } from "@/i18n";
import { monthlyFormState } from "./formState";
import { ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MonthlySelect } from "./MonthlyControls";
import { wallISO } from "./zone";
import { useStudioText, box, column, hint, type Operations } from "./studio";
import type { MonthlyForm } from "./types";

/** 按同一个选项编号比较差异，不用标签猜测同名福利。缺少项目与 0 美元分开显示。 */
export function comparePlans(left: MonthlyForm, right: MonthlyForm) {
  const ids = Array.from(new Set([...left.options, ...right.options].map((o) => o.id)));
  return ids.map((id) => {
    const before = left.options.find((o) => o.id === id),
      after = right.options.find((o) => o.id === id);
    return {
      id,
      before,
      after,
      changed:
        !before ||
        !after ||
        before.label !== after.label ||
        before.amount_usd !== after.amount_usd ||
        before.pool_usd !== after.pool_usd ||
        before.note !== after.note ||
        before.reimbursement_text !== after.reimbursement_text ||
        (left.default_option_id === id) !== (right.default_option_id === id),
    };
  });
}
/** 只比较起止时刻完全相同且已绑定的两张表。多周期并存时切换基准后自动收窄候选范围。 */
function PlanComparison({ forms }: { forms: MonthlyForm[] }) {
  const { s: translate, money } = useStudioText(),
    [base, setBase] = useState(""),
    [other, setOther] = useState("");
  const same = (a: MonthlyForm, b: MonthlyForm) =>
    a.id !== b.id && a.period_start === b.period_start && a.period_end === b.period_end;
  const candidates = forms.filter((f) => forms.some((g) => same(f, g)));
  const a = candidates.find((f) => f.id === base) ?? candidates[0];
  if (!a) return null;
  const peers = candidates.filter((f) => same(a, f)),
    b = peers.find((f) => f.id === other) ?? peers[0];
  return (
    <details className="rounded-xl border bg-muted/20 p-3">
      <summary className="cursor-pointer font-medium text-primary">{translate("diffPlan")}</summary>
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        <label className={column}>
          {translate("baseline")}
          <MonthlySelect
            value={a.id}
            onChange={(e) => {
              setBase(e.target.value);
              setOther("");
            }}
          >
            {candidates.map((f) => (
              <option key={f.id} value={f.id}>
                {f.month} · {f.title}
              </option>
            ))}
          </MonthlySelect>
        </label>
        <label className={column}>
          {translate("comparePlan")}
          <MonthlySelect value={b.id} onChange={(e) => setOther(e.target.value)}>
            {peers.map((f) => (
              <option key={f.id} value={f.id}>
                {f.title}
              </option>
            ))}
          </MonthlySelect>
        </label>
      </div>
      {comparePlans(a, b).map(({ id, before, after, changed }) => (
        <div
          key={id}
          className={"mt-2 grid grid-cols-2 gap-2 rounded-lg p-2 " + (changed ? "bg-primary/5" : "bg-card")}
        >
          {[before, after].map((o, i) => (
            <div key={i} className="break-words">
              {o ? (
                <>
                  <span>{o.label}</span>{" "}
                  {o.id === (i ? b : a).default_option_id && (
                    <span className="text-xs text-primary">{translate("def")}</span>
                  )}
                  <b className="block tabular-nums">{money(o.amount_usd ?? 0)}</b>
                  <p className="text-xs text-muted-foreground">
                    {o.reimbursement_text} {o.note}
                  </p>
                  {o.pool_usd != null && (
                    <small>
                      {translate("pool")} {money(o.pool_usd)}
                    </small>
                  )}
                </>
              ) : (
                <span className="text-muted-foreground">{translate("invalidCountry")}</span>
              )}
            </div>
          ))}
        </div>
      ))}
    </details>
  );
}
/** 将已发布的周期表单与尚未发布的草稿分组。仅收集的已发布表单或作废表单不能参与发放对比，未绑定草稿由上层限定至下期。 */
export function groupPeriodForms(forms: MonthlyForm[]) {
  const valid = forms.filter((f) => f.studio && !f.voided);
  return {
    published: valid.filter((f) => f.linked && f.status === "published"),
    drafts: valid.filter((f) => f.status === "draft"),
  };
}
/** 对照同一周期中各范围、选项和默认值。只允许关联未发布草稿，发布后保留版本快照。 */
export function Binding({
  org,
  data,
  forms,
  form,
  send,
  openForm,
}: Operations & { form?: MonthlyForm; openForm?: (id: string) => void }) {
  const { s: translate, date, money } = useStudioText();
  const [id, setID] = useState(""),
    [tpl, setTpl] = useState(""),
    [until, setUntil] = useState("");
  const plans = data.templates.filter((t) => t.kind === "plan");
  const { t } = useI18n();
  const { published, drafts: pending } = groupPeriodForms(form ? [form] : forms);
  const drafts = pending.filter((f) => (f.permissions ?? org.permissions).includes("cycle.confirm"));
  const target = drafts.find((f) => f.id === (form?.id || id)) ?? drafts.find((f) => !f.linked) ?? drafts[0];
  const linked = form && form.linked ? [form] : published;
  const range = data.next ? date(data.next) + " — " + date(data.end) : translate("noCycle");
  const emptyTarget = pending.length > 0 ? "draftReady" : "noDraft";
  const plan = plans.find((t) => t.id === tpl);
  /** 切换目标草稿后清空上一份的版本和截止日，防止误绑。 */
  function selectDraft(value: string) {
    setID(value);
    setTpl("");
    setUntil("");
  }
  return (
    <section className={box}>
      {form ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-base font-semibold">{translate("draftPlan")}</h3>
          <span className="text-sm font-medium text-primary">
            {form.linked ? date(form.period_start) + " — " + date(form.period_end) : range}
          </span>
        </div>
      ) : (
        <div className="space-y-1">
          <h3 className="text-base font-semibold">{translate("periodForms", { n: linked.length })}</h3>
          {data.next ? (
            <ol aria-label={translate("setupSteps")} className="flex flex-wrap items-center gap-2 pt-2 text-sm">
              {["planDraftStep", "planBindStep", "planCollectStep", "planIssueStep"].map((key, i) => (
                <li key={key} className="inline-flex items-center gap-2 text-muted-foreground">
                  {i > 0 && (
                    <span aria-hidden className="text-muted-foreground/50">
                      →
                    </span>
                  )}
                  <span className="inline-flex size-5 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary">
                    {i + 1}
                  </span>
                  {translate(key)}
                </li>
              ))}
            </ol>
          ) : (
            <p className={hint}>{translate("planIntro")}</p>
          )}
        </div>
      )}
      {!linked.length && !form && (
        <p className="rounded-lg bg-muted/50 p-4">{translate(data.next ? emptyTarget : "noLinked")}</p>
      )}
      {linked.map((f) => {
        const p = plans.find((t) => t.id === f.template_id);
        return (
          <div
            key={f.id}
            className="grid min-w-0 gap-3 rounded-xl border p-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_auto] md:items-center"
          >
            <div className="min-w-0 space-y-1 break-words">
              <b>
                {f.team_ids?.length
                  ? f.team_ids
                      .map((id) => org.teams.find((t) => t.id === id)?.name || translate("unavailable"))
                      .join(" · ")
                  : translate(f.audience_limited ? "restrictedRange" : "org")}
              </b>
              {f.user_ids?.length ? (
                <span className="ml-2 text-xs">{translate("people", { n: f.user_ids.length })}</span>
              ) : null}
              <p className={hint}>{f.title}</p>
              <span className="inline-flex rounded-md bg-muted/75 px-1.5 py-0.5 text-xs text-muted-foreground">
                {t(`monthlyForms.status.${monthlyFormState(f, data.observedAt)}`)}
              </span>
            </div>
            <div className="min-w-0 space-y-2">
              <p className="font-medium">
                {p ? translate("versionLabel", { name: p.name, version: p.version }) : translate("lockedOptions")}
              </p>
              <div className="flex flex-wrap items-center gap-1.5">
                {f.options.map((o) => (
                  <span
                    className={
                      o.id === f.default_option_id
                        ? "rounded-md bg-primary/10 px-2 py-1 text-xs text-primary"
                        : "rounded-md bg-muted px-2 py-1 text-xs"
                    }
                    key={o.id}
                  >
                    {o.label} {o.amount_usd != null && money(o.amount_usd)}{" "}
                    {f.default_option_id === o.id && translate("def")}
                  </span>
                ))}
                {!f.default_option_id && <span className="text-xs text-muted-foreground">{translate("noDef")}</span>}
              </div>
            </div>
            {openForm && (
              <Button size="sm" variant="outline" onClick={() => openForm(f.id)}>
                {translate(f.status === "draft" ? "openDraft" : "openLinked")}
              </Button>
            )}
          </div>
        );
      })}
      {!form && <PlanComparison forms={linked} />}
      {!form && pending.length > 0 && (
        <details className="rounded-lg border border-dashed px-3 py-2.5" open={!!data.next}>
          <summary className="cursor-pointer text-sm font-medium">
            {translate("unpublishedForms", { n: pending.length })}
          </summary>
          <div className="mt-2 divide-y">
            {pending.map((d) => {
              const tpl = plans.find((p) => p.id === d.template_id);
              const version = tpl
                ? translate("versionLabel", { name: tpl.name, version: tpl.version })
                : translate("lockedOptions");
              return (
                <div key={d.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                  <div className="min-w-0 flex-1 basis-48">
                    <p className="break-words font-medium">{d.title}</p>
                    <p className={hint}>{d.linked ? version : translate("notLinked")}</p>
                  </div>
                  {openForm && (
                    <Button size="sm" variant="outline" onClick={() => openForm(d.id)}>
                      {translate("openDraft")}
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        </details>
      )}
      {target && (form || data.next) && (
        <details className="rounded-xl border p-4" open={Boolean(form) || !linked.length}>
          <summary className="flex cursor-pointer items-center gap-2 font-medium text-primary">
            <ChevronDown size={16} />
            {translate("bindTitle")}
          </summary>
          <p className="mt-2 text-sm leading-6 text-muted-foreground">{translate("mapTip")}</p>
          <div className="mt-4 grid items-end gap-3 sm:grid-cols-2">
            {!form && (
              <label className={column}>
                {translate("draft")}
                <MonthlySelect value={target.id} onChange={(e) => selectDraft(e.target.value)}>
                  {drafts.map((f) => (
                    <option value={f.id} key={f.id}>
                      {f.title}
                    </option>
                  ))}
                </MonthlySelect>
              </label>
            )}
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
                  form: target.id,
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
          {data.next && !target.linked && Date.parse(target.closes_at) > Date.parse(data.next) && (
            <p className="mt-2 text-destructive">{translate("tooLate")}</p>
          )}
          {plan && !target.linked && (
            <p className="mt-3 rounded-lg bg-sky-50 p-3 dark:bg-sky-950">
              {translate("replace")}{" "}
              {plan.spec.options?.map((o) => o.label + " " + money(o.amount_usd ?? 0)).join(" · ")}
            </p>
          )}
        </details>
      )}
    </section>
  );
}
