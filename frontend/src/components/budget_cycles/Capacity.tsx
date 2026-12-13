"use client";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { useI18n } from "@/i18n";
import type { CycleCapacity } from "./types";

/** 将后台额度树校验渲染成组织、团队分行的容量表。输入已按权限裁剪，空上限表示共享；超出金额用数字及图标双重提示。 */
export default function Capacity({ rows }: { rows?: CycleCapacity[] }) {
  const { locale, t } = useI18n();
  if (!rows?.length) return null;
  const usd = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 0,
    maximumFractionDigits: 4,
  });
  const gap = rows.some((x) => x.gap > 1e-9);
  return (
    <section
      className="overflow-hidden rounded-xl border bg-card text-sm"
      aria-label={t("budgetCycles.launch.capacity")}
    >
      <div className="max-h-64 divide-y overflow-auto">
        {rows.map((r) => (
          <div key={r.id} className="grid items-center gap-2 px-4 py-3 lg:grid-cols-[minmax(8rem,1fr)_2fr_auto]">
            <span className="break-words font-medium">{r.team || t("budgetCycles.launch.org")}</span>
            <dl className="grid grid-cols-3 gap-2 text-xs tabular-nums">
              {(["cap", "available", "reserved"] as const).map((k, i) => {
                const v = [r.limit, r.available, r.reserved][i];
                return (
                  <div key={k}>
                    <dt className="text-muted-foreground">{t(`budgetCycles.launch.${k}`)}</dt>
                    <dd className="mt-1 break-all text-sm font-medium">
                      {v == null
                        ? t(r.team ? "budgetCycles.launch.shared" : "budgetCycles.launch.noLimit")
                        : usd.format(v)}
                    </dd>
                  </div>
                );
              })}
            </dl>
            {r.gap > 1e-9 ? (
              <span className="flex items-center gap-1 text-xs font-medium text-destructive">
                <AlertTriangle className="size-4" aria-hidden />
                {t("budgetCycles.launch.gap", { amount: usd.format(r.gap) })}
              </span>
            ) : (
              <span className="flex items-center gap-1 text-xs text-emerald-700 dark:text-emerald-400">
                <CheckCircle2 className="size-4" aria-hidden />
                {t("budgetCycles.launch.fits")}
              </span>
            )}
          </div>
        ))}
      </div>
      {gap && (
        <p role="alert" className="border-t bg-destructive/5 px-4 py-2 text-xs leading-5 text-destructive">
          {t("budgetCycles.launch.gapHelp")}
        </p>
      )}
    </section>
  );
}
