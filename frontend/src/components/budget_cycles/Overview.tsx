"use client";

import BudgetCycleExport from "./Export";
import { MonthlySelect } from "@/components/monthly_forms/MonthlyControls";
import { ArrowRight, CalendarClock, Users } from "lucide-react";
import { MonthlyEmptyState, MonthlyMetrics } from "@/components/monthly_forms/MonthlyLayout";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useI18n } from "@/i18n";
import { budgetCycleAPI } from "@/lib/http/budgetCycles";
import { Button } from "@/components/ui/button";
import { BudgetOverview } from "@/components/console/ConsolePrimitives";
import { formatConsoleMoney } from "@/components/console/money";
import { BudgetCycleError, BudgetCycleIssues } from "./Feedback";
import ReleaseDialog from "./ReleaseDialog";
import AdjustmentDialog from "./AdjustmentDialog";
import PeriodTable from "./PeriodTable";
import { formatBudgetCycleDate } from "./state";
import type { BudgetCyclePeriod, BudgetCycleView } from "./types";

/** 以绝对起止时刻聚合同一期的成员，保留服务端当前行授权。历史接口也返回当期，不覆盖实时数据，
 * 已结束的行只读，当前已停用成员仅保留服务端明确允许的退出操作。无权限、空历史和失败时都只使用实际取得的行。 */
export function periodWindows(current: BudgetCyclePeriod[], history: BudgetCyclePeriod[]) {
  const windows = new Map<
    string,
    { key: string; start: string; end: string; current: boolean; rows: BudgetCyclePeriod[] }
  >();
  const activeRows = new Set(current);
  const seen = new Set<string>();
  for (const p of [...current, ...history]) {
    const key = Date.parse(p.start_at) + "/" + Date.parse(p.end_at);
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    const live =
      activeRows.has(p) &&
      (p.status === "active" || p.status === "blocked" || (p.status === "stopped" && !!p.can_release));
    const group = windows.get(key) ?? {
      key,
      start: p.start_at,
      end: p.end_at,
      current: false,
      rows: [] as BudgetCyclePeriod[],
    };
    group.current ||= live;
    group.rows.push(
      live
        ? { ...p, can_adjust: p.status === "active" && p.can_adjust }
        : { ...p, can_adjust: false, can_release: false },
    );
    windows.set(key, group);
  }
  return [...windows.values()].sort(
    (a, b) => Number(b.current) - Number(a.current) || Date.parse(b.start) - Date.parse(a.start),
  );
}

/** 从服务端授权行挑选本人当前与历史额度，作为只读副本交给个人入口。没有可核验的用户与组织标识时返回空数组，不影响管理查询缓存。 */
export function personalPeriods(rows: BudgetCyclePeriod[], organization: string, user?: string | null) {
  if (!user || !organization) return [];
  return rows
    .filter((row) => row.organization_id === organization && row.user_id === user)
    .map((row) => ({ ...row, can_adjust: false, can_release: false }));
}

/** 个人当期额度、授权成员及历史；输入为已授权快照、当前身份、会话和刷新回调。personal 模式下先过滤人员，再按起止时间分组。
 * 同一时段优先采用当前授权快照，onConfigure 只由管理员空态使用，不写入配置。
 * 只有本人进行中的周期显示余额卡，调整仍要求后台逐行授权，失败时不显示虚假成功。 */
export default function BudgetCycleOverview({
  view,
  organizationID,
  currentUserID,
  accessToken,
  onRefresh,
  canExport,
  personal = false,
  onConfigure,
  onPlans,
}: {
  view: BudgetCycleView;
  organizationID: string;
  currentUserID?: string | null;
  accessToken: string;
  onRefresh: () => void;
  canExport?: boolean;
  personal?: boolean;
  onConfigure?: () => void;
  onPlans?: (key: string) => void;
}) {
  const { t, locale } = useI18n();
  const [cycle, pickCycle] = useState("");
  const [editing, setEditing] = useState<BudgetCyclePeriod | null>(null);
  const [notice, setNotice] = useState("");
  const [releasing, setReleasing] = useState<BudgetCyclePeriod | null>(null);
  const historyOptions = {
    queryKey: ["budget-cycle-history", accessToken, organizationID],
    queryFn: () => budgetCycleAPI.periods(accessToken, organizationID),

    retry: false,
  };
  const history = useQuery(historyOptions);
  const currentRows = personal ? personalPeriods(view.periods, organizationID, currentUserID) : view.periods;
  const historyRows = history.isError ? [] : history.data?.periods ?? [];
  const periods = periodWindows(
    currentRows,
    personal ? personalPeriods(historyRows, organizationID, currentUserID) : historyRows,
  );
  const selected = periods.find((p) => p.key === cycle) ?? periods[0];
  const live = selected?.current ?? true;
  const loading = history.isPending && !currentRows.length;
  /** 按选中的起止时间切换周期，关闭旧周期的提示与弹窗，不触发任何写入。 */
  function selectPeriod(key: string) {
    pickCycle(key);
    setNotice("");
    setEditing(null);
    setReleasing(null);
  }
  const subset = selected?.rows ?? [];
  /** 调整成功后关闭窗口并刷新真实账本；参数为服务端周期，不在本地推算剩余额度或伪造审计记录。 */
  const saved = (_period: BudgetCyclePeriod) => {
    setEditing(null);
    setNotice("adjusted");
    onRefresh();
  };

  /** 退出周期托管完成后刷新视图；无参数，提示保持消费并重新核对能见范围。 */
  const released = () => {
    setReleasing(null);
    setNotice("released");
    onRefresh();
  };

  return (
    <section className="min-w-0 space-y-4" aria-label={t(!live ? "budgetCycles.history" : "budgetCycles.overview")}>
      {notice && (
        <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">
          {t(`budgetCycles.${notice}`)}
        </p>
      )}
      <div className="flex flex-wrap items-end gap-3">
        {!!periods.length && (
          <label className="grid min-w-0 max-w-full gap-1.5 text-sm font-medium">
            {t("monthlyForms.studio.periodRange")}
            <MonthlySelect
              className="max-w-full truncate"
              value={selected.key}
              onChange={(e) => selectPeriod(e.target.value)}
            >
              {periods.map((p) => (
                <option key={p.key} value={p.key}>
                  {t(p.current ? "monthlyForms.studio.nowPeriod" : "monthlyForms.studio.pastPeriod")} ·{" "}
                  {formatBudgetCycleDate(p.start, locale, "Asia/Shanghai")} —{" "}
                  {formatBudgetCycleDate(p.end, locale, "Asia/Shanghai")}
                </option>
              ))}
            </MonthlySelect>
          </label>
        )}
        {!personal && selected && onPlans && (
          <Button variant="outline" onClick={() => onPlans(selected.key)}>
            {t("monthlyForms.studio.viewPlans")}
            <ArrowRight aria-hidden size={15} />
          </Button>
        )}
        <span className="flex-1" />
        {!personal && canExport && (
          <BudgetCycleExport
            key={selected?.key ?? "custom"}
            accessToken={accessToken}
            organizationID={organizationID}
            period={selected}
          />
        )}
      </div>
      <BudgetCycleError error={history.error} />
      {history.isError && (
        <Button variant="outline" onClick={() => history.refetch()}>
          {t("budgetCycles.retry")}
        </Button>
      )}
      {loading && <p role="status">{t("budgetCycles.loading")}</p>}
      {!loading &&
        (live ? (
          <CurrentPeriods
            key={selected?.key}
            view={{ ...view, periods: subset }}
            currentUserID={currentUserID}
            onConfigure={personal ? undefined : onConfigure}
            onAdjust={setEditing}
            onRelease={setReleasing}
          />
        ) : (
          <>
            <p className="text-sm text-muted-foreground">{t("budgetCycles.historyHint")}</p>
            <PeriodTable key={selected.key} periods={subset} onAdjust={setEditing} />
          </>
        ))}
      {releasing && (
        <ReleaseDialog
          period={releasing}
          accessToken={accessToken}
          onClose={() => setReleasing(null)}
          onSaved={released}
        />
      )}
      {editing && (
        <AdjustmentDialog
          key={editing.id}
          period={editing}
          accessToken={accessToken}
          onClose={() => setEditing(null)}
          onSaved={saved}
        />
      )}
    </section>
  );
}

/** 在概览页区分个人余额、首次设置和成员列表。输入为当前组织快照、本人编号与三个操作入口。
 * 只展示授权范围内的周期；有成员数据的管理员不显示个人空态，普通成员不能跳到设置。 */
function CurrentPeriods({
  view,
  currentUserID,
  onConfigure,
  onAdjust,
  onRelease,
}: {
  view: BudgetCycleView;
  currentUserID?: string | null;
  onConfigure?: () => void;
  onAdjust: (period: BudgetCyclePeriod) => void;
  onRelease: (period: BudgetCyclePeriod) => void;
}) {
  const { t, locale } = useI18n();
  const unconfigured = !view.policy && view.periods.length === 0;
  const firstSetup = unconfigured && view.can_manage && Boolean(onConfigure);
  const own = view.periods.find((period) => period.user_id === currentUserID);
  const active = own?.status === "active" ? own : undefined;
  const hasManaged = view.periods.some(
    (period) => period.user_id !== currentUserID || period.can_adjust || period.can_release,
  );

  return (
    <>
      {active && (
        <>
          <BudgetOverview
            title={t("budgetCycles.ownTitle")}
            limit={active.total_budget}
            spent={active.spend}
            status={
              <span>
                {formatBudgetCycleDate(active.start_at, locale, "Asia/Shanghai")} —{" "}
                {formatBudgetCycleDate(active.end_at, locale, "Asia/Shanghai")}
              </span>
            }
          />
          <MonthlyMetrics
            items={[
              { label: t("budgetCycles.base"), value: formatConsoleMoney(active.base_budget, locale) },
              { label: t("budgetCycles.adjustment"), value: formatConsoleMoney(active.adjustment, locale) },
              { label: t("budgetCycles.requests"), value: String(active.requests ?? 0) },
            ]}
          />
          <p className="text-sm text-muted-foreground">{t("budgetCycles.statementHint")}</p>
        </>
      )}
      {!active && !hasManaged && own?.status === "blocked" && (
        <div
          role="status"
          className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950 dark:text-amber-100"
        >
          <b>{t("budgetCycles.ownTitle")}</b>
          <p className="mt-1">
            {t(
              "budgetCycles.issues." +
                (["cycle_waiting", "cycle_failed"].includes(own.reason || "") ? own.reason : "budget_cycle_not_ready"),
            )}
          </p>
        </div>
      )}
      {!active && !hasManaged && own?.status !== "blocked" && (
        <MonthlyEmptyState
          icon={CalendarClock}
          title={t(firstSetup ? "budgetCycles.noPolicy" : "budgetCycles.noActive")}
          description={firstSetup ? t("budgetCycles.setupHint") : undefined}
          action={
            firstSetup && (
              <Button onClick={onConfigure} className="bg-sky-700 text-white hover:bg-sky-800">
                {t("budgetCycles.configure")}
                <ArrowRight aria-hidden />
              </Button>
            )
          }
        />
      )}
      {own?.reason && (hasManaged || !["cycle_waiting", "cycle_failed"].includes(own.reason)) && (
        <BudgetCycleIssues issues={[{ code: own.reason }]} warning />
      )}
      {hasManaged && (
        <div className="min-w-0 space-y-3">
          <h3 className="flex items-center gap-2 font-semibold">
            <Users aria-hidden className="size-4 text-primary" />
            {t("budgetCycles.visiblePeriods")}
          </h3>
          <PeriodTable periods={view.periods} onAdjust={onAdjust} onRelease={onRelease} />
        </div>
      )}
    </>
  );
}
