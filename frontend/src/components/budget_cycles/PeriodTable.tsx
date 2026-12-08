"use client";

import { useState } from "react";
import { useI18n } from "@/i18n";
import { formatConsoleMoney } from "@/components/console/money";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { budgetCycleIssueText } from "./Feedback";
import { formatBudgetCycleDate } from "./state";
import type { BudgetCyclePeriod } from "./types";

/** 已授权周期表格；接收当前或历史快照及调整回调，返回可筛选分页列表。
 * 状态和能否调整由服务器提供；金额保留正负调整与真实消费，不把已结束的余额当成可用余额。 */
export default function PeriodTable({
  periods,
  onAdjust,
  onRelease,
}: {
  periods: BudgetCyclePeriod[];
  onAdjust: (period: BudgetCyclePeriod) => void;
  onRelease?: (period: BudgetCyclePeriod) => void;
}) {
  const { t, locale } = useI18n();
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const query = search.trim().toLocaleLowerCase();
  const filtered = periods.filter((period) =>
    `${period.name} ${period.email} ${period.team_name}`.toLocaleLowerCase().includes(query),
  );
  const pages = Math.max(1, Math.ceil(filtered.length / 20));
  const current = Math.min(page, pages - 1);
  return (
    <div className="space-y-3">
      {periods.length > 1 && (
        <Input
          aria-label={t("budgetCycles.searchPeriods")}
          className="max-w-md"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setPage(0);
          }}
        />
      )}
      <div className="rounded-xl border">
        <Table>
          <TableHeader>
            <TableRow>
              {["member", "period", "base", "adjustment", "total", "spent", "statusLabel", "actions"].map((key) => (
                <TableHead key={key}>{t(`budgetCycles.${key}`)}</TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {filtered.slice(current * 20, current * 20 + 20).map((period) => (
              <TableRow key={period.id}>
                <TableCell>
                  <span className="block font-medium">{period.name || period.email || period.user_id}</span>
                  <span className="block text-xs text-muted-foreground">{period.email}</span>
                  <span className="block text-xs text-muted-foreground">
                    {period.team_name || t("budgetCycles.unknownTeam")}
                  </span>
                </TableCell>
                <TableCell className="min-w-40 text-xs">
                  <span className="block">{formatBudgetCycleDate(period.start_at, locale, period.timezone)}</span>
                  <span className="block">{formatBudgetCycleDate(period.end_at, locale, period.timezone)}</span>
                  <span className="block text-muted-foreground">{period.timezone || "UTC"}</span>
                </TableCell>
                <TableCell className="tabular-nums">{formatConsoleMoney(period.base_budget, locale)}</TableCell>
                <TableCell className="tabular-nums">{formatConsoleMoney(period.adjustment, locale)}</TableCell>
                <TableCell className="font-medium tabular-nums">
                  {formatConsoleMoney(period.total_budget, locale)}
                </TableCell>
                <TableCell className="tabular-nums">{formatConsoleMoney(period.spend, locale)}</TableCell>
                <TableCell>
                  <span
                    className={
                      period.status === "active" ? "text-emerald-700 dark:text-emerald-400" : "text-muted-foreground"
                    }
                  >
                    {t(`budgetCycles.status.${period.status}`)}
                  </span>
                  {period.reason && (
                    <p className="mt-1 max-w-xs text-xs text-muted-foreground">
                      {budgetCycleIssueText(period.reason, t)}
                    </p>
                  )}
                </TableCell>
                <TableCell>
                  {period.can_adjust && period.status === "active" && (
                    <Button size="sm" variant="outline" onClick={() => onAdjust(period)}>
                      {t("budgetCycles.adjust")}
                    </Button>
                  )}
                  {period.can_release && onRelease && (
                    <Button size="sm" variant="outline" onClick={() => onRelease(period)}>
                      {t("budgetCycles.release")}
                    </Button>
                  )}
                </TableCell>
              </TableRow>
            ))}
            {!filtered.length && (
              <TableRow>
                <TableCell colSpan={8} className="p-6 text-center text-muted-foreground">
                  {t("budgetCycles.noPeriods")}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
        {pages > 1 && (
          <div className="flex items-center justify-end gap-2 border-t p-3 text-sm">
            <span>
              {current + 1} / {pages}
            </span>
            <Button size="sm" variant="outline" disabled={current === 0} onClick={() => setPage(current - 1)}>
              {t("budgetCycles.previous")}
            </Button>
            <Button size="sm" variant="outline" disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>
              {t("budgetCycles.next")}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
