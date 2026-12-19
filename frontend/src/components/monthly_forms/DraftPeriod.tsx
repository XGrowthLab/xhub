import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MonthlySelect } from "./MonthlyControls";
import { PlanOptions } from "./TeamPlans";
import { windowKey, useStudioText, type ScheduleRange, type Template } from "./studio";
import type { FormDraft } from "./formState";
import type { MonthlyForm } from "./types";

/** 组合方案及表单草稿共用的额度区。只允许选后台已保存的区间和选项，时间或授权异常在对应字段展示。 */
export function DraftPeriod({
  newLink,
  managePeriods,
  manageOptions,
  ranges,
  period,
  periodKey,
  choosePeriod,
  begins,
  ends,
  tooLate,
  canBind,
  template,
  choosePlan,
  options,
  until,
  setUntil,
  invalidLimit,
  form,
  plan,
  draft,
}: {
  newLink: boolean;
  managePeriods?: () => void;
  manageOptions?: () => void;
  ranges: ScheduleRange[];
  period?: { next: string; end: string };
  periodKey: string;
  choosePeriod: (s: string) => void;
  begins?: string;
  ends?: string;
  tooLate: boolean;
  canBind: boolean;
  template: string;
  choosePlan: (id: string) => void;
  options: Template[];
  until: string;
  setUntil: (s: string) => void;
  invalidLimit: boolean;
  form?: MonthlyForm;
  plan?: Template;
  draft: FormDraft;
}) {
  const { s, date } = useStudioText();
  return (
    <div className="space-y-3 rounded-xl border p-4">
      <div className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="font-semibold">{s("periodRange")}</h4>
          {newLink && managePeriods && (
            <Button size="sm" type="button" variant="outline" onClick={managePeriods}>
              {s("managePeriods")}
            </Button>
          )}
        </div>
        {newLink && ranges.length > 0 && (
          <MonthlySelect
            aria-label={s("periodRange")}
            value={period ? windowKey(period.next, period.end) : ""}
            onChange={(e) => {
              choosePeriod(e.target.value);
            }}
          >
            <option value="" disabled>
              {s("chooseWindow")}
            </option>
            {ranges.map((r) => (
              <option key={windowKey(r.start, r.end)} value={windowKey(r.start, r.end)}>
                {date(r.start)} — {date(r.end)}
              </option>
            ))}
          </MonthlySelect>
        )}{" "}
        {!(newLink && ranges.length > 0) &&
          (begins && ends ? (
            <p className="text-primary font-medium">
              {date(begins)} — {date(ends)}
            </p>
          ) : (
            <p role="alert" className="text-amber-700 dark:text-amber-300">
              {s("needCalendar")}
            </p>
          ))}
        {periodKey && newLink && !period && (
          <p className="text-destructive text-sm" role="alert">
            {s("expiredWindow")}
          </p>
        )}
      </div>
      {newLink && (
        <>
          {tooLate && (
            <p role="alert" className="text-sm text-destructive">
              {s("closeEarlier")}
            </p>
          )}
          {!canBind && (
            <p role="alert" className="text-sm text-destructive">
              {s("scopeFirst")}
            </p>
          )}
          <div className="grid gap-2 text-sm font-medium">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span>{s("optionSet")}</span>
              {manageOptions && (
                <Button size="sm" type="button" variant="outline" onClick={manageOptions}>
                  {s("editOptions")}
                </Button>
              )}
            </div>
            <MonthlySelect aria-label={s("optionSet")} value={template} onChange={(e) => choosePlan(e.target.value)}>
              <option value="">{s("choosePlan")}</option>
              {options.map((o) => (
                <option key={o.id} value={o.id}>
                  {s("versionLabel", { name: o.name, version: o.version })}
                </option>
              ))}
            </MonthlySelect>
          </div>
          {!options.length && <p className="text-sm text-muted-foreground">{s("planFirst")}</p>}
          <label className="grid gap-2 text-sm">
            {s("formUntil")}
            <Input type="datetime-local" step={1} value={until} onChange={(e) => setUntil(e.target.value)} />
          </label>
          {invalidLimit && (
            <p role="alert" className="text-sm text-destructive">
              {s("invalidUntil")}
            </p>
          )}
        </>
      )}
      {(form?.template_id || plan) && (
        <PlanOptions
          options={plan?.spec.options ?? draft.options}
          defaultID={plan ? plan.spec.default : draft.default_option_id}
        />
      )}
    </div>
  );
}
