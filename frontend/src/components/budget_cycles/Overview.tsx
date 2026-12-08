"use client";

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
 * 只有进行中的本人周期显示余额卡，历史单独读取；调整按钮逐行依赖后台 can_adjust，失败不刷新为虚假成功。 */
export default function BudgetCycleOverview({
  view,
  organizationID,
  currentUserID,
  accessToken,
  onRefresh,
}: {
  view: BudgetCycleView;
  organizationID: string;
  currentUserID?: string | null;
  accessToken: string;
  onRefresh: () => void;
}) {
  const { t, locale } = useI18n();
  const [showHistory, setShowHistory] = useState(false);
  const [editing, setEditing] = useState<BudgetCyclePeriod | null>(null);
  const [notice, setNotice] = useState("");
  const [releasing, setReleasing] = useState<BudgetCyclePeriod | null>(null);
  const historyOptions = {
    queryKey: ["budget-cycle-history", accessToken, organizationID],
    queryFn: () => budgetCycleAPI.periods(accessToken, organizationID),
    enabled: showHistory,
    retry: false,
  };
  const history = useQuery(historyOptions);
  const own = view.periods.find((period) => period.user_id === currentUserID);
  const active = own?.status === "active" ? own : undefined;
  const hasManaged = view.periods.some(
    (period) => period.user_id !== currentUserID || period.can_adjust || period.can_release,
  );

  /** 刷新所有已打开快照；无参数、无预算写入，仍由每个读取接口实时校验可见范围。 */
  const refresh = () => {
    onRefresh();
    if (showHistory) void history.refetch();
  };
  /** 调整成功后关闭窗口并刷新真实账本；参数为服务端周期，不在本地推算剩余额度或伪造审计记录。 */
  const saved = (_period: BudgetCyclePeriod) => {
    setEditing(null);
    setNotice("adjusted");
    refresh();
  };

  /** 退出周期托管完成后刷新视图；无参数，提示保持消费并重新核对能见范围。 */
  const released = () => {
    setReleasing(null);
    setNotice("released");
    refresh();
  };

  return (
    <section className="space-y-5" aria-label={t("budgetCycles.overview")}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-semibold">{t("budgetCycles.ownTitle")}</h3>
        <Button variant="outline" onClick={refresh}>
          {t("budgetCycles.refresh")}
        </Button>
      </div>
      {notice && (
        <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">
          {t(`budgetCycles.${notice}`)}
        </p>
      )}
      {active && (
        <>
          <BudgetOverview
            title={t("budgetCycles.ownTitle")}
            limit={active.total_budget}
            spent={active.spend}
            status={
              <span>
                {formatBudgetCycleDate(active.start_at, locale, active.timezone)} —{" "}
                {formatBudgetCycleDate(active.end_at, locale, active.timezone)}
              </span>
            }
          />
          <dl className="grid gap-3 text-sm sm:grid-cols-3">
            {[
              ["base", formatConsoleMoney(active.base_budget, locale)],
              ["adjustment", formatConsoleMoney(active.adjustment, locale)],
              ["requests", String(active.requests ?? 0)],
            ].map(([key, value]) => (
              <div key={key} className="rounded-lg border p-3">
                <dt className="text-muted-foreground">{t(`budgetCycles.${key}`)}</dt>
                <dd className="mt-1 font-medium tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
          <p className="text-sm text-muted-foreground">{t("budgetCycles.statementHint")}</p>
        </>
      )}
      {!active && (
        <p className="rounded-xl border border-dashed p-5 text-sm text-muted-foreground">
          {t("budgetCycles.noActive")}
        </p>
      )}
      {own?.reason && <BudgetCycleIssues issues={[{ code: own.reason }]} warning />}
      {hasManaged && (
        <div className="space-y-3">
          <h3 className="font-semibold">{t("budgetCycles.visiblePeriods")}</h3>
          <PeriodTable periods={view.periods} onAdjust={setEditing} onRelease={setReleasing} />
        </div>
      )}
      <Button variant="outline" aria-expanded={showHistory} onClick={() => setShowHistory(!showHistory)}>
        {t(showHistory ? "budgetCycles.hideHistory" : "budgetCycles.showHistory")}
      </Button>
      {showHistory && (
        <section className="space-y-3" aria-label={t("budgetCycles.history")}>
          <h3 className="font-semibold">{t("budgetCycles.history")}</h3>
          <p className="text-sm text-muted-foreground">{t("budgetCycles.historyHint")}</p>
          <BudgetCycleError error={history.error} />
          {history.isPending && <p role="status">{t("budgetCycles.loading")}</p>}
          {history.isError && (
            <Button variant="outline" onClick={() => history.refetch()}>
              {t("budgetCycles.retry")}
            </Button>
          )}
          {history.data && !history.isError && (
            <PeriodTable periods={history.data.periods} onAdjust={setEditing} onRelease={setReleasing} />
          )}
        </section>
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
