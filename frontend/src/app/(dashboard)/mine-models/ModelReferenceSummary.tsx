import { useI18n } from "@/i18n";
import type { MyModelCard } from "./grantedModelCards";
import { formatModelPrice, type PriceSide } from "./modelPriceSummary";
import { formatPriceNumber, referenceSideSummary } from "./modelPriceReference";

/** 在卡片单个输入/输出/缓存项下展示参考及相对倍率；缺乏完整证据时仅提示查看详情，不虚构原价。
 * model/side 为当前授权模型和计量侧；只读展示，所有文案由当前语言提供。 */
export function ModelReferenceSummary({ model, side }: { model: MyModelCard; side: PriceSide }) {
  const { t } = useI18n();
  if (!model.price_reference) return null;
  const summary = referenceSideSummary(model, side);
  return (
    <div className="mt-1 space-y-0.5 text-xs leading-5 text-muted-foreground">
      {summary ? (
        <>
          <p>{t("myModels.referenceSummary", { price: formatModelPrice(summary.reference) })}</p>
          <p>
            {summary.multiplier == null
              ? t("myModels.referenceVaries")
              : t("myModels.relativeMultiplierSummary", { multiplier: formatPriceNumber(summary.multiplier) })}
          </p>
        </>
      ) : (
        <p>{t("myModels.referenceUnavailableShort")}</p>
      )}
    </div>
  );
}
