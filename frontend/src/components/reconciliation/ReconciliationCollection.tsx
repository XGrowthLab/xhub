"use client";
import { ChevronDown, Upload } from "lucide-react";
import { useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import ReconciliationJobs from "./ReconciliationJobs";
import type { Run, Source } from "./types";

/** 统一自定义日期采集、每日计划与折叠导入；参数包含父级草稿及显式操作回调。
 * 仅负责展示，日期按来源时区且含结束日；文件先预览后提交，缺凭据仍可导入且不误启自动采集。 */
export default function ReconciliationCollection({
  source,
  accessToken,
  busy,
  from,
  to,
  setFrom,
  setTo,
  quotaUnit,
  setQuotaUnit,
  records,
  filename,
  onChooseFile,
  onImport,
  onRun,
  onStart,
}: {
  source: Source;
  accessToken: string;
  busy: boolean;
  from: string;
  to: string;
  setFrom: (value: string) => void;
  setTo: (value: string) => void;
  quotaUnit: string;
  setQuotaUnit: (value: string) => void;
  records: Record<string, unknown>[] | null;
  filename: string;
  onChooseFile: (file?: File) => void;
  onImport: () => void;
  onRun: (run: Run) => void;
  onStart: () => void;
}) {
  const t = useT();
  const periodInvalid = [from, to].includes("") || from > to;
  return (
    <section
      aria-label={t("reconciliation.collection")}
      className="space-y-5 rounded-xl border bg-card p-5 text-sm [&_label]:space-y-1.5"
    >
      <h2 className="text-base font-semibold">{t("reconciliation.collection")}</h2>
      <p className="text-xs text-muted-foreground">{t("reconciliation.periodHelp", { timezone: source.timezone })}</p>

      <div className="flex flex-wrap gap-4">
        <label className="w-full min-w-0 sm:w-auto">
          {t("reconciliation.from")}
          <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label className="w-full min-w-0 sm:w-auto">
          {t("reconciliation.to")}
          <Input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} />
        </label>
      </div>
      <ReconciliationJobs
        key={source.id + ":" + source.updated_at}
        source={source}
        from={from}
        to={to}
        accessToken={accessToken}
        onRun={onRun}
        onStart={onStart}
      />
      {!source.has_credential && <p className="text-sm text-muted-foreground">{t("reconciliation.importOnly")}</p>}
      <details className="group rounded-lg border p-4">
        <summary className="flex cursor-pointer items-center gap-2 font-medium">
          <Upload aria-hidden className="size-4" />
          {t("reconciliation.workspace.fileImport")}
          <ChevronDown aria-hidden className="ml-auto size-4 shrink-0 transition-transform group-open:rotate-180" />
        </summary>
        <div className="mt-4 space-y-3">
          {source.platform === "newapi" && (
            <label>
              {t("reconciliation.quotaUnit")}
              <Input inputMode="decimal" value={quotaUnit} onChange={(e) => setQuotaUnit(e.target.value)} />
            </label>
          )}
          <label className="block">
            {t("reconciliation.file")}
            <Input
              type="file"
              accept=".json,.ndjson,.jsonl,.csv"
              disabled={busy}
              onChange={(event) => onChooseFile(event.target.files?.[0])}
            />
          </label>
          <p className="text-sm text-muted-foreground">{t("reconciliation.fileHelp")}</p>
          {records && (
            <>
              <p>{t("reconciliation.preview", { filename, count: records.length })}</p>
              <details>
                <summary>{t("reconciliation.previewFields")}</summary>
                <pre className="max-h-56 overflow-auto rounded bg-muted p-3">
                  {JSON.stringify(records.slice(0, 3), null, 2)}
                </pre>
              </details>
              <Button disabled={busy || periodInvalid} onClick={onImport}>
                {t("reconciliation.import")}
              </Button>
            </>
          )}
        </div>
      </details>
    </section>
  );
}
