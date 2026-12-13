"use client";

import { useState } from "react";
import { Download } from "lucide-react";
import { useI18n } from "@/i18n";
import { fetchBudgetCycleReport, type BudgetCycleReportFile } from "@/lib/http/budgetCycles";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { saveMonthlyDownload } from "@/components/monthly_forms/MonthlyControls";
import { BudgetCycleError } from "./Feedback";
import { budgetCycleReportRange, defaultBudgetReportDates, formatBudgetCycleDate } from "./state";

/** 独立周期报表入口；只由有 usage.export 的页面挂载，日期明确使用 UTC，后台再次裁剪权限。
 * 工具栏按钮打开对话框，关闭后保留当前组织的日期及快照。接收组织与会话，下载成功后保留快照编号/版本；失败不生成文件，修改日期不会篡改旧快照。 */
export default function BudgetCycleExport({
  accessToken,
  organizationID,
}: {
  accessToken: string;
  organizationID: string;
}) {
  const { t, locale } = useI18n();
  const [dates, setDates] = useState(() => defaultBudgetReportDates(new Date()));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [invalid, setInvalid] = useState(false);
  const [report, setReport] = useState<Omit<BudgetCycleReportFile, "blob"> | null>(null);

  /** 根据显式区间生成报表，或重新验权下载当前快照；参数选择快照模式，成功才触发浏览器保存。
   * 不缓存 Blob；历史下载每次经过服务器权限检查，旧权限被撤销时不能依靠页面状态绕过。 */
  const download = async (snapshot: boolean) => {
    if (busy) return;
    const range = budgetCycleReportRange(dates);
    setInvalid(!snapshot && !range);
    if (snapshot ? !report?.id : !range) return;
    setBusy(true);
    setError(null);
    try {
      const result = await fetchBudgetCycleReport(
        accessToken,
        snapshot ? { id: report!.id } : { organization_id: organizationID, ...range! },
        locale,
      );
      saveMonthlyDownload(result);
      const metadata = {
        filename: result.filename,
        id: result.id,
        version: result.version,
        createdAt: result.createdAt,
      };
      setReport(metadata);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog>
      <DialogTrigger render={<Button variant="outline" size="sm" />}>
        <Download aria-hidden />
        {t("budgetCycles.exportTitle")}
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader className="pr-6">
          <DialogTitle>{t("budgetCycles.exportTitle")}</DialogTitle>
          <DialogDescription>{t("budgetCycles.exportHint")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <BudgetCycleError error={error} />
          {invalid && (
            <p role="alert" className="text-sm text-destructive">
              {t("budgetCycles.exportRangeInvalid")}
            </p>
          )}
          <fieldset disabled={busy} className="grid gap-4 sm:grid-cols-2">
            <label className="grid gap-2 text-sm font-medium">
              {t("budgetCycles.exportStart")}
              <Input
                type="date"
                value={dates.start}
                onChange={(event) => setDates({ ...dates, start: event.target.value })}
              />
            </label>
            <label className="grid gap-2 text-sm font-medium">
              {t("budgetCycles.exportEnd")}
              <Input
                type="date"
                value={dates.end}
                onChange={(event) => setDates({ ...dates, end: event.target.value })}
              />
            </label>
          </fieldset>
          <Button disabled={busy} onClick={() => download(false)}>
            <Download className="size-4" aria-hidden />
            {t(busy ? "budgetCycles.pending" : "budgetCycles.exportDownload")}
          </Button>
          {report && (
            <div className="space-y-2 rounded-lg bg-muted/50 p-3">
              <p role="status" className="text-sm text-muted-foreground">
                {t("budgetCycles.exportSaved", {
                  version: report.version || "—",
                  time: formatBudgetCycleDate(report.createdAt, locale, "UTC"),
                })}
              </p>
              {report.id && (
                <Button variant="ghost" disabled={busy} onClick={() => download(true)}>
                  {t("budgetCycles.exportSnapshot")}
                </Button>
              )}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
