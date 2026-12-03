"use client";
import { useState } from "react";
import { History, Download } from "lucide-react";
import { useI18n, useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { ReconciliationSelect } from "./ReconciliationControls";
import { displayTime } from "./presentation";
import type { Run } from "./types";

/** 通过显式对话框定位已保存的导入/采集记录；参数为轻量摘要、当前阅读项和异步操作回调。
 * 打开只显示摘要，选择后点击查看才读取完整证据；分页保留选择，失败可重试，不把窗口金额相加。 */
export default function ReconciliationHistory({
  runs,
  detail,
  historyBusy,
  busy,
  nextCursor,
  timezone,
  error,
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
  error?: string;
  onSelect: (id: string) => void;
  onMore: () => void;
}) {
  const t = useT();
  const { locale } = useI18n();
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState("");
  const selected = runs.find((run) => run.id === chosen) ?? runs.find((run) => run.id === detail?.id) ?? runs[0];
  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
        <History aria-hidden />
        {t("reconciliation.period.history")}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{t("reconciliation.period.history")}</DialogTitle>
            <DialogDescription>{t("reconciliation.period.historyHelp")}</DialogDescription>
          </DialogHeader>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {t(`reconciliation.errors.${error}`)}
            </p>
          )}
          <section aria-label={t("reconciliation.runs")} className="space-y-4">
            <label className="block space-y-1.5 text-xs font-medium text-muted-foreground">
              {t("reconciliation.runs")}
              <ReconciliationSelect
                aria-label={t("reconciliation.runs")}
                value={selected?.id ?? ""}
                disabled={busy || historyBusy || !runs.length}
                onChange={(event) => setChosen(event.target.value)}
              >
                {!runs.length && (
                  <option value="">{t(historyBusy ? "reconciliation.loadingRuns" : "reconciliation.noRuns")}</option>
                )}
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
            {selected && (
              <p className="text-xs text-muted-foreground">
                {t("reconciliation.workspace.billingWindow", {
                  from: displayTime(selected.from, locale, selected.source?.timezone ?? timezone),
                  to: displayTime(selected.to, locale, selected.source?.timezone ?? timezone),
                })}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              {nextCursor && (
                <Button variant="outline" disabled={historyBusy} onClick={onMore}>
                  <Download aria-hidden />
                  {t("reconciliation.loadMoreRuns")}
                </Button>
              )}
              <Button
                disabled={busy || historyBusy || !selected}
                onClick={() => {
                  if (selected) {
                    setOpen(false);
                    onSelect(selected.id);
                  }
                }}
              >
                {t("reconciliation.period.viewHistory")}
              </Button>
            </div>
            {!runs.length && !historyBusy && (
              <p className="text-sm text-muted-foreground">{t("reconciliation.noRuns")}</p>
            )}
          </section>
        </DialogContent>
      </Dialog>
    </>
  );
}
