"use client";
import { useEffect, useState } from "react";
import { AlertCircle, ArrowDownToLine, ArrowRight, ChevronLeft, ChevronRight, Search } from "lucide-react";
import { useI18n, useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createApiClient } from "@/lib/http/client";
import { getProxyBaseUrl, getGlobalLitellmHeaderName } from "@/components/networking";
import type { ResolutionEvent, ReviewSummary, Run } from "./types";
import { displayTime, isWithinPrecision, missingAmountReason, precisionDifferenceSummary } from "./presentation";
import ReconciliationFinding from "./ReconciliationFinding";
import ReconciliationRunInfo from "./ReconciliationRunInfo";
import ReconciliationAmount from "./ReconciliationAmount";
import ReconciliationFindingContext from "./ReconciliationFindingContext";
import { ReconciliationSelect } from "./ReconciliationControls";
import { billRelationship, collectionEvidenceOnly, comparisonStatus, type BillRelationship } from "./triage";

const pageSize = 20;
const api = createApiClient({ getBaseUrl: getProxyBaseUrl, getAuthHeaderName: getGlobalLitellmHeaderName });
/** 账期结果工作台：按三种账单关系查看金额、次级状态和单笔证据；输入不可变快照及导出回调。
 * 精度内尾差统一汇总，缺少配对账单标明方向；不重算费用，原金额在主动打开的采集信息、单笔详情及导出中保留。
 * 切批次由父级key重置；单独读取处理摘要驱动分组，摘要失败保留待核查且显示可重试错误。
 * 已证实范围外的记录放采集证据详情，缺归属证据仍留待核查；人工保存不改变账单关系或金额。 */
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
  const [relationship, setRelationship] = useState<BillRelationship | "all">("all");
  const [group, setGroup] = useState("all");
  const [page, setPage] = useState(0);
  const [excludedPage, setExcludedPage] = useState(0);
  const [findingId, setFindingId] = useState("");
  const [summary, setSummary] = useState<ReviewSummary>();
  const [summaryRevision, setSummaryRevision] = useState(0);
  const [summaryLoading, setSummaryLoading] = useState(!!accessToken);
  const [summaryError, setSummaryError] = useState(false);
  useEffect(() => {
    if (!accessToken) return;
    let active = true;
    void api
      .get<ReviewSummary>(`/reconciliation/runs/${encodeURIComponent(detail.id)}/review-summary`, { accessToken })
      .then((value) => {
        if (value.run_id !== detail.id || !value.resolutions || !value.scope_reasons)
          throw new Error("invalid review summary");
        if (active) setSummary(value);
      })
      .catch(() => {
        if (active) {
          setSummary(undefined);
          setSummaryError(true);
        }
      })
      .finally(() => {
        if (active) setSummaryLoading(false);
      });
    return () => {
      active = false;
    };
  }, [accessToken, detail.id, summaryRevision]);
  const context = { run: detail, summary };
  const findings = detail.findings ?? [];
  const selected = findings.find((f) => f.id === findingId);
  const periodFindings = findings.filter((f) => !collectionEvidenceOnly(f, context));
  const excludedFindings = findings.filter((f) => collectionEvidenceOnly(f, context));
  const excludedPages = Math.max(1, Math.ceil(excludedFindings.length / pageSize));
  const currentExcludedPage = Math.min(excludedPage, excludedPages - 1);
  const filtered = periodFindings.filter(
    (f) =>
      (relationship === "all" || billRelationship(f) === relationship) &&
      (group === "all" || comparisonStatus(f, context) === group) &&
      (!filter ||
        [f.model, f.request_id, f.xhub_request_id, f.xhub_record?.attempt_id, f.xhub_record?.supplier].some((v) =>
          v?.toLowerCase().includes(filter.toLowerCase()),
        )),
  );
  const pages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const current = Math.min(page, pages - 1);
  const unknownRelationships = periodFindings.filter((f) => billRelationship(f) === null).length;
  const precision = precisionDifferenceSummary(findings);
  const amountKeys = ["xhub_usd", "supplier_usd", "difference_usd"] as const;
  /** 清除账单关系、状态和文字筛选并回到第一页；不包含已排除采集记录，不改变原证据和导出。 */
  function clearFilters() {
    setRelationship("all");
    setGroup("all");
    setFilter("");
    setPage(0);
  }
  /** 显式查看一种账单关系时恢复该关系全部处理状态，避免旧筛选造成空列表；不改变人工核查结论。 */
  function selectRelationship(value: BillRelationship) {
    setRelationship(value);
    setGroup("all");
    setPage(0);
  }
  /** 切换次级处理状态时清除上一状态的原因和页码，保留当前账单关系及搜索条件；不触发写操作。 */
  function selectReviewStatus(value: string) {
    setGroup(value);
    setPage(0);
  }
  /** 使用已持久化事件立即更新分组并重读摘要；重读失败撤销抑制显示，不能把网络异常当作核查完成。 */
  function refreshReview(event: ResolutionEvent) {
    setSummary((previous) =>
      previous ? { ...previous, resolutions: { ...previous.resolutions, [event.finding_id]: event } } : previous,
    );
    retrySummary();
  }
  /** 从用户重试或已保存事件触发摘要刷新；同步设置加载状态，实际请求由effect执行，避免级联渲染。 */
  function retrySummary() {
    setSummaryLoading(true);
    setSummaryError(false);
    setSummaryRevision((value) => value + 1);
  }
  return (
    <section aria-label={t("reconciliation.results")} className="min-w-0 space-y-4">
      {summaryLoading && (
        <p role="status" className="text-xs text-muted-foreground">
          {t("reconciliation.workspace.summaryLoading")}
        </p>
      )}
      {summaryError && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-300/50 p-3 text-sm"
        >
          <p>{t("reconciliation.workspace.summaryFailed")}</p>
          <Button size="sm" variant="outline" onClick={retrySummary}>
            {t("reconciliation.workspace.retrySummary")}
          </Button>
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-3">
        {amountKeys.map((key) => (
          <div
            key={key}
            role="group"
            aria-label={t(`reconciliation.${key}`)}
            className="min-w-0 rounded-xl border bg-card p-4"
          >
            <p className="text-xs font-medium text-muted-foreground">
              {t(`reconciliation.${key}`)} <span className="float-right font-normal">USD</span>
            </p>
            <p
              title={detail.totals[key]}
              className="mt-2 break-all font-mono text-xl font-semibold lg:text-2xl tracking-tight tabular-nums"
            >
              <ReconciliationAmount value={detail.totals[key]} difference={key === "difference_usd"} />
            </p>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <p>{t("reconciliation.counts", { records: detail.record_count, matched: detail.matched_count })}</p>
        <ReconciliationRunInfo detail={detail} />
      </div>
      {precision.count > 0 && (
        <p
          aria-label={t("reconciliation.workspace.precisionSummaryTitle")}
          className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground"
        >
          <span>{t("reconciliation.workspace.tinySummary", { count: precision.count })}</span>
          <span>
            {t("reconciliation.workspace.precisionNet")} <ReconciliationAmount value={precision.net} difference /> USD
          </span>
          <span>
            {t("reconciliation.workspace.precisionAbsolute")}{" "}
            <ReconciliationAmount value={precision.absolute} difference /> USD
          </span>
        </p>
      )}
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
          <div
            role="group"
            aria-label={t("reconciliation.workspace.relationshipFilter")}
            className="grid w-full gap-2 sm:grid-cols-3"
          >
            {(["supplier_only", "xhub_only", "paired"] as const).map((value) => (
              <Button
                key={value}
                variant={relationship === value ? "secondary" : "outline"}
                aria-pressed={relationship === value}
                className="h-auto min-h-14 justify-between whitespace-normal px-3 py-2 text-left"
                onClick={() => selectRelationship(value)}
              >
                <span>{t(`reconciliation.workspace.relationships.${value}`)}</span>
                <span className="rounded bg-muted px-2 py-0.5 text-sm tabular-nums">
                  {periodFindings.filter((f) => billRelationship(f) === value).length}
                </span>
              </Button>
            ))}
          </div>
          <Button size="sm" variant="outline" disabled={busy} onClick={onExport}>
            <ArrowDownToLine aria-hidden />
            {t("reconciliation.export")}
          </Button>
          <div className="flex w-full flex-wrap items-center gap-2">
            <ReconciliationSelect
              aria-label={t("reconciliation.workspace.reviewStatusFilter")}
              value={group}
              className="w-full sm:w-52"
              onChange={(event) => selectReviewStatus(event.target.value)}
            >
              {["all", "equal", "differences", "pending", "failed"].map((value) => (
                <option key={value} value={value}>
                  {t(`reconciliation.workspace.${value}`)}
                </option>
              ))}
            </ReconciliationSelect>
            <Button size="sm" variant="ghost" onClick={clearFilters}>
              {t("reconciliation.workspace.clearFilters")}
            </Button>
          </div>
          {unknownRelationships > 0 && (
            <p className="text-xs text-amber-800 dark:text-amber-200">
              {t("reconciliation.workspace.unknownRelationships", { count: unknownRelationships })}
            </p>
          )}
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
        </div>
        <div className="max-h-[32rem] overflow-auto">
          <table
            aria-label={t("reconciliation.workspace.comparisonRecords")}
            className="w-full min-w-[760px] text-left text-sm"
          >
            <caption className="sr-only">{t("reconciliation.workspace.comparisonRecords")}</caption>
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
                      className={`inline-flex whitespace-nowrap rounded-md px-2 py-1 text-xs ${["pending", "differences"].includes(comparisonStatus(finding, context)) ? "bg-amber-100/60 text-amber-900 dark:bg-amber-900/30 dark:text-amber-200" : "bg-muted text-muted-foreground"}`}
                    >
                      {t(`reconciliation.workspace.comparisonStatuses.${comparisonStatus(finding, context)}`)}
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
                        excluded={finding.reasons.includes("out_of_scope")}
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
      {excludedFindings.length > 0 && (
        <details className="rounded-xl border bg-card text-sm">
          <summary className="cursor-pointer px-4 py-3 font-medium">
            {t("reconciliation.workspace.excludedCollectionTitle", { count: excludedFindings.length })}
          </summary>
          <div className="space-y-3 border-t p-4">
            <p className="text-xs text-muted-foreground">{t("reconciliation.workspace.outsideHelp")}</p>
            <p className="text-xs text-muted-foreground">
              {t("reconciliation.workspace.billingWindow", {
                from: displayTime(detail.from, locale, detail.source?.timezone),
                to: displayTime(detail.to, locale, detail.source?.timezone),
              })}
            </p>
            <div className="max-h-96 overflow-auto rounded-lg border">
              <table
                aria-label={t("reconciliation.workspace.excludedCollectionTable")}
                className="w-full min-w-[520px] text-left text-sm"
              >
                <thead className="sticky top-0 bg-muted">
                  <tr>
                    <th className="px-3 py-2 font-medium">{t("reconciliation.model")}</th>
                    <th className="px-3 py-2 font-medium">{t("reconciliation.workspace.exclusionReason")}</th>
                    <th className="px-3 py-2 font-medium">{t("reconciliation.workspace.actions")}</th>
                  </tr>
                </thead>
                <tbody>
                  {excludedFindings
                    .slice(currentExcludedPage * pageSize, (currentExcludedPage + 1) * pageSize)
                    .map((finding) => (
                      <tr key={finding.id} className="border-t">
                        <td className="max-w-64 px-3 py-2">
                          <p className="truncate font-medium" title={finding.model}>
                            {finding.model}
                          </p>
                          <p
                            className="mt-1 truncate font-mono text-xs text-muted-foreground"
                            title={finding.request_id}
                          >
                            {finding.request_id || t("reconciliation.unknown")}
                          </p>
                        </td>
                        <td className="px-3 py-2">
                          <ReconciliationFindingContext finding={finding} context={context} compact />
                        </td>
                        <td className="px-3 py-2 text-right">
                          <Button size="sm" variant="ghost" onClick={() => setFindingId(finding.id)}>
                            {t("reconciliation.evidence")}
                            <ArrowRight aria-hidden />
                          </Button>
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
              <span>
                {t("reconciliation.workspace.pagination", {
                  page: currentExcludedPage + 1,
                  pages: excludedPages,
                  count: excludedFindings.length,
                })}
              </span>
              <div className="flex gap-2">
                <Button
                  size="icon-sm"
                  variant="outline"
                  aria-label={t("reconciliation.workspace.previousExcluded")}
                  disabled={currentExcludedPage === 0}
                  onClick={() => setExcludedPage(currentExcludedPage - 1)}
                >
                  <ChevronLeft aria-hidden />
                </Button>
                <Button
                  size="icon-sm"
                  variant="outline"
                  aria-label={t("reconciliation.workspace.nextExcluded")}
                  disabled={currentExcludedPage + 1 >= excludedPages}
                  onClick={() => setExcludedPage(currentExcludedPage + 1)}
                >
                  <ChevronRight aria-hidden />
                </Button>
              </div>
            </div>
          </div>
        </details>
      )}
      {selected && (
        <ReconciliationFinding
          key={selected.id}
          finding={selected}
          runId={detail.id}
          context={context}
          onSaved={refreshReview}
          accessToken={accessToken}
          onClose={() => setFindingId("")}
        />
      )}
    </section>
  );
}
