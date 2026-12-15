"use client";

import { MonthlySelect } from "@/components/monthly_forms/MonthlyControls";
import { ArrowRight, CalendarClock, History, Users } from "lucide-react";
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

/** 个人当期额度、授权成员及历史；输入为已授权快照、当前身份、会话和刷新回调。
 * historyOnly 仅在进入历史页签时读取记录，onConfigure 只由管理员空态使用，不写入配置。
 * 只有本人进行中的周期显示余额卡，调整仍要求后台逐行授权，失败时不显示虚假成功。 */
export default function BudgetCycleOverview({
  view,
  organizationID,
  currentUserID,
  accessToken,
  onRefresh,
  historyOnly,
  onConfigure,
}: {
  view: BudgetCycleView;
  organizationID: string;
  currentUserID?: string | null;
  accessToken: string;
  onRefresh: () => void;
  historyOnly: boolean;
  onConfigure?: () => void;
}) {
  const { t, locale } = useI18n();
  const [cycle, pickCycle] = useState(historyOnly ? "*" : "");
  const [editing, setEditing] = useState<BudgetCyclePeriod | null>(null);
  const [notice, setNotice] = useState("");
  const [releasing, setReleasing] = useState<BudgetCyclePeriod | null>(null);
  const historyOptions = {
    queryKey: ["budget-cycle-history", accessToken, organizationID],
    queryFn: () => budgetCycleAPI.periods(accessToken, organizationID),
    enabled: !!cycle,
    retry: false,
  };
  const history = useQuery(historyOptions);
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
    <section className="min-w-0 space-y-4" aria-label={t(cycle ? "budgetCycles.history" : "budgetCycles.overview")}>
      {notice && (
        <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">
          {t(`budgetCycles.${notice}`)}
        </p>
      )}
      <label className="flex flex-wrap items-center gap-3 text-sm font-medium">
        {t("monthlyForms.studio.period")}
        <MonthlySelect value={cycle} onChange={(e) => pickCycle(e.target.value)}>
          <option value="">{t("monthlyForms.studio.current")}</option>
          <option value="*">{t("budgetCycles.history")}</option>
          {Array.from(new Set(history.data?.periods.map((x) => x.start_at) ?? []))
            .sort()
            .reverse()
            .map((x) => (
              <option value={x} key={x}>
                {formatBudgetCycleDate(x, locale, "Asia/Shanghai")}
              </option>
            ))}
        </MonthlySelect>
      </label>
      {!cycle && (
        <CurrentPeriods
          view={view}
          currentUserID={currentUserID}
          onConfigure={onConfigure}
          onAdjust={setEditing}
          onRelease={setReleasing}
        />
      )}
      {cycle && (
        <div className="space-y-3">
          <BudgetCycleError error={history.error} />
          {history.isPending && <p role="status">{t("budgetCycles.loading")}</p>}
          {history.isError && (
            <Button variant="outline" onClick={() => history.refetch()}>
              {t("budgetCycles.retry")}
            </Button>
          )}
          {history.data &&
            !history.isError &&
            (history.data.periods.length ? (
              <>
                <p className="text-sm text-muted-foreground">{t("budgetCycles.historyHint")}</p>
                <PeriodTable
                  periods={history.data.periods
                    .filter((p) => cycle === "*" || cycle === p.start_at)
                    .map((p) => ({ ...p, can_adjust: false, can_release: false }))}
                  onAdjust={setEditing}
                  onRelease={setReleasing}
                />
              </>
            ) : (
              <MonthlyEmptyState icon={History} title={t("budgetCycles.noPeriods")} />
            ))}
        </div>
      )}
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
