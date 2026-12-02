"use client";
import { useT } from "@/i18n";
import { isTinyDifference, previewAmount } from "./presentation";

/** 统一金额预览；参数包含原始金额、展示精度、差额/范围外标记，返回本地化文字及原值提示。
 * 范围外的空金额表示不参与核对，真正缺金额仍为未知；微小差额只改展示，不改变核对状态。 */
export default function ReconciliationAmount({
  value,
  digits = 6,
  difference = false,
  excluded = false,
}: {
  value?: string;
  digits?: 4 | 6;
  difference?: boolean;
  excluded?: boolean;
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
  return (
    <span title={t("reconciliation.workspace.originalAmount", { value })}>
      {difference && isTinyDifference(value)
        ? t("reconciliation.workspace.tinyDifference")
        : previewAmount(value, digits)}
    </span>
  );
}
