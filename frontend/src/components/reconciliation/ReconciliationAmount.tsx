"use client";
import { useT } from "@/i18n";
import { isTinyDifference, previewAmount } from "./presentation";

/** 统一金额预览；参数包含原始金额、展示精度、差额/范围外/精度内标记，返回本地化文字及原值提示。
 * 范围外和精度内差额使用横线，真正缺金额仍为未知；精度内原值保留在提示中，不改记账。 */
export default function ReconciliationAmount({
  value,
  digits = 6,
  difference = false,
  excluded = false,
  withinPrecision = false,
}: {
  value?: string;
  digits?: 4 | 6;
  difference?: boolean;
  excluded?: boolean;
  withinPrecision?: boolean;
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
  if (value == null) return <span>{t("reconciliation.unknown")}</span>;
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
