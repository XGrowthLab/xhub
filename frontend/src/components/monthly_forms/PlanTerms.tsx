"use client";

import { useId } from "react";
import { CalendarRange, UsersRound } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { CreditMonth, IssueDates } from "./CreditMonth";
import { estimateTeams } from "./planScope";
import { useStudioText } from "./studio";
import type { MonthlyForm, MonthlyOrganization } from "./types";

export type GrantDates = { custom: boolean; start: string; end: string };
export type GrantRules = { change: boolean; zero: boolean };

/** 方案的生效时段，与上方填写窗口分开。输入受控的日期、组织月份、校验结果与修改回调。
 * 月份和自定义值分别保留；仅展示当前模式的字段，切换不写入后台。 */
export function GrantTiming({
  dates,
  choose,
  month,
  chooseMonth,
  current,
  period,
  invalid,
}: {
  dates: GrantDates;
  choose: (v: GrantDates) => void;
  month: string;
  chooseMonth: (v: string) => void;
  current: string;
  period?: { next: string; end: string };
  invalid: boolean;
}) {
  const { s } = useStudioText();
  return (
    <section aria-label={s("credits.validity")} className="space-y-3 rounded-xl border p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <CalendarRange aria-hidden className="size-4 text-primary" />
          {s("credits.validity")}
        </h3>
        <div
          role="group"
          aria-label={s("credits.rangeMode")}
          data-count="2"
          className="monthly-segment monthly-switcher"
        >
          {[false, true].map((custom) => (
            <button
              key={String(custom)}
              type="button"
              aria-pressed={dates.custom === custom}
              onClick={() => choose({ ...dates, custom })}
            >
              {s(custom ? "credits.customDates" : "credits.wholeMonth")}
            </button>
          ))}
        </div>
      </div>
      {dates.custom ? (
        <div className="monthly-enter grid gap-3 sm:grid-cols-2">
          {(["start", "end"] as const).map((k) => (
            <label key={k} className="grid min-w-0 gap-1.5 text-sm font-medium">
              {s(k === "start" ? "credits.dateIssue" : "credits.dateEnd")}
              <Input
                className="h-10 min-w-0 bg-background"
                type="datetime-local"
                step={1}
                value={dates[k]}
                onChange={(e) => choose({ ...dates, [k]: e.target.value })}
                required
              />
            </label>
          ))}
        </div>
      ) : (
        <div className="monthly-enter space-y-3">
          <CreditMonth current={current} value={month} change={chooseMonth} />
          {period && <IssueDates start={period.next} end={period.end} />}
        </div>
      )}
      {invalid && (
        <p className="text-sm text-destructive" role="alert">
          {s(dates.custom ? "credits.dateError" : "credits.startsLate")}
        </p>
      )}
    </section>
  );
}

/** 编辑单次发布的申请规则，两个开关互不联动且默认关闭。传入回填状态和截止日，更新只影响当前草稿。
 * 仅开启改选时才显示可选截止，未指定时跟随方案到期；不能把零余额消费误作零额选项。 */
export function GrantSwitches({
  rules,
  choose,
  until,
  setUntil,
  invalid,
}: {
  rules: GrantRules;
  choose: (r: GrantRules) => void;
  until: string;
  setUntil: (v: string) => void;
  invalid: boolean;
}) {
  const { s } = useStudioText();
  const id = useId();
  return (
    <fieldset className="min-w-0 space-y-2.5">
      <legend className="text-sm font-semibold">{s("credits.rules")}</legend>
      <div className="divide-y rounded-xl border px-4">
        {(["change", "zero"] as const).map((k) => {
          const label = s(k === "change" ? "credits.allowChange" : "credits.allowZero");
          return (
            <div key={k} className="py-3">
              <div className="flex items-center justify-between gap-3 text-sm font-medium">
                <label className="flex-1 cursor-pointer" htmlFor={id + k}>
                  {label}
                </label>
                <Switch id={id + k} checked={rules[k]} onCheckedChange={(value) => choose({ ...rules, [k]: value })} />
              </div>
              {k === "change" && rules.change && (
                <div className="monthly-enter mt-3 grid items-center gap-2 sm:grid-cols-[1fr_auto]">
                  <span className="text-sm text-muted-foreground">{s("credits.changeOnce")}</span>
                  <label className="grid min-w-0 gap-1 text-sm font-medium">
                    {s("credits.stopChange")}
                    <Input
                      type="datetime-local"
                      step={1}
                      value={until}
                      aria-invalid={invalid}
                      onChange={(e) => setUntil(e.target.value)}
                    />
                  </label>
                  {invalid && (
                    <p className="text-sm text-destructive sm:col-span-2" role="alert">
                      {s("completeChangeDate")}
                    </p>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </fieldset>
  );
}

/** 在发布确认弹窗显示默认项下的团队拆分。仅使用当前授权名单及团队名称，汇总不产生实际发放。
 * 缺少归属时列出需处理人员；空名单交给原名单组件处理。 */
export function GrantEstimate({ form, org }: { form: MonthlyForm; org: MonthlyOrganization }) {
  const { s, money } = useStudioText();
  const { invalid, rows, total } = estimateTeams(form);
  const teams = new Map(org.teams.map((t) => [t.id, t.name]));
  if (!total || !form.preview?.length) return null;
  return (
    <section className="space-y-2 text-sm" aria-label={s("credits.estimate")}>
      <h3 className="flex flex-wrap items-center gap-2 font-semibold">
        <UsersRound className="size-4 text-primary" aria-hidden />
        {s("credits.estimate")}
        <span className="font-normal text-muted-foreground">
          {form.options.find((o) => o.id === form.default_option_id)?.label}
        </span>
      </h3>
      {!!invalid.length && (
        <div role="alert" className="text-destructive">
          {s("credits.checkMembers", { names: invalid.join(s("credits.separator")) })}
        </div>
      )}
      {rows.length > 0 && (
        <div className="max-h-60 overflow-auto rounded-xl border">
          <table className="w-full text-right text-sm tabular-nums">
            <thead className="sticky top-0 bg-muted text-muted-foreground">
              <tr>
                {["team", "toPeople", "teamAvailable", "sum"].map((k) => (
                  <th key={k} scope="col" className="px-3 py-2 font-medium first:text-left">
                    {s("credits." + k)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y">
              {[...rows, ...(rows.length > 1 ? [{ ...total, team: "" }] : [])].map((r) => (
                <tr key={r.team} className={r.team ? "" : "bg-primary/5 font-semibold"}>
                  <th scope="row" className="px-3 py-2 text-left font-medium [overflow-wrap:anywhere]">
                    {r.team ? teams.get(r.team) ?? s("credits.team") : s("credits.sum")}
                    <span className="ml-1 whitespace-nowrap text-xs text-muted-foreground">
                      {s("credits.personCount", { n: r.count })}
                    </span>
                  </th>
                  <td className="px-3 py-2">{money(r.personal)}</td>
                  <td className="px-3 py-2 font-semibold text-primary">{money(r.shared)}</td>
                  <td className="px-3 py-2">{money(r.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
