"use client";
import { useT, type TFunction } from "@/i18n";

/** 将服务端原因/维度代码映射为当前语言，未识别代码仍以本地化说明保留证据；不展示任意服务端正文。 */
export function pricingLabel(t: TFunction, group: string, code: string): string {
  const key = `reconciliation.pricing.${group}.${code}`;
  const value = t(key);
  return value === key ? t("reconciliation.pricing.unknownCode", { code }) : value;
}

/** 展示去重的计费边界或失败原因；支持带维度的原因，调用方传入只读代码列表，不影响金额。 */
export function PricingReasons({ reasons = [] }: { reasons?: string[] }) {
  const t = useT();
  return (
    <ul className="list-inside list-disc text-sm text-muted-foreground">
      {[...new Set(reasons)].map((reason) => {
        const [code, dimension] = reason.split(":", 2);
        return (
          <li key={reason}>
            {code === "unsupported_price_dimension"
              ? t("reconciliation.pricing.unsupportedDimension", {
                  dimension: pricingLabel(t, "dimensions", dimension ?? ""),
                })
              : pricingLabel(t, "reasons", reason)}
          </li>
        );
      })}
    </ul>
  );
}
