"use client";
import { useState } from "react";
import { Info } from "lucide-react";
import { useI18n, useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { displayTime } from "./presentation";
import type { Run } from "./types";

/** 主动查看采集的冻结范围与原始金额；参数为不可变批次，返回次级按钮及对话框。
 * 默认不占结果页篇幅；完整精确值仅展开后显示，来源限制与导出一致，不补造缺失证据或写账。 */
export default function ReconciliationRunInfo({ detail }: { detail: Run }) {
  const t = useT();
  const { locale } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
        <Info aria-hidden />
        {t("reconciliation.workspace.collectionInfo")}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85dvh] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{t("reconciliation.workspace.collectionInfo")}</DialogTitle>
            <DialogDescription>
              {t("reconciliation.workspace.billingWindow", {
                from: displayTime(detail.from, locale, detail.source?.timezone),
                to: displayTime(detail.to, locale, detail.source?.timezone),
              })}
            </DialogDescription>
          </DialogHeader>
          <dl className="grid gap-3 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-muted-foreground">{t("reconciliation.source")}</dt>
              <dd>{detail.source?.name || t("reconciliation.unknown")}</dd>
            </div>
            <div>
              <dt className="text-muted-foreground">{t("reconciliation.timezone")}</dt>
              <dd>{detail.source?.timezone || t("reconciliation.unknown")}</dd>
            </div>
            {detail.source && (
              <div className="sm:col-span-2">
                <dt className="text-muted-foreground">{t("reconciliation.suppliers")}</dt>
                <dd>
                  {(detail.source.supplier_names ?? detail.source.supplier_ids).join(", ") ||
                    t("reconciliation.unknown")}
                </dd>
              </div>
            )}
          </dl>
          {!!detail.limitations?.length && (
            <ul className="space-y-2 text-sm text-muted-foreground">
              {detail.limitations.map((reason) => (
                <li key={reason}>{t(`reconciliation.reasons.${reason}`)}</li>
              ))}
            </ul>
          )}
          <details className="rounded-lg border p-3">
            <summary className="cursor-pointer text-sm font-medium">
              {t("reconciliation.workspace.originalAmounts")}
            </summary>
            <dl className="mt-3 space-y-2 text-xs">
              {(["xhub_usd", "supplier_usd", "difference_usd"] as const).map((key) => (
                <div key={key}>
                  <dt className="text-muted-foreground">{t(`reconciliation.${key}`)}</dt>
                  <dd className="break-all font-mono">{detail.totals[key]} USD</dd>
                </div>
              ))}
            </dl>
            <p className="mt-3 break-all text-xs text-muted-foreground">
              {t("reconciliation.workspace.runIdentifier", { id: detail.id })}
            </p>
          </details>
        </DialogContent>
      </Dialog>
    </>
  );
}
