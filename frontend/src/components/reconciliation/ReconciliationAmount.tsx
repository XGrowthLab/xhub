"use client";
import { useT } from "@/i18n";
import { isTinyDifference, previewAmount, type MissingAmountReason } from "./presentation";

/** 统一最多六位小数金额预览；参数包含原始金额、展示标记和可选缺值原因，返回本地化文字及原值提示。
 * 范围外优先使用横线；已证实精度内差额显示 0，缺配对或缺金额不得补零；不改原始记账。 */
export default function ReconciliationAmount({
  value,
  difference = false,
  excluded = false,
  withinPrecision = false,
  missingReason,
}: {
  value?: string;
  difference?: boolean;
  excluded?: boolean;
  withinPrecision?: boolean;
  missingReason?: MissingAmountReason;
}) {
  const t = useT();
  if (excluded)
    return (
      <span
        title={t("reconciliation.workspace.excludedAmount")}
        aria-label={t("reconciliation.workspace.excludedAmount")}
      >
        —
      </span>
    );
  if (value == null || value === "")
    return (
      <span className="font-sans text-muted-foreground">
        {t(missingReason ? `reconciliation.workspace.${missingReason}` : "reconciliation.unknown")}
      </span>
    );
  if (withinPrecision && difference)
    return (
      <span
        title={t("reconciliation.workspace.originalAmount", { value })}
        aria-label={t("reconciliation.workspace.statuses.within_precision")}
      >
        0
      </span>
    );
  return (
    <span title={t("reconciliation.workspace.originalAmount", { value })}>
      {difference && isTinyDifference(value) ? t("reconciliation.workspace.tinyDifference") : previewAmount(value)}
    </span>
  );
}
