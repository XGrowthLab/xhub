"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarClock, Info, RefreshCw } from "lucide-react";
import { useI18n } from "@/i18n";
import { budgetCycleAPI } from "@/lib/http/budgetCycles";
import { Button } from "@/components/ui/button";
import { MonthlyNavigation } from "@/components/monthly_forms/MonthlyLayout";
import { Tabs, TabsContent, TabsTrigger } from "@/components/ui/tabs";
import { BudgetCycleError, BudgetCycleWarnings } from "./Feedback";
import { BridgePanel, TeamLimits } from "./Launch";
import BudgetCycleSettings from "./Settings";
import BudgetCycleOverview from "./Overview";

import { formatBudgetCycleDate } from "./state";
import type { BudgetCyclePolicy, BudgetCycleView } from "./types";

/** 月度填报中的独立额度周期入口；参数为组织、当前用户和会话，不要求存在或发布表单。
 * 个人余额、历史与设置分开显示，导出独立验权，通用上级规则只展示一次。
 * 设置仅依据预算接口 can_manage 展示，财务表单权限不参与判断；组织/会话纳入查询键以隔离缓存。 */
export default function BudgetCyclesPanel({
  organizationID,
  currentUserID,
  accessToken,
  studio,
  canExport = false,
  openGrants = false,
  teamNames = [],
}: {
  organizationID: string;
  currentUserID?: string | null;
  accessToken: string;
  studio?: React.ReactNode;
  canExport?: boolean;
  openGrants?: boolean;
  teamNames?: { id: string; name: string }[];
}) {
  const { t } = useI18n();
  const client = useQueryClient();
  const queryKey = ["budget-cycles", accessToken, organizationID];
  const query = useQuery({ queryKey, queryFn: () => budgetCycleAPI.view(accessToken, organizationID), retry: false });
  const [tab, setTab] = useState(openGrants && studio ? "grants" : "overview");
  const [savedNotice, setSavedNotice] = useState(false);
  const view = query.data;
  const activeTab = tab === "settings" && !view?.can_manage ? "overview" : tab;

  /** 保存成功后使用服务器完整视图更新缓存；参数为真实返回值，不把预览当作生效结果，保留成功提示。 */
  const saved = (next: BudgetCycleView) => {
    client.setQueryData(queryKey, next);
    void client.invalidateQueries({ queryKey: ["cycle-studio", accessToken, organizationID] });
    setSavedNotice(true);
  };

  /** 刷新当前组织的余额、周期选择与工作区缓存；未挂载的查询只标记为过期。 */
  const refresh = () => {
    void query.refetch();
    void client.invalidateQueries({ queryKey: ["cycle-studio", accessToken, organizationID] });
    void client.invalidateQueries({ queryKey: ["budget-cycle-history", accessToken, organizationID], exact: true });
  };

  return (
    <div className="min-w-0 space-y-4">
      <BudgetCycleError error={query.error} />
      {query.isError && (
        <Button variant="outline" onClick={() => query.refetch()}>
          {t("budgetCycles.retry")}
        </Button>
      )}
      {query.isPending && <p role="status">{t("budgetCycles.loading")}</p>}
      {savedNotice && (
        <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">
          {t("budgetCycles.saved")}
        </p>
      )}
      {view && !query.isError && (
        <Tabs
          className="min-w-0 gap-4"
          value={activeTab}
          onValueChange={(value) => {
            setTab(String(value));
            setSavedNotice(false);
          }}
        >
          <MonthlyNavigation
            label={t("budgetCycles.title")}
            actions={
              <>
                {activeTab === "overview" && (
                  <Button
                    variant="outline"
                    size="sm"
                    title={t("budgetCycles.refresh")}
                    onClick={refresh}
                    aria-busy={query.isFetching}
                  >
                    <RefreshCw aria-hidden className={query.isFetching ? "motion-safe:animate-spin" : ""} />
                    <span className={canExport ? "max-sm:sr-only" : undefined}>{t("budgetCycles.refresh")}</span>
                  </Button>
                )}
              </>
            }
          >
            <TabsTrigger value="overview">{t("budgetCycles.overview")}</TabsTrigger>
            {studio && <TabsTrigger value="grants">{t("monthlyForms.studio.work")}</TabsTrigger>}
            {view.can_manage && <TabsTrigger value="settings">{t("budgetCycles.settings")}</TabsTrigger>}
          </MonthlyNavigation>
          {activeTab !== "grants" && <RenewalStatus policy={view.policy} />}
          <BudgetCycleWarnings codes={view.warnings} />
          {studio && <TabsContent value="grants">{studio}</TabsContent>}
          <TabsContent value="overview">
            <BudgetCycleOverview
              view={view}
              organizationID={organizationID}
              currentUserID={currentUserID}
              accessToken={accessToken}
              canExport={canExport}
              onRefresh={refresh}
              onConfigure={view.can_manage ? () => setTab("settings") : undefined}
            />
            {activeTab === "overview" && (
              <TeamLimits
                view={view}
                currentUserID={currentUserID}
                accessToken={accessToken}
                organizationID={organizationID}
                refresh={refresh}
              />
            )}
          </TabsContent>
          {view.can_manage && (
            <TabsContent value="settings">
              {view.policy?.enabled && (
                <BridgePanel
                  key={"launch" + view.policy.revision}
                  view={view}
                  accessToken={accessToken}
                  organizationID={organizationID}
                  refresh={refresh}
                />
              )}
              <BudgetCycleSettings
                key={`${organizationID}-${view.policy?.revision ?? 0}`}
                view={{
                  ...view,
                  members: view.members.map((m) => ({
                    ...m,
                    team_name: teamNames.find((x) => x.id === m.team_id)?.name,
                  })),
                }}
                organizationID={organizationID}
                accessToken={accessToken}
                onSaved={saved}
              />
            </TabsContent>
          )}
          <p className="flex items-start gap-2 text-xs leading-5 text-muted-foreground">
            <Info aria-hidden className="mt-0.5 size-4 shrink-0" />
            {t("budgetCycles.parentHint")}
          </p>
        </Tabs>
      )}
    </div>
  );
}

/** 为概览和设置显示策略状态。policy 为空表示未设置或无权查看，返回空节点。
 * 启用时按策略时区格式化后台计算的时间，停用时不显示已失效的下次续期日。 */
function RenewalStatus({ policy }: { policy: BudgetCyclePolicy | null }) {
  const { t, locale } = useI18n();
  if (!policy) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
      <span className="inline-flex items-center gap-2 font-medium">
        <CalendarClock aria-hidden className="size-4 text-primary" />
        {t(policy.enabled ? "budgetCycles.enabledStatus" : "budgetCycles.disabledStatus")}
      </span>
      {policy.enabled && (
        <span className="text-muted-foreground">
          {t("budgetCycles.nextRunAt", {
            date: formatBudgetCycleDate(policy.next_run_at, locale, policy.schedule.timezone),
          })}
        </span>
      )}
    </div>
  );
}
