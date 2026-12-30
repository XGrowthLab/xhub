"use client";
import { planDelivery } from "./usePlanTime";
import { PlanAudience, PlanHeading } from "./PlanPresentation";
import { useState } from "react";
import {
  Trash2,
  ArrowRight,
  ClipboardList,
  Search,
  Layers3,
  Plus,
  FilePenLine,
  UsersRound,
  ListChecks,
} from "lucide-react";
import { useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { monthlyFormState } from "./formState";
import { useStudioText } from "./studio";
import { MonthlyEmptyState } from "./MonthlyLayout";
import { useMonthlyPage } from "./MonthlyPager";
import { MonthlySelect } from "./MonthlyControls";
import type { MonthlyForm, MonthlyOrganization } from "./types";

/** 管理列表优先呈现正在经办的草稿、开放和待开放的方案，其次是截止和作废项。仅按授权选择过滤，不读取员工名单。 */
export function visiblePlans(
  forms: MonthlyForm[],
  org: MonthlyOrganization,
  now: number,
  { term, filter }: { term: string; filter: string },
) {
  const text = term.toLowerCase().trim();
  // 已截止的方案还可能在等待发放或使用中，将其排在已过期、已作废方案之前。
  const order = ["draft", "open", "scheduled", "active", "closed", "voided"];
  /** 根据当前时间为筛选后的方案计算排序权重，不更改展示的业务状态。 */
  function rank(form: MonthlyForm) {
    const state = monthlyFormState(form, now);
    return order.indexOf(state === "closed" && form.linked && Date.parse(form.period_end) > now ? "active" : state);
  }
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
    .sort((a, b) => rank(a) - rank(b) || Date.parse(b.opens_at) - Date.parse(a.opens_at));
}

/** 方案首页。接收范围内的方案列表和授权后的操作回调，标题或团队检索只在当前组织内生效。删除按钮独立于打开详情的按钮，仅将管理员选中的草稿传给确认弹窗。
 * 当前与历史方案一起分页，每页五项，筛选覆盖所有页。按钮不执行任何写操作，详情与发布由父组件负责。 */
export function PlanIndex({
  forms,
  org,
  now,
  open,
  remove,
  create,
  library,
  people,
  options,
}: {
  forms: MonthlyForm[];
  org: MonthlyOrganization;
  now: number;
  open: (id: string) => void;
  remove?: (form: MonthlyForm) => void;
  create?: () => void;
  library?: () => void;
  people?: () => void;
  options?: () => void;
}) {
  const t = useT(),
    { s, date } = useStudioText();
  const [term, find] = useState(""),
    [filter, change] = useState("");
  const matching = visiblePlans(forms, org, now, { term, filter });
  const { items, pager } = useMonthlyPage(matching, 5, JSON.stringify([org.id, term, filter]));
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
          {people && (
            <Button variant="outline" onClick={people}>
              <UsersRound />
              {s("managePeople")}
            </Button>
          )}
          {options && (
            <Button variant="outline" onClick={options}>
              <ListChecks />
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
              {matching.length}
            </span>
          </h2>
          <MonthlySelect aria-label={s("planStatus")} value={filter} onChange={(e) => change(e.target.value)}>
            {["", "draft", "scheduled", "open", "closed", "voided"].map((key) => (
              <option value={key} key={key}>
                {key ? t("monthlyForms.status." + key) : s("allStates")}
              </option>
            ))}
          </MonthlySelect>
          <div className="relative w-full sm:w-72">
            <Search aria-hidden className="absolute left-3 top-2.5 size-4 text-muted-foreground" />
            <Input
              type="search"
              aria-label={s("planSearch")}
              placeholder={s("planSearch")}
              className="h-9 pl-9"
              value={term}
              onChange={(e) => find(e.target.value)}
            />
          </div>
        </div>
        {!matching.length ? (
          <MonthlyEmptyState
            embedded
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
            {items.map((f) => {
              const state = monthlyFormState(f, now);
              const draft = state === "draft";
              const viewLabel = state === "open" || state === "closed" ? "viewResponses" : "openResults";
              const mode = planDelivery(f);
              // 转为绝对时刻比较，避免服务端返回的时区或小数位不同导致重复。旧人工发放不能误标为截止即发。
              const sameTime =
                !!f.quota_month && mode === "autoMode" && Date.parse(f.closes_at) === Date.parse(f.period_start);
              const timeLabel = sameTime ? "credits.dateEnd" : mode ?? "planTime";
              return (
                <li key={f.id} className="relative">
                  <button
                    type="button"
                    onClick={() => open(f.id)}
                    className="group grid w-full min-w-0 items-center gap-5 px-4 py-4 text-left text-sm transition-colors hover:bg-muted/40 focus-visible:outline-primary focus-visible:-outline-offset-2 sm:px-5 sm:py-5 xl:grid-cols-[minmax(0,1fr)_minmax(15rem,0.78fr)_auto]"
                  >
                    <span className="min-w-0 space-y-3">
                      <span className="block text-base">
                        <PlanHeading title={f.title} linked={!!f.linked} state={state} />
                      </span>
                      <PlanAudience form={f} org={org} />
                    </span>
                    <span className="grid gap-1.5 tabular-nums">
                      <span className="flex flex-wrap items-baseline gap-x-2">
                        <span className="text-muted-foreground">
                          {s(sameTime ? "credits.dueAndIssue" : "respondBy")}
                        </span>
                        <strong className="font-semibold">{date(f.closes_at)}</strong>
                      </span>
                      {f.linked && (
                        <span className="flex flex-wrap items-baseline gap-x-2">
                          <span className="text-muted-foreground">{s(timeLabel)}</span>
                          <span className="font-medium">{date(sameTime ? f.period_end : f.period_start)}</span>
                        </span>
                      )}
                    </span>
                    <span
                      className={`inline-flex items-center gap-1.5 font-medium text-sky-800 dark:text-sky-300 ${draft && remove ? "pr-36" : ""}`}
                    >
                      {draft && <FilePenLine className="size-4" />}
                      {s(draft ? "continuePlan" : viewLabel)}
                      <ArrowRight className="size-4 motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5" />
                    </span>
                  </button>
                  {draft && !f.voided && remove && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="absolute bottom-3 right-3 text-destructive xl:bottom-auto xl:top-1/2 xl:-translate-y-1/2"
                      aria-label={s("deleteDraftNamed", { name: f.title })}
                      onClick={() => remove(f)}
                    >
                      <Trash2 />
                      {s("deleteDraft")}
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {pager && <div className="px-4 pb-4 sm:px-5">{pager}</div>}
      </section>
    </>
  );
}
