"use client";
import { useState } from "react";
import {
  AlertCircle,
  ArrowDownToLine,
  ArrowRight,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Info,
  Search,
} from "lucide-react";
import { useI18n, useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { Run } from "./types";
import {
  displayTime,
  findingDisplayStatus,
  findingGroup,
  isWithinPrecision,
  missingAmountReason,
  precisionDifferenceSummary,
} from "./presentation";
import ReconciliationFinding from "./ReconciliationFinding";
import ReconciliationAmount from "./ReconciliationAmount";

const pageSize = 20;
/** 批次工作台：概览金额、分组筛选、分页明细和单笔侧栏；输入不可变批次及导出回调。
 * 精度内尾差统一汇总，缺少配对账单标明方向；不重算费用，原金额在详情、汇总和导出中保留。
 * 切批次由父级key重置，筛选翻页不会改变所选账单或让范围外记录参与汇总。 */
export default function ReconciliationResults({
  detail,
  busy,
  onExport,
  accessToken,
}: {
  detail: Run;
  busy: boolean;
  onExport: () => void;
  accessToken?: string;
}) {
  const t = useT();
  const { locale } = useI18n();
  const [filter, setFilter] = useState("");
  const [group, setGroup] = useState("attention");
  const [page, setPage] = useState(0);
  const [findingId, setFindingId] = useState("");
  const findings = detail.findings ?? [];
  const selected = findings.find((f) => f.id === findingId);
  const filtered = findings.filter(
    (f) =>
      (group === "all" || findingGroup(f) === group) &&
      (!filter ||
        [f.model, f.request_id, f.xhub_request_id, f.xhub_record?.attempt_id, f.xhub_record?.supplier].some((v) =>
          v?.toLowerCase().includes(filter.toLowerCase()),
        )),
  );
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.min(page, pages - 1);
  const attention = findings.filter((f) => findingGroup(f) === "attention").length;
  const precision = precisionDifferenceSummary(findings);
  const amountKeys = ["xhub_usd", "supplier_usd", "difference_usd"] as const;
  /** 清除筛选并回到第一页；不改变当前批次或导出范围。 */
  function clearFilters() {
    setGroup("all");
    setFilter("");
    setPage(0);
  }
  const amountHelp = { xhub_usd: "xhubHelp", supplier_usd: "supplierHelp", difference_usd: "differenceHelp" };
  return (
    <section aria-label={t("reconciliation.results")} className="min-w-0 space-y-4">
      <div className="grid gap-3 sm:grid-cols-3">
        {amountKeys.map((key) => (
          <div key={key} className="min-w-0 rounded-xl border bg-card p-4">
            <p className="text-xs font-medium text-muted-foreground">
              {t(`reconciliation.${key}`)} <span className="float-right font-normal">USD</span>
            </p>
            <p
              title={detail.totals[key]}
              className="mt-2 break-all font-mono text-xl font-semibold lg:text-2xl tracking-tight tabular-nums"
            >
              <ReconciliationAmount value={detail.totals[key]} digits={4} difference={key === "difference_usd"} />
            </p>
            <p className="mt-1 text-xs text-muted-foreground">{t(`reconciliation.workspace.${amountHelp[key]}`)}</p>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <p>{t("reconciliation.counts", { records: detail.record_count, matched: detail.matched_count })}</p>
        <p>{t("reconciliation.workspace.attentionCount", { count: attention })}</p>
      </div>
      {precision.count > 0 && (
        <details
          aria-label={t("reconciliation.workspace.precisionSummaryTitle")}
          className="rounded-lg border bg-card p-3 text-xs text-muted-foreground"
        >
          <summary className="cursor-pointer">
            {t("reconciliation.workspace.tinySummary", { count: precision.count })}
            <span className="ml-2 inline-flex gap-2">
              <span>{t("reconciliation.workspace.precisionNet")}</span>
              <span className="font-mono">
                <ReconciliationAmount value={precision.net} difference /> USD
              </span>
            </span>
          </summary>
          <p className="mt-3">{t("reconciliation.workspace.precisionHelp")}</p>
          <dl className="mt-2 flex flex-wrap gap-x-8 gap-y-3">
            {(["net", "absolute"] as const).map((key) => (
              <div key={key}>
                <dt>{t(`reconciliation.workspace.precision${key === "net" ? "Net" : "Absolute"}`)}</dt>
                <dd className="mt-1 font-mono">
                  <ReconciliationAmount value={precision[key]} difference /> USD
                </dd>
                <dd className="mt-1 break-all font-mono">{precision[key]} USD</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      <details className="group rounded-lg border bg-card text-sm">
        <summary className="flex cursor-pointer flex-wrap items-center gap-2 px-4 py-3 text-muted-foreground">
          <Info aria-hidden className="size-4" />
          <span>{t("reconciliation.workspace.scopeDetails")}</span>
          <span className="ml-auto text-xs">
            {t(
              detail.collection_complete ? "reconciliation.workspace.collected" : "reconciliation.workspace.incomplete",
            )}
          </span>
          <ChevronDown aria-hidden className="size-4 shrink-0 transition-transform group-open:rotate-180" />
        </summary>
        <div className="space-y-3 border-t p-4">
          <p>{t(detail.collection_complete ? "reconciliation.collectedScope" : "reconciliation.incompleteScope")}</p>
          <p>{t("reconciliation.verificationBoundary")}</p>
          <dl className="grid gap-3 sm:grid-cols-3">
            {amountKeys.map((key) => (
              <div key={key}>
                <dt className="text-muted-foreground">{t(`reconciliation.${key}`)}</dt>
                <dd className="break-all font-mono text-xs">
                  <ReconciliationAmount value={detail.totals[key]} difference={key === "difference_usd"} /> USD
                </dd>
              </div>
            ))}
          </dl>
          <details>
            <summary className="cursor-pointer font-medium">{t("reconciliation.workspace.originalAmounts")}</summary>
            <dl className="mt-3 space-y-2">
              {amountKeys.map((key) => (
                <div key={key}>
                  <dt>{t(`reconciliation.${key}`)}</dt>
                  <dd className="break-all font-mono text-xs">{detail.totals[key]} USD</dd>
                </div>
              ))}
            </dl>
            <p className="mt-3 break-all text-xs text-muted-foreground">
              {t("reconciliation.workspace.runIdentifier", { id: detail.id })}
            </p>
          </details>
          {!!detail.created_at && (
            <p title={detail.created_at}>
              {t("reconciliation.runCreatedAt", {
                time: displayTime(detail.created_at, locale, detail.source?.timezone),
              })}
            </p>
          )}
          {detail.source && (
            <dl aria-label={t("reconciliation.sourceSnapshot")} className="space-y-1 text-xs text-muted-foreground">
              <dt className="font-medium">{t("reconciliation.sourceSnapshot")}</dt>
              <dd>{t("reconciliation.snapshotName", { name: detail.source.name })}</dd>
              {!!detail.source.updated_at && (
                <dd>
                  {t("reconciliation.snapshotUpdatedAt", {
                    time: displayTime(detail.source.updated_at, locale, detail.source.timezone),
                  })}
                </dd>
              )}
              <dd>
                {t("reconciliation.snapshotSuppliers", {
                  names: (detail.source.supplier_names ?? detail.source.supplier_ids).join(", "),
                })}
              </dd>
            </dl>
          )}
          <ul className="space-y-1 text-muted-foreground">
            {(detail.limitations ?? []).map((reason) => (
              <li key={reason}>{t(`reconciliation.reasons.${reason}`)}</li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">{t("reconciliation.noDispatchBoundary")}</p>
        </div>
      </details>
      {(!detail.collection_complete ||
        !!detail.totals.unknown_amounts ||
        !!detail.totals.noncomparable_currency_records) && (
        <div
          role="status"
          className="flex gap-2 rounded-lg border border-amber-300/50 bg-amber-50/50 p-3 text-sm dark:bg-amber-950/20"
        >
          <AlertCircle aria-hidden className="size-4 shrink-0" />
          <div className="space-y-1">
            {!detail.collection_complete && <p>{t("reconciliation.incompleteScope")}</p>}
            {!!detail.totals.unknown_amounts && (
              <p>{t("reconciliation.unknownAmounts", { count: detail.totals.unknown_amounts })}</p>
            )}
            {!!detail.totals.noncomparable_currency_records && (
              <p>
                {t("reconciliation.noncomparableCurrencies", { count: detail.totals.noncomparable_currency_records })}
              </p>
            )}
          </div>
        </div>
      )}
      <div className="overflow-hidden rounded-xl border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b p-4">
          <div role="group" aria-label={t("reconciliation.workspace.statusFilter")} className="flex flex-wrap gap-1">
            {(["attention", "all", "equal", "outside"] as const).map((value) => (
              <Button
                key={value}
                size="sm"
                variant={group === value ? "secondary" : "ghost"}
                aria-pressed={group === value}
                onClick={() => {
                  setGroup(value);
                  setPage(0);
                }}
              >
                {t(`reconciliation.workspace.${value}`)}
                <span className="rounded bg-muted px-1.5 py-0.5 text-xs tabular-nums">
                  {value === "all" ? findings.length : findings.filter((f) => findingGroup(f) === value).length}
                </span>
              </Button>
            ))}
          </div>
          <Button size="sm" variant="outline" disabled={busy} onClick={onExport}>
            <ArrowDownToLine aria-hidden />
            {t("reconciliation.export")}
          </Button>
          <div className="relative w-full">
            <Search aria-hidden className="absolute left-3 top-2.5 size-4 text-muted-foreground" />
            <Input
              aria-label={t("reconciliation.filter")}
              placeholder={t("reconciliation.filter")}
              className="pl-9"
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
                setPage(0);
              }}
            />
          </div>
          {(group === "outside" || group === "all") && findings.some((f) => findingGroup(f) === "outside") && (
            <p className="text-xs text-muted-foreground">{t("reconciliation.workspace.outsideHelp")}</p>
          )}
        </div>
        <div className="max-h-[32rem] overflow-auto">
          <table className="w-full min-w-[760px] text-left text-sm">
            <caption className="sr-only">{t("reconciliation.results")}</caption>
            <thead className="sticky top-0 z-sticky bg-muted">
              <tr>
                {["model", "status", ...amountKeys, "workspace.actions"].map((key) => (
                  <th
                    key={key}
                    className={`border-b px-4 py-3 text-xs font-medium text-muted-foreground ${amountKeys.includes(key as (typeof amountKeys)[number]) ? "text-right" : ""}`}
                  >
                    {t(`reconciliation.${key}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {filtered.slice(current * pageSize, (current + 1) * pageSize).map((finding) => (
                <tr key={finding.id} className="border-b last:border-0 hover:bg-muted/30">
                  <td className="max-w-64 px-4 py-3">
                    <p className="truncate font-medium" title={finding.model}>
                      {finding.model}
                    </p>
                    <p
                      className="mt-1 truncate font-mono text-xs text-muted-foreground"
                      title={finding.request_id || finding.xhub_request_id}
                    >
                      {finding.request_id || finding.xhub_request_id || t("reconciliation.unknown")}
                    </p>
                  </td>
                  <td className="px-4 py-3">
                    <span
                      className={`inline-flex whitespace-nowrap rounded-md px-2 py-1 text-xs ${findingGroup(finding) === "attention" ? "bg-amber-100/60 text-amber-900 dark:bg-amber-900/30 dark:text-amber-200" : "bg-muted text-muted-foreground"}`}
                    >
                      {t(`reconciliation.workspace.statuses.${findingDisplayStatus(finding)}`)}
                    </span>
                  </td>
                  {(["xhub_amount", "supplier_amount", "difference"] as const).map((field) => (
                    <td
                      key={field}
                      title={finding[field]}
                      className="whitespace-nowrap px-4 py-3 text-right font-mono text-xs tabular-nums"
                    >
                      <ReconciliationAmount
                        value={finding[field]}
                        difference={field === "difference"}
                        missingReason={missingAmountReason(finding, field)}
                        excluded={findingGroup(finding) === "outside"}
                        withinPrecision={isWithinPrecision(finding)}
                      />
                    </td>
                  ))}
                  <td className="px-4 py-3 text-right">
                    <Button size="sm" variant="ghost" onClick={() => setFindingId(finding.id)}>
                      {t("reconciliation.evidence")}
                      <ArrowRight aria-hidden />
                    </Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {!filtered.length && (
            <div className="space-y-2 px-4 py-12 text-center">
              <Search aria-hidden className="mx-auto size-6 text-muted-foreground" />
              <p className="text-sm font-medium">{t("reconciliation.workspace.noMatches")}</p>
              <p className="text-xs text-muted-foreground">{t("reconciliation.workspace.noMatchesHelp")}</p>
              <Button size="sm" variant="outline" onClick={clearFilters}>
                {t("reconciliation.workspace.showAll")}
              </Button>
            </div>
          )}
        </div>
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-3 text-xs text-muted-foreground">
          <span>{t("reconciliation.workspace.pagination", { page: current + 1, pages, count: filtered.length })}</span>
          <div className="flex gap-2">
            <Button
              size="icon-sm"
              variant="outline"
              aria-label={t("reconciliation.workspace.previous")}
              disabled={current === 0}
              onClick={() => setPage(current - 1)}
            >
              <ChevronLeft aria-hidden />
            </Button>
            <Button
              size="icon-sm"
              variant="outline"
              aria-label={t("reconciliation.workspace.next")}
              disabled={current + 1 >= pages}
              onClick={() => setPage(current + 1)}
            >
              <ChevronRight aria-hidden />
            </Button>
          </div>
        </footer>
      </div>
      {selected && (
        <ReconciliationFinding
          key={selected.id}
          finding={selected}
          runId={detail.id}
          accessToken={accessToken}
          onClose={() => setFindingId("")}
        />
      )}
    </section>
  );
}
