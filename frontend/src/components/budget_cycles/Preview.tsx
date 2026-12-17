"use client";

import Capacity from "./Capacity";
import { CheckCircle2, CalendarClock } from "lucide-react";
import { useI18n } from "@/i18n";
import { formatConsoleMoney } from "@/components/console/money";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { BudgetCycleIssues, BudgetCycleWarnings } from "./Feedback";
import { formatBudgetCycleDate } from "./state";
import type { BudgetCyclePreview } from "./types";

/** 显示服务器计算的下一期结果；接收预览、配置时区和启停状态，返回人员前后金额与冲突原因。
 * 组织级提示与概览共用，个人冲突完整保留。本组件不在浏览器计算日历，也不把 can_apply 描述成未来预算保证；所有身份与用户文案保持原样。 */
export default function CyclePreview({
  preview,
  timezone,
  enabled,
}: {
  preview: BudgetCyclePreview;
  timezone: string;
  enabled: boolean;
}) {
  const { t, locale } = useI18n();
  const names = Object.fromEntries(
    preview.members.map((member) => [member.user_id, member.name || member.email || member.user_id]),
  );
  return (
    <section className="space-y-4 rounded-xl border bg-muted/20 p-4 sm:p-5" aria-label={t("budgetCycles.previewTitle")}>
      <h3 className="flex items-center gap-2 font-semibold">
        <CalendarClock className="size-4 text-primary" aria-hidden />
        {t(enabled ? "budgetCycles.previewTitle" : "budgetCycles.previewStop")}
      </h3>
      <dl className="grid gap-4 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-muted-foreground">
            {t(enabled ? "budgetCycles.effectiveAt" : "monthlyForms.studio.stopBoundary")}
          </dt>
          <dd className="mt-1 font-medium">
            {formatBudgetCycleDate(preview.stop_after ?? preview.effective_at, locale, timezone)}
          </dd>
        </div>
        {enabled && (
          <div>
            <dt className="text-muted-foreground">{t("budgetCycles.periodEnd")}</dt>
            <dd className="mt-1 font-medium">{formatBudgetCycleDate(preview.next_end, locale, timezone)}</dd>
          </div>
        )}
      </dl>
      <p className="text-xs text-muted-foreground">
        {timezone === "Asia/Shanghai" ? t("monthlyForms.studio.zone") : t("budgetCycles.displayTimezone", { timezone })}
      </p>
      {enabled && preview.members.length > 0 && (
        <>
          <p className="text-sm font-medium">{t("budgetCycles.launch.members", { count: preview.members.length })}</p>
          <Capacity rows={preview.capacity} />
        </>
      )}
      <BudgetCycleIssues issues={preview.issues} names={names} warning={!enabled && preview.can_apply} />
      <BudgetCycleWarnings codes={preview.warnings} />
      {preview.can_apply && (
        <p className="flex items-start gap-2 text-sm text-emerald-700 dark:text-emerald-400" role="status">
          <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden />
          {t("budgetCycles.previewReady")}
        </p>
      )}
      {enabled && !!preview.members.length && (
        <div className="max-h-96 overflow-auto rounded-lg border bg-background">
          <Table>
            <TableHeader>
              <TableRow>
                {["member", "team", "currentBudget", "nextBudget", "currentSpend", "oldReset"].map((key) => (
                  <TableHead key={key}>{t(`budgetCycles.${key}`)}</TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {preview.members.map((member) => (
                <TableRow key={member.user_id}>
                  <TableCell>
                    <span className="block font-medium">{member.name || member.email}</span>
                    <span className="block text-xs text-muted-foreground">{member.email}</span>
                  </TableCell>
                  <TableCell>{member.team_name || t("budgetCycles.unknownTeam")}</TableCell>
                  <TableCell className="tabular-nums">
                    {member.current_budget === null
                      ? t("budgetCycles.notSet")
                      : formatConsoleMoney(member.current_budget, locale)}
                  </TableCell>
                  <TableCell className="font-medium tabular-nums">
                    {formatConsoleMoney(member.base_budget, locale)}
                  </TableCell>
                  <TableCell className="tabular-nums">{formatConsoleMoney(member.current_spend, locale)}</TableCell>
                  <TableCell>
                    {member.budget_reset_day
                      ? t("budgetCycles.dayNumber", { day: member.budget_reset_day })
                      : t("budgetCycles.notSet")}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </section>
  );
}
