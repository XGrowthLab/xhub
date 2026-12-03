"use client";
import { Download } from "lucide-react";
import { useI18n, useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import { ReconciliationSelect } from "./ReconciliationControls";
import { displayTime } from "./presentation";
import type { Run } from "./types";

/** 历史采集次级入口，展示原窗口、固定选择与分页；参数由父页提供，组件不读取或修改账单。
 * 选择及加载动作由回调执行；窗口可能重叠，文案明确禁止将批次金额相加，空态/加载/双语随父状态更新。 */
export default function ReconciliationHistory({
  runs,
  detail,
  historyMode,
  historyBusy,
  busy,
  nextCursor,
  timezone,
  onSelect,
  onMore,
}: {
  runs: Run[];
  detail: Run | null;
  historyMode: boolean;
  historyBusy: boolean;
  busy: boolean;
  nextCursor: string;
  timezone?: string;
  onSelect: (id: string) => void;
  onMore: () => void;
}) {
  const t = useT();
  const { locale } = useI18n();
  return (
    <details className="rounded-lg border bg-card p-4" open={historyMode || undefined}>
      <summary className="cursor-pointer text-sm font-medium">{t("reconciliation.period.history")}</summary>
      <p className="my-3 text-xs text-muted-foreground">{t("reconciliation.period.historyHelp")}</p>
      <section aria-label={t("reconciliation.runs")} className="flex flex-wrap items-end gap-3">
        <label className="block w-full min-w-0 space-y-1.5 text-xs font-medium text-muted-foreground sm:max-w-2xl sm:flex-1">
          {t("reconciliation.runs")}
          <ReconciliationSelect
            aria-label={t("reconciliation.runs")}
            value={detail?.id ?? ""}
            disabled={busy || historyBusy || !runs.length}
            onChange={(event) => onSelect(event.target.value)}
          >
            <option value="">{t(historyBusy ? "reconciliation.loadingRuns" : "reconciliation.noRuns")}</option>
            {runs.map((run) => (
              <option key={run.id} value={run.id}>
                {t("reconciliation.workspace.runOption", {
                  created: displayTime(run.created_at, locale, timezone),
                  count: run.record_count,
                })}
              </option>
            ))}
          </ReconciliationSelect>
        </label>
        <Button
          variant="outline"
          size="sm"
          disabled={busy || historyBusy || !runs.length}
          onClick={() => onSelect(detail?.id || runs[0].id)}
        >
          {t("reconciliation.period.viewHistory")}
        </Button>
        {nextCursor && (
          <Button variant="outline" disabled={historyBusy} onClick={onMore}>
            <Download aria-hidden />
            {t("reconciliation.loadMoreRuns")}
          </Button>
        )}
        {detail && (
          <p className="w-full text-xs text-muted-foreground">
            {t("reconciliation.workspace.billingWindow", {
              from: displayTime(detail.from, locale, detail.source?.timezone ?? timezone),
              to: displayTime(detail.to, locale, detail.source?.timezone ?? timezone),
            })}
          </p>
        )}
      </section>
      {!runs.length && !historyBusy && (
        <p className="mt-3 text-sm text-muted-foreground">{t("reconciliation.noRuns")}</p>
      )}
    </details>
  );
}
