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

// 表头、桌面金额与窄屏标签共用同一列定义，避免字段顺序与实际金额错位。
const amountColumns = [
  ["base", "base_budget"],
  ["adjustment", "adjustment"],
  ["total", "total_budget"],
  ["spent", "spend"],
] as const;
const columns = ["member", "period", ...amountColumns.map(([key]) => key), "statusLabel", "actions"];

const statusStyles: Record<BudgetCyclePeriod["status"], string> = {
  active: "bg-emerald-500/10 text-emerald-800 dark:text-emerald-300",
  blocked: "bg-amber-500/10 text-amber-800 dark:text-amber-300",
  closed: "bg-muted text-muted-foreground",
  stopped: "bg-muted text-muted-foreground",
};

/** 将到期未确认与执行失败显式分开。输入已授权的单行账期，返回状态文案键，其他状态沿用原枚举。 */
export function statusKey(period: BudgetCyclePeriod) {
  if (period.reason === "cycle_waiting") return "monthlyForms.studio.waiting";
  if (period.reason === "cycle_failed") return "monthlyForms.studio.failed";
  return "budgetCycles.status." + period.status;
}

/** 已授权周期表格；接收当前或历史快照及调整回调，返回可筛选分页列表。
 * 金额右对齐。窄容器用同一份数据纵向显示成员和周期，保留表头供读屏使用，金额带可见标签。状态和能否调整由服务器提供；金额保留正负调整与真实消费，不把已结束的余额当成可用余额。 */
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
    <div className="monthly-arrival min-w-0 space-y-3">
      {periods.length > 1 && (
        <Input
          aria-label={t("budgetCycles.searchPeriods")}
          placeholder={t("budgetCycles.searchPeriods")}
          className="max-w-md"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setPage(0);
          }}
        />
      )}
      <div className="@container/periods min-w-0 overflow-hidden rounded-xl border bg-card">
        <Table className="@max-3xl/periods:block">
          <TableHeader className="bg-muted/50 @max-3xl/periods:sr-only">
            <TableRow>
              {columns.map((key) => (
                <TableHead
                  key={key}
                  scope="col"
                  className={`whitespace-normal py-2 text-xs text-muted-foreground ${
                    amountColumns.some(([column]) => column === key) ? "text-right" : ""
                  }`}
                >
                  {t(`budgetCycles.${key}`)}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody className="@max-3xl/periods:block">
            {filtered.slice(current * 20, current * 20 + 20).map((period) => (
              <TableRow
                key={period.id}
                className="@max-3xl/periods:grid @max-3xl/periods:grid-cols-2 @max-3xl/periods:gap-3 @max-3xl/periods:p-4 @max-3xl/periods:[&>td]:p-0"
              >
                <TableCell className="whitespace-normal [overflow-wrap:anywhere] @max-3xl/periods:col-span-2 @3xl/periods:max-w-44">
                  <span className="block font-medium">{period.name || period.email || period.user_id}</span>
                  {period.name && <span className="block text-xs text-muted-foreground">{period.email}</span>}
                  <span className="block text-xs text-muted-foreground">
                    {period.team_name || t("budgetCycles.unknownTeam")}
                  </span>
                </TableCell>
                <TableCell className="text-xs @max-3xl/periods:col-span-2 @max-3xl/periods:text-muted-foreground">
                  <span className="block">{formatBudgetCycleDate(period.start_at, locale, "Asia/Shanghai")}</span>
                  <span className="block">{formatBudgetCycleDate(period.end_at, locale, "Asia/Shanghai")}</span>
                  <span className="block text-muted-foreground">{t("monthlyForms.studio.zone")}</span>
                </TableCell>
                {amountColumns.map(([key, field]) => (
                  <TableCell
                    key={key}
                    className={`text-right tabular-nums @max-3xl/periods:text-left @max-3xl/periods:whitespace-normal @max-3xl/periods:[overflow-wrap:anywhere] ${key === "total" ? "font-semibold" : ""}`}
                  >
                    <span
                      aria-hidden
                      className="mb-1 block text-xs font-normal text-muted-foreground @3xl/periods:hidden"
                    >
                      {t(`budgetCycles.${key}`)}
                    </span>
                    {period.reason === "cycle_waiting" || period.reason === "cycle_failed"
                      ? "—"
                      : formatConsoleMoney(period[field], locale)}
                  </TableCell>
                ))}
                <TableCell className="whitespace-normal @max-3xl/periods:col-span-2">
                  <span
                    className={`inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ${statusStyles[period.status]}`}
                  >
                    {t(statusKey(period))}
                  </span>
                  {period.reason && period.reason !== "cycle_waiting" && (
                    <p className="mt-1 max-w-xs text-xs text-muted-foreground">
                      {budgetCycleIssueText(period.reason, t)}
                    </p>
                  )}
                </TableCell>
                <TableCell className="empty:hidden @max-3xl/periods:col-span-2 @3xl/periods:empty:table-cell">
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
                <TableCell colSpan={8} className="@max-3xl/periods:block p-6 text-center text-muted-foreground">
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
