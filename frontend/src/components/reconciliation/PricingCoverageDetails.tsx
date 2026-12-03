"use client";
import { useT } from "@/i18n";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { PricingReasons, pricingLabel } from "./PricingReasons";
import type { PricingCoverage } from "./pricingTypes";

/** 展示单个部署的规则身份、支持维度与边界；参数为只读覆盖项和关闭回调，返回侧栏。
 * 规则未覆盖不代表报价不存在；实际价格来源与规则快照分别显示，不能据此认证已记账金额。 */
export default function PricingCoverageDetails({
  row,
  version,
  onClose,
}: {
  row: PricingCoverage;
  version: string;
  onClose: () => void;
}) {
  const t = useT();
  /** 将当前规则文案键翻译为页面文字；参数不包含用户原始名称，避免改变用户输入。 */
  const text = (key: string) => t(`reconciliation.pricing.${key}`);
  /** 将维度或条件代码转换为本地化列表；空列表保留无，不解释为免费。 */
  const labels = (group: string, codes: string[]) =>
    codes.map((code) => pricingLabel(t, group, code)).join(" · ") || text("none");
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-xl">
        <SheetHeader className="border-b p-6 pr-12">
          <SheetTitle>{text("ruleDetails")}</SheetTitle>
          <SheetDescription className="break-all">{row.name}</SheetDescription>
        </SheetHeader>
        <div className="min-h-0 space-y-5 overflow-y-auto p-6 text-sm">
          <p className="text-muted-foreground">{text("ruleCoverageBoundary")}</p>
          <dl className="space-y-4">
            {(
              [
                ["supplier", row.supplier],
                ["upstreamModel", row.upstream_model],
                ["pricingModel", row.pricing_model],
                ["pricingSource", pricingLabel(t, "sources", row.pricing_source || "unknown")],
                ["coverage", text(row.status === "reference_available" ? "ruleAvailable" : "ruleUnavailable")],
                ["supported", labels("dimensions", row.supported_dimensions)],
                ["missing", labels("dimensions", row.missing_dimensions)],
                ["conditionsTitle", labels("conditions", row.required_context)],
                ["ruleVersion", version],
              ] as const
            ).map(([key, value]) => (
              <div key={key}>
                <dt className="mb-1 text-xs text-muted-foreground">{text(key)}</dt>
                <dd className="break-words">{value || t("reconciliation.unknown")}</dd>
              </div>
            ))}
          </dl>
          {row.disabled && <p>{text("disabled")}</p>}
          <PricingReasons reasons={row.reasons} />
        </div>
      </SheetContent>
    </Sheet>
  );
}
