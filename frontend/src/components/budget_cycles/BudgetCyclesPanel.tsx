"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { CalendarClock } from "lucide-react";
import { useI18n } from "@/i18n";
import { budgetCycleAPI } from "@/lib/http/budgetCycles";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { BudgetCycleError, BudgetCycleIssues } from "./Feedback";
import BudgetCycleSettings from "./Settings";
import BudgetCycleOverview from "./Overview";
import BudgetCycleExport from "./Export";
import { formatBudgetCycleDate } from "./state";
import type { BudgetCycleView } from "./types";

/** 月度填报中的独立额度周期入口；参数为组织、当前用户和会话，不要求存在或发布表单。
 * 设置仅依据预算接口 can_manage 展示，财务表单权限不参与判断；组织/会话纳入查询键以隔离缓存。 */
export default function BudgetCyclesPanel({
  organizationID,
  currentUserID,
  accessToken,
  canExport = false,
}: {
  organizationID: string;
  currentUserID?: string | null;
  accessToken: string;
  canExport?: boolean;
}) {
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const queryKey = ["budget-cycles", accessToken, organizationID];
  const query = useQuery({ queryKey, queryFn: () => budgetCycleAPI.view(accessToken, organizationID), retry: false });
  const [tab, setTab] = useState("overview");
  const [savedNotice, setSavedNotice] = useState(false);
  const view = query.data;
  const activeTab = tab === "settings" && !view?.can_manage ? "overview" : tab;

  /** 保存成功后使用服务器完整视图更新缓存；参数为真实返回值，不把预览当作生效结果，保留成功提示。 */
  const saved = (next: BudgetCycleView) => {
    client.setQueryData(queryKey, next);
    setSavedNotice(true);
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold">
            <CalendarClock className="size-5 text-primary" aria-hidden />
            {t("budgetCycles.title")}
          </h2>
          <p className="mt-1 max-w-3xl text-sm text-muted-foreground">{t("budgetCycles.description")}</p>
        </div>
        {view?.policy && (
          <div className="text-sm">
            <span className="font-medium">
              {t(view.policy.enabled ? "budgetCycles.enabledStatus" : "budgetCycles.disabledStatus")}
            </span>
            {view.policy.enabled && (
              <p className="mt-1 text-xs text-muted-foreground">
                {t("budgetCycles.nextRun")}:{" "}
                {formatBudgetCycleDate(view.policy.next_run_at, locale, view.policy.schedule.timezone)}
              </p>
            )}
          </div>
        )}
      </div>
      <p className="rounded-lg bg-muted/40 p-3 text-sm leading-6">{t("budgetCycles.parentHint")}</p>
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
        <>
          <BudgetCycleIssues issues={(view.warnings ?? []).map((code) => ({ code }))} warning />
          {canExport && <BudgetCycleExport accessToken={accessToken} organizationID={organizationID} />}
          <Tabs
            value={activeTab}
            onValueChange={(value) => {
              setTab(String(value));
              setSavedNotice(false);
            }}
          >
            <TabsList>
              <TabsTrigger value="overview">{t("budgetCycles.overview")}</TabsTrigger>
              {view.can_manage && <TabsTrigger value="settings">{t("budgetCycles.settings")}</TabsTrigger>}
            </TabsList>
            <TabsContent value="overview" className="pt-4">
              <BudgetCycleOverview
                view={view}
                organizationID={organizationID}
                currentUserID={currentUserID}
                accessToken={accessToken}
                onRefresh={() => {
                  void query.refetch();
                }}
              />
            </TabsContent>
            {view.can_manage && (
              <TabsContent value="settings" className="pt-4">
                <BudgetCycleSettings
                  key={`${organizationID}-${view.policy?.revision ?? 0}`}
                  view={view}
                  organizationID={organizationID}
                  accessToken={accessToken}
                  onSaved={saved}
                />
              </TabsContent>
            )}
          </Tabs>
        </>
      )}
    </div>
  );
}
