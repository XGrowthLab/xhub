"use client";
import { useState } from "react";
import { useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { Run } from "./types";
import PricingAnalysis from "./PricingAnalysis";

/** 显示持久化批次的金额、完整性、差异与原始证据；参数为批次、忙碌状态和导出回调。
 * 只在本地筛选，不计算或改写费用；未知金额与明确零值分别呈现，无网络副作用。 */
export default function ReconciliationResults({
  detail,
  busy,
  onExport,
}: {
  detail: Run;
  busy: boolean;
  onExport: () => void;
}) {
  const t = useT();
  const [filter, setFilter] = useState("");
  return (
    <section aria-label={t("reconciliation.results")} className="space-y-4 rounded-lg border p-4">
      <h2 className="text-lg font-semibold">{t("reconciliation.results")}</h2>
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
      <dl className="grid gap-4 sm:grid-cols-3">
        {(["xhub_usd", "supplier_usd", "difference_usd"] as const).map((key) => (
          <div key={key}>
            <dt>{t(`reconciliation.${key}`)}</dt>
            <dd className="font-mono text-xl">{detail.totals[key]} USD</dd>
          </div>
        ))}
      </dl>
      <p>{t("reconciliation.counts", { records: detail.record_count, matched: detail.matched_count })}</p>
      <div className="flex flex-wrap gap-3">
        <label>
          {t("reconciliation.filter")}
          <Input value={filter} onChange={(e) => setFilter(e.target.value)} />
        </label>
        <Button variant="outline" disabled={busy} onClick={onExport}>
          {t("reconciliation.export")}
        </Button>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left">
          <thead>
            <tr>
              {["request", "model", "status", "xhub_usd", "supplier_usd", "difference_usd", "evidence"].map((key) => (
                <th key={key} className="border-b p-2">
                  {t(`reconciliation.${key}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {(detail.findings ?? [])
              .filter(
                (f) =>
                  !filter ||
                  [f.model, f.request_id, f.xhub_request_id].some((value) =>
                    value?.toLowerCase().includes(filter.toLowerCase()),
                  ),
              )
              .map((finding) => (
                <tr key={finding.id}>
                  <td className="max-w-52 break-all border-b p-2">
                    {finding.request_id || finding.xhub_request_id || t("reconciliation.unknown")}
                  </td>
                  <td className="border-b p-2">{finding.model}</td>
                  <td className="border-b p-2">{t(`reconciliation.statuses.${finding.status}`)}</td>
                  {[finding.xhub_amount, finding.supplier_amount, finding.difference].map((amount, index) => (
                    <td key={index} className="border-b p-2 font-mono">
                      {amount ?? t("reconciliation.unknown")}
                    </td>
                  ))}
                  <td className="border-b p-2">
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
    </section>
  );
}
