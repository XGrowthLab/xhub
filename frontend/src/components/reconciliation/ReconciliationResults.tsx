"use client";
import { useState } from "react";
import { useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { Run } from "./types";
import ReconciliationResolution from "./ReconciliationResolution";
import PricingAnalysis from "./PricingAnalysis";

/** 显示持久化批次的金额、完整性、差异与原始证据；参数为批次、忙碌状态和导出回调。
 * 本地筛选不计算或改写费用；带管理员会话时允许打开追加人工处理面板，未知金额与零值分别呈现。
 * 金额保持十进制原文；明细用最小列宽与局部横向滚动承载长编号，避免压成逐字竖排。 */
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
  const [filter, setFilter] = useState("");
  const [review, setReview] = useState("");
  return (
    <section aria-label={t("reconciliation.results")} className="min-w-0 space-y-4 rounded-lg border p-4">
      <h2 className="text-lg font-semibold">{t("reconciliation.results")}</h2>
      {!!detail.created_at && <p>{t("reconciliation.runCreatedAt", { time: detail.created_at })}</p>}
      {detail.source && (
        <dl aria-label={t("reconciliation.sourceSnapshot")} className="rounded-md bg-muted/40 p-3 text-sm">
          <dt className="font-semibold">{t("reconciliation.sourceSnapshot")}</dt>
          <dd>{t("reconciliation.snapshotName", { name: detail.source.name })}</dd>
          {!!detail.source.updated_at && (
            <dd>{t("reconciliation.snapshotUpdatedAt", { time: detail.source.updated_at })}</dd>
          )}
          <dd>
            {t("reconciliation.snapshotSuppliers", {
              names: (detail.source.supplier_names ?? detail.source.supplier_ids).join(", "),
            })}
          </dd>
        </dl>
      )}
      <p>{t(detail.collection_complete ? "reconciliation.collectedScope" : "reconciliation.incompleteScope")}</p>
      <p className="text-sm text-muted-foreground">{t("reconciliation.verificationBoundary")}</p>
      <ul>
        {(detail.limitations ?? []).map((reason) => (
          <li key={reason}>{t(`reconciliation.reasons.${reason}`)}</li>
        ))}
      </ul>
      {!!detail.totals.unknown_amounts && (
        <p role="status">{t("reconciliation.unknownAmounts", { count: detail.totals.unknown_amounts })}</p>
      )}
      {!!detail.totals.noncomparable_currency_records && (
        <p role="status">
          {t("reconciliation.noncomparableCurrencies", { count: detail.totals.noncomparable_currency_records })}
        </p>
      )}
      <dl className="grid gap-4 sm:grid-cols-3">
        {(["xhub_usd", "supplier_usd", "difference_usd"] as const).map((key) => (
          <div key={key} className="min-w-0">
            <dt>{t(`reconciliation.${key}`)}</dt>
            <dd className="break-all font-mono text-xl">{detail.totals[key]} USD</dd>
          </div>
        ))}
      </dl>
      <p>{t("reconciliation.counts", { records: detail.record_count, matched: detail.matched_count })}</p>
      <p className="text-sm text-muted-foreground">{t("reconciliation.noDispatchBoundary")}</p>
      <div className="flex flex-wrap gap-3">
        <label>
          {t("reconciliation.filter")}
          <Input value={filter} onChange={(e) => setFilter(e.target.value)} />
        </label>
        <Button variant="outline" disabled={busy} onClick={onExport}>
          {t("reconciliation.export")}
        </Button>
      </div>
      <div className="max-w-full overflow-x-auto">
        <table className="w-full min-w-[88rem] text-left">
          <thead>
            <tr>
              {["request", "attempt", "model", "status", "xhub_usd", "supplier_usd", "difference_usd", "evidence"].map(
                (key) => (
                  <th key={key} className="whitespace-nowrap border-b p-2">
                    {t(`reconciliation.${key}`)}
                  </th>
                ),
              )}
            </tr>
          </thead>
          <tbody>
            {(detail.findings ?? [])
              .filter(
                (f) =>
                  !filter ||
                  [f.model, f.request_id, f.xhub_request_id, f.xhub_record?.attempt_id, f.xhub_record?.supplier].some(
                    (value) => value?.toLowerCase().includes(filter.toLowerCase()),
                  ),
              )
              .map((finding) => (
                <tr key={finding.id}>
                  <td className="min-w-48 max-w-52 break-all border-b p-2 align-top font-mono text-sm">
                    {finding.request_id || finding.xhub_request_id || t("reconciliation.unknown")}
                  </td>
                  <td className="min-w-56 border-b p-2 align-top text-sm">
                    {finding.xhub_record?.attempt_id ? (
                      <div className="space-y-1">
                        <p className="font-semibold">
                          {t("reconciliation.attemptNumber", { count: finding.xhub_record.attempt_ordinal ?? 0 })}
                        </p>
                        <p>{finding.xhub_record.supplier}</p>
                        <p>{t(`reconciliation.attemptStates.${finding.xhub_record.attempt_state ?? "unknown"}`)}</p>
                        {!!finding.xhub_record.status_code && (
                          <p>{t("reconciliation.upstreamStatus", { status: finding.xhub_record.status_code })}</p>
                        )}
                        <p>
                          {t(
                            finding.xhub_record.attempt_finalized
                              ? "reconciliation.attemptFinalized"
                              : "reconciliation.attemptUnconfirmed",
                          )}
                        </p>
                        <p className="break-all font-mono text-xs">{finding.xhub_record.attempt_id}</p>
                        <p className="break-all text-muted-foreground">
                          {t("reconciliation.callIdentifier", { id: finding.xhub_record.request_id })}
                        </p>
                      </div>
                    ) : (
                      <span>{t("reconciliation.logEvidence")}</span>
                    )}
                  </td>
                  <td className="min-w-48 break-words border-b p-2 align-top">{finding.model}</td>
                  <td className="min-w-28 border-b p-2 align-top">{t(`reconciliation.statuses.${finding.status}`)}</td>
                  {[finding.xhub_amount, finding.supplier_amount, finding.difference].map((amount, index) => (
                    <td key={index} className="whitespace-nowrap border-b p-2 align-top font-mono">
                      {amount ?? t("reconciliation.unknown")}
                    </td>
                  ))}
                  <td className="min-w-56 border-b p-2 align-top">
                    {accessToken && (
                      <Button variant="outline" onClick={() => setReview(finding.id)}>
                        {t("reconciliation.resolution.open")}
                      </Button>
                    )}
                    <details>
                      <summary>{t("reconciliation.evidence")}</summary>
                      <ul>
                        {finding.reasons.map((reason) => (
                          <li key={reason}>{t(`reconciliation.reasons.${reason}`)}</li>
                        ))}
                      </ul>
                      <pre className="max-h-80 max-w-lg overflow-auto">
                        {JSON.stringify({ supplier: finding.supplier_record, xhub: finding.xhub_record }, null, 2)}
                      </pre>
                    </details>
                    <PricingAnalysis analysis={finding.pricing_analysis} />
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
      {accessToken && review && (
        <ReconciliationResolution
          key={`${detail.id}:${review}`}
          accessToken={accessToken}
          runId={detail.id}
          findingId={review}
          onClose={() => setReview("")}
        />
      )}
    </section>
  );
}
