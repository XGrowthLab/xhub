"use client";
import { planDelivery } from "./usePlanTime";
import { useState } from "react";
import { ArrowRight, CalendarDays, ClipboardList, Search, Layers3, Plus, FilePenLine, Wallet } from "lucide-react";
import { useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { monthlyFormState } from "./formState";
import { useStudioText } from "./studio";
import { MonthlyEmptyState } from "./MonthlyLayout";
import { MonthlySelect } from "./MonthlyControls";
import type { MonthlyForm, MonthlyOrganization } from "./types";

/** 将方案的团队范围翻译为已授权名称。局部授权和指定名单不得被误标为全员，单期展示人数以发布快照为准。 */
export function planAudience(f: MonthlyForm, org: MonthlyOrganization, s: ReturnType<typeof useStudioText>["s"]) {
  const ids = f.team_ids ?? [];
  const names = ids.map((id) => org.teams.find((x) => x.id === id)?.name).filter(Boolean);
  if (f.audience_limited || names.length !== ids.length) return names.join(" · ") || s("visibleScope");
  if (names.length)
    return f.user_ids?.length ? s("teamSubset", { team: names.join(" · "), n: f.user_ids.length }) : names.join(" · ");
  return f.user_ids?.length ? s("bundlePeople", { n: f.user_ids.length }) : s("everyTeam");
}

const statusColor = {
  open: "bg-emerald-500/10 text-emerald-800 dark:text-emerald-300",
  draft: "bg-amber-500/10 text-amber-800 dark:text-amber-300",
  scheduled: "bg-primary/10 text-primary",
  closed: "bg-muted text-muted-foreground",
  voided: "bg-muted text-muted-foreground",
};

/** 管理列表优先呈现正在经办的草稿、开放和待开放的方案，其次是截止和作废项。仅按授权选择过滤，不读取员工名单。 */
export function visiblePlans(
  forms: MonthlyForm[],
  org: MonthlyOrganization,
  now: number,
  { term, filter }: { term: string; filter: string },
) {
  const text = term.toLowerCase().trim();
  const order = ["draft", "open", "scheduled", "closed", "voided"];
  const teams = new Map(org.teams.map((t) => [t.id, t.name]));
  return forms
    .filter(
      (f) =>
        f.organization_id === org.id &&
        (!filter || monthlyFormState(f, now) === filter) &&
        (!text ||
          [f.title, f.month, ...(f.team_ids ?? []).map((id) => teams.get(id))].some((x) =>
            x?.toLowerCase().includes(text),
          )),
    )
    .sort(
      (a, b) =>
        order.indexOf(monthlyFormState(a, now)) - order.indexOf(monthlyFormState(b, now)) ||
        Date.parse(b.opens_at) - Date.parse(a.opens_at),
    );
}

/** 方案首页。接收范围内的方案列表和授权后的操作回调，标题或团队检索只在当前组织内生效。
 * 一次显示十项，保留回到列表时的筛选。按钮不执行任何写操作，详情与发布由父组件负责。 */
export function PlanIndex({
  forms,
  org,
  now,
  open,
  create,
  library,
  schedule,
  options,
}: {
  forms: MonthlyForm[];
  org: MonthlyOrganization;
  now: number;
  open: (id: string) => void;
  create?: () => void;
  library?: () => void;
  schedule?: () => void;
  options?: () => void;
}) {
  const t = useT(),
    { s, date } = useStudioText();
  const [term, find] = useState(""),
    [filter, change] = useState(""),
    [limit, more] = useState(10);
  const visible = visiblePlans(forms, org, now, { term, filter });
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          {create && (
            <Button onClick={create}>
              <Plus />
              {s("newBundle")}
            </Button>
          )}
          {library && (
            <Button variant="outline" onClick={library}>
              <Layers3 />
              {s("reuse")}
            </Button>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {schedule && (
            <Button variant="outline" onClick={schedule}>
              <CalendarDays />
              {s("managePeriods")}
            </Button>
          )}
          {options && (
            <Button variant="outline" onClick={options}>
              <Wallet />
              {s("optionSet")}
            </Button>
          )}
        </div>
      </div>
      <section className="overflow-hidden rounded-2xl border bg-card shadow-sm">
        <div className="flex flex-wrap items-center gap-3 border-b p-4 sm:px-5">
          <h2 className="mr-auto text-base font-semibold">
            {s("planList")}{" "}
            <span className="ml-1.5 rounded-md bg-muted px-2 py-1 text-sm font-medium tabular-nums">
              {visible.length}
            </span>
          </h2>
          <MonthlySelect
            aria-label={s("planStatus")}
            value={filter}
            onChange={(e) => {
              change(e.target.value);
              more(10);
            }}
          >
            {["", "draft", "scheduled", "open", "closed", "voided"].map((key) => (
              <option value={key} key={key}>
                {key ? t("monthlyForms.status." + key) : s("allStates")}
              </option>
            ))}
          </MonthlySelect>
          <div className="relative w-full sm:w-72">
            <Search aria-hidden className="absolute left-3 top-3 size-4 text-muted-foreground" />
            <Input
              type="search"
              aria-label={s("planSearch")}
              placeholder={s("planSearch")}
              className="h-10 pl-9"
              value={term}
              onChange={(e) => {
                find(e.target.value);
                more(10);
              }}
            />
          </div>
        </div>
        {!visible.length ? (
          <MonthlyEmptyState
            icon={ClipboardList}
            title={s(forms.length ? "bundleNone" : "noPlans")}
            description={create && !forms.length ? s("startPlan") : undefined}
            action={
              forms.length ? (
                <Button
                  variant="outline"
                  onClick={() => {
                    find("");
                    change("");
                  }}
                >
                  {s("clearView")}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <ul className="divide-y">
            {visible.slice(0, limit).map((f) => {
              const state = monthlyFormState(f, now);
              const draft = state === "draft";
              const mode = planDelivery(f);
              const timeLabel = mode ? { manualMode: "manualLabel", autoMode: "autoLabel" }[mode] : "periodLabel";
              return (
                <li key={f.id}>
                  <button
                    type="button"
                    onClick={() => open(f.id)}
                    className="group grid w-full min-w-0 items-center gap-3 px-4 py-4 text-left text-sm transition-colors hover:bg-muted/40 focus-visible:outline-primary focus-visible:-outline-offset-2 sm:px-5 sm:py-5 lg:grid-cols-[minmax(0,1fr)_minmax(15rem,0.92fr)_auto]"
                  >
                    <div className="min-w-0 space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className={"shrink-0 rounded-md px-2 py-1 text-xs font-medium " + statusColor[state]}>
                          {t("monthlyForms.status." + state)}
                        </span>
                        <strong className="text-base font-semibold [overflow-wrap:anywhere]">{f.title}</strong>
                      </div>
                      <span className="block break-words text-muted-foreground">
                        {planAudience(f, org, s)}
                        {!draft && !f.user_ids?.length && !f.audience_limited && f.participant_count != null && (
                          <> · {s("issuedPeople", { n: f.participant_count })}</>
                        )}
                      </span>
                    </div>
                    <div className="space-y-1.5 leading-5 tabular-nums">
                      <p className="text-muted-foreground">{s("closeLabel", { date: date(f.closes_at) })}</p>
                      <p className={f.linked ? "font-medium" : "text-muted-foreground"}>
                        {f.linked ? s(timeLabel, { date: date(f.period_start) }) : s("noGrant")}
                      </p>
                    </div>
                    <span className="flex items-center gap-1.5 font-medium text-primary">
                      {draft && <FilePenLine className="size-4" />}
                      {s(draft ? "continuePlan" : "openResults")}
                      <ArrowRight className="size-4 motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5" />
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {visible.length > limit && (
          <div className="flex justify-center border-t p-3">
            <Button variant="ghost" onClick={() => more((n) => n + 10)}>
              {s("morePlans")}
            </Button>
          </div>
        )}
      </section>
    </>
  );
}
