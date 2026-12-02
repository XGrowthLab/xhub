"use client";
import { useT } from "@/i18n";
import { isTinyDifference, previewAmount, type MissingAmountReason } from "./presentation";

/** 统一金额预览；参数包含原始金额、精度、展示标记和可选缺值原因，返回本地化文字及原值提示。
 * 范围外优先使用横线；无配对账单明确指出缺少的一侧，账单本身缺金额仍为未知；不改记账。 */
export default function ReconciliationAmount({
  value,
  digits = 6,
  difference = false,
  excluded = false,
  withinPrecision = false,
  missingReason,
}: {
  value?: string;
  digits?: 4 | 6;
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
        —
      </span>
    );
  return (
    <span title={t("reconciliation.workspace.originalAmount", { value })}>
      {difference && isTinyDifference(value)
        ? t("reconciliation.workspace.tinyDifference")
        : previewAmount(value, digits)}
    </span>
  );
}
