import { useI18n } from "@/i18n";
import type { MyModelCard, ModelPriceRate, ModelPriceTier } from "./grantedModelCards";
import {
  currentModelRates,
  formatPriceNumber,
  formatPriceUSD,
  referenceForRate,
  referenceReasonKey,
} from "./modelPriceReference";

const sides = ["input", "output", "cache_read", "cache_write", "batch_input", "batch_output"];
const variants = ["uncached", "cached", "1h", "30m", "12h", "search"];
const windows = ["peak", "offpeak"];
const units = ["token", "query", "second", "picture"];

/** 展示一项已确认计价的完整维度；未知协议枚举原样保留，已支持的 audio/显式缓存使用双语名称。 */
function RateLabel({ rate }: { rate: ModelPriceRate }) {
  const { t } = useI18n();
  let variant = rate.variant;
  if (variant === "a") variant = t("myModels.audioVariant");
  else if (variant === "ex") variant = t("myModels.explicitCache");
  else if (variants.includes(variant ?? "")) variant = t("marketSync.variant." + variant);
  return (
    <>
      {sides.includes(rate.side) ? t("marketSync.side." + rate.side) : rate.side}
      {variant && <span className="ml-2 text-muted-foreground">{variant}</span>}
      {rate.window !== "all" && (
        <span className="ml-2 text-muted-foreground">
          {windows.includes(rate.window) ? t("marketSync.window." + rate.window) : rate.window}
        </span>
      )}
    </>
  );
}

/** 逐项显示完整精度与同一来源原币；rates/tier 对应当前表格，不另行查价或推算汇率，默认收起。 */
function ExactPriceDetails({
  model,
  rates,
  tier,
}: {
  model: MyModelCard;
  rates: ModelPriceRate[];
  tier?: ModelPriceTier;
}) {
  const { t } = useI18n();
  return (
    <details className="rounded-lg border p-3 text-sm">
      <summary className="cursor-pointer font-medium">{t("myModels.exactPrices")}</summary>
      <dl className="mt-3 divide-y">
        {rates.map((rate, index) => {
          const ref = referenceForRate(model, rate, tier);
          const scale = rate.measure === "token" ? 1_000_000 : 1;
          const original = ref?.original_quote;
          const originalValues = original
            ? {
                amount: formatPriceNumber(original.amount, true),
                currency: original.currency,
                size: formatPriceNumber(original.unit_size, true),
                unit: original.unit_name,
              }
            : undefined;
          return (
            <div key={index} className="space-y-1 py-2">
              <dt className="font-medium">
                <RateLabel rate={rate} />
              </dt>
              <dd className="break-words tabular-nums">
                {t("myModels.exactCurrent", {
                  price: formatPriceUSD(rate.usd * scale, true) || t("Price unavailable"),
                })}
                {" / "}
                {units.includes(rate.measure) ? t("marketSync.unit." + rate.measure) : rate.measure}
              </dd>
              {ref?.reference_usd != null && (
                <dd className="break-words tabular-nums">
                  {t("myModels.exactReference", { price: formatPriceUSD(ref.reference_usd * scale, true) })}
                </dd>
              )}
              {originalValues && (
                <dd className="break-words text-muted-foreground">{t("myModels.originalQuote", originalValues)}</dd>
              )}
              {ref?.reason && <dd className="text-muted-foreground">{t(referenceReasonKey(ref.reason))}</dd>}
            </div>
          );
        })}
      </dl>
    </details>
  );
}

/** 渲染同一档位的现价、参考与倍率；只以服务端严格匹配结果展示，不能由 UI 除法补出未知倍率。 */
function RatesTable({
  model,
  rates,
  caption,
  tier,
}: {
  model: MyModelCard;
  rates: ModelPriceRate[];
  caption: string;
  tier?: ModelPriceTier;
}) {
  const { t } = useI18n();
  const comparison = Boolean(model.price_reference);
  return (
    <div className="space-y-3">
      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full text-left text-sm">
          <caption className="sr-only">{caption}</caption>
          <thead className="bg-muted/50">
            <tr>
              <th className="p-3">{t("myModels.item")}</th>
              {comparison && (
                <>
                  <th className="p-3 text-right">{t("myModels.referencePrice")}</th>
                  <th className="p-3 text-right">{t("myModels.relativeMultiplier")}</th>
                </>
              )}
              <th className="p-3 text-right">{t(comparison ? "myModels.currentPrice" : "myModels.unitPrice")}</th>
            </tr>
          </thead>
          <tbody>
            {rates.map((rate, index) => {
              const ref = referenceForRate(model, rate, tier);
              const scale = rate.measure === "token" ? 1_000_000 : 1;
              const ratio = ref?.relative_multiplier == null ? "" : formatPriceNumber(ref.relative_multiplier);
              return (
                <tr key={index} className="border-t">
                  <td className="p-3">
                    <RateLabel rate={rate} />
                  </td>
                  {comparison && (
                    <>
                      <td className="p-3 text-right tabular-nums">
                        {ref?.reference_usd == null
                          ? t("myModels.referenceUnknown")
                          : formatPriceUSD(ref.reference_usd * scale)}
                      </td>
                      <td
                        className="p-3 text-right tabular-nums"
                        title={ref?.reason ? t(referenceReasonKey(ref.reason)) : undefined}
                      >
                        {ratio ? t("myModels.multiplierValue", { value: ratio }) : t("myModels.referenceUnknown")}
                      </td>
                    </>
                  )}
                  <td
                    className="whitespace-nowrap p-3 text-right tabular-nums"
                    title={formatPriceUSD(rate.usd * scale, true)}
                  >
                    {formatPriceUSD(rate.usd * scale) || t("Price unavailable")}
                    <span className="ml-1 text-muted-foreground">
                      / {units.includes(rate.measure) ? t("marketSync.unit." + rate.measure) : rate.measure}
                    </span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <ExactPriceDetails model={model} rates={rates} tier={tier} />
    </div>
  );
}

/** 展示当前参考来源、时间和边界；市场参考不是历史官价或上游配置倍率，失败状态不影响现价可见。 */
function ReferenceContext({ model }: { model: MyModelCard }) {
  const { t } = useI18n();
  const ref = model.price_reference;
  if (!ref) return null;
  return (
    <div className="space-y-2 rounded-lg bg-muted/40 p-3 text-sm text-muted-foreground">
      <p>{t("myModels.referenceHelp")}</p>
      {ref.source && (
        <p>
          <a className="underline underline-offset-2" href={ref.source} target="_blank" rel="noreferrer">
            {t("myModels.referenceSource")}
          </a>
          {ref.generated_at && (
            <span className="ml-2">{t("myModels.referenceUpdated", { time: ref.generated_at })}</span>
          )}
        </p>
      )}
      {ref.status !== "available" && <p role="status">{t(referenceReasonKey(ref.reason))}</p>}
    </div>
  );
}

/** 展示当前部署的完整计价与只读参考；model 来自授权接口，分档、TTL、时段和搜索单位保持独立。
 * 不读取管理凭据、不改价；默认短数字，展开后可核对精确值和 Modelink 原币报价。 */
export function ModelPriceDetails({ model }: { model: MyModelCard }) {
  const { t, locale } = useI18n();
  const rates = currentModelRates(model);
  let content = rates.length ? (
    <RatesTable model={model} rates={rates} caption={t("myModels.pricing")} />
  ) : (
    <p>{t("Price unavailable")}</p>
  );
  if (model.price_tiers?.length)
    content = (
      <>
        <p className="text-sm text-muted-foreground">{t("consoleUi.tierPriceHelp")}</p>
        {model.price_tiers.map((tier, index) => {
          const title = t("marketSync.inputTier", {
            lower: tier.input_range[0].toLocaleString(locale),
            upper: tier.input_range[1].toLocaleString(locale),
          });
          return (
            <section key={index} aria-label={title} className="space-y-2">
              <h3 className="text-sm font-medium">{title}</h3>
              <RatesTable model={model} rates={tier.rates} caption={title} tier={tier} />
            </section>
          );
        })}
      </>
    );
  return (
    <div className="space-y-4">
      <ReferenceContext model={model} />
      {content}
    </div>
  );
}
