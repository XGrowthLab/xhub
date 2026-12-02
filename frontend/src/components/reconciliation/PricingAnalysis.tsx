"use client";
import { useT } from "@/i18n";
import { PricingReasons, pricingLabel } from "./PricingReasons";
import type { PricingAnalysisData, PricingReference } from "./pricingTypes";

/** 显示官方参考的证据链接、核验日期与有效期；只接受HTTPS链接，历史快照不冒充当次执行认证。 */
export function PricingReferenceEvidence({ reference }: { reference?: PricingReference }) {
  const t = useT();
  if (!reference) return null;
  return (
    <div className="space-y-1 text-sm">
      <p>{t("reconciliation.pricing.checked", { date: reference.checked_at })}</p>
      <p>
        {t("reconciliation.pricing.effective", {
          from: reference.effective_from || t("reconciliation.unknown"),
          to: reference.effective_to || t("reconciliation.unknown"),
        })}
      </p>
      {reference.historical && <p>{t("reconciliation.pricing.historical")}</p>}
      <ul>
        {reference.source_urls
          .filter((url) => /^https:\/\//.test(url))
          .map((url, index) => (
            <li key={url}>
              <a className="text-primary underline" href={url} target="_blank" rel="noopener noreferrer">
                {t("reconciliation.pricing.sourceLink", { index: index + 1 })}
              </a>
            </li>
          ))}
      </ul>
      <p className="break-all text-muted-foreground">
        {t("reconciliation.pricing.referenceHash", { hash: reference.hash })}
      </p>
    </div>
  );
}

/** 展开一笔已保存分析，呈现互斥用量、参考分项、XHub实记快照和三项守恒差额；输入不存在则说明旧批次需重跑。
 * expanded供侧栏在独立价格页签中默认展开；只显示服务器返回的精确字符串，不做客户端费用运算、不改变账单；可供Results组件独立挂载。 */
export default function PricingAnalysis({
  analysis,
  expanded = false,
}: {
  analysis?: PricingAnalysisData;
  expanded?: boolean;
}) {
  const t = useT();
  /** 按当前语言读取局部键；仅调用既有i18n。 */
  const text = (key: string) => t(`reconciliation.pricing.${key}`);
  /** 服务端精确金额原文加单位；缺失或空字符串保持未知，不使用浮点。 */
  const amount = (value?: string) =>
    value === undefined || value === "" ? t("reconciliation.unknown") : `${value} USD`;
  const cell = "border-b p-2 align-top";
  return (
    <details open={expanded || undefined} className="mt-2 min-w-0 max-w-4xl overflow-x-auto [&_td]:break-words">
      <summary className={expanded ? "sr-only" : "cursor-pointer font-medium"}>{text("analysis")}</summary>
      {!analysis ? (
        <p>{text("noAnalysis")}</p>
      ) : (
        <div className="space-y-4 py-3">
          <p>{text("referenceBoundary")}</p>
          <dl className="space-y-1 text-sm">
            <div>
              <dt className="inline font-medium">{text("ruleVersion")}: </dt>
              <dd className="inline">{analysis.version}</dd>
            </div>
            <div>
              <dt className="inline font-medium">{text("contract")}: </dt>
              <dd className="inline">{analysis.normalization.contract || t("reconciliation.unknown")}</dd>
            </div>
            <div>
              <dt className="inline font-medium">{text("normalization")}: </dt>
              <dd className="inline">{pricingLabel(t, "statuses", analysis.normalization.status)}</dd>
            </div>
          </dl>
          <PricingReasons reasons={analysis.normalization.reasons} />
          {analysis.normalization.usage && (
            <table className="w-full text-left">
              <caption className="text-left font-semibold">{text("normalizedUsage")}</caption>
              <thead>
                <tr>
                  <th className={cell}>{text("dimension")}</th>
                  <th className={cell}>{text("tokens")}</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(analysis.normalization.usage).map(([key, value]) => (
                  <tr key={key}>
                    <td className={cell}>{pricingLabel(t, "dimensions", key)}</td>
                    <td className={cell}>{value ?? t("reconciliation.unknown")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <h3 className="font-semibold">{text("supplierReference")}</h3>
          <p>
            {pricingLabel(t, "statuses", analysis.estimate.status)} ·{" "}
            <span>{amount(analysis.estimate.reference_usd)}</span>
          </p>
          <PricingReasons reasons={analysis.estimate.reasons} />
          {!!analysis.estimate.components?.length && (
            <table className="w-full text-left">
              <caption className="text-left">{text("components")}</caption>
              <thead>
                <tr>
                  {["dimension", "tokens", "rate", "amount"].map((key) => (
                    <th key={key} className={cell}>
                      {text(key)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {analysis.estimate.components.map((c) => (
                  <tr key={c.dimension}>
                    <td className={cell}>{pricingLabel(t, "dimensions", c.dimension)}</td>
                    <td className={cell}>{c.quantity}</td>
                    <td className={cell}>{c.usd_per_million}</td>
                    <td className={cell}>{amount(c.amount_usd)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <PricingReferenceEvidence reference={analysis.estimate.reference} />
          {!!analysis.differences?.length && (
            <dl>
              {analysis.differences.map((d) => (
                <div key={d.kind}>
                  <dt>{pricingLabel(t, "differences", d.kind)}</dt>
                  <dd className="font-mono">{amount(d.amount_usd)}</dd>
                </div>
              ))}
            </dl>
          )}
          {analysis.xhub_snapshot && (
            <section aria-label={text("snapshot")} className="space-y-3 border-t pt-3">
              <h3 className="font-semibold">{text("snapshot")}</h3>
              <p>{text("snapshotBoundary")}</p>
              <PricingReasons reasons={analysis.xhub_snapshot.reasons} />
              <PricingReasons reasons={analysis.xhub_snapshot.estimate.reasons} />
              <dl>
                {(
                  [
                    ["recomputed", analysis.xhub_snapshot.recomputed_usd],
                    ["snapshotAmount", analysis.xhub_snapshot.xhub_amount_usd],
                    ["arithmeticDifference", analysis.xhub_snapshot.arithmetic_difference_usd],
                  ] as const
                ).map(([label, value]) => (
                  <div key={label}>
                    <dt>{text(label)}</dt>
                    <dd className="font-mono">{amount(value)}</dd>
                  </div>
                ))}
              </dl>
              {!!analysis.xhub_snapshot.rate_differences?.length && (
                <table className="w-full text-left">
                  <caption className="text-left font-semibold">{text("rateDifferences")}</caption>
                  <thead>
                    <tr>
                      {["dimension", "billedRate", "referenceRate", "rateDifference"].map((key) => (
                        <th key={key} className={cell}>
                          {text(key)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {analysis.xhub_snapshot.rate_differences.map((d) => (
                      <tr key={d.dimension}>
                        <td className={cell}>{pricingLabel(t, "dimensions", d.dimension)}</td>
                        <td className={cell}>{d.billed_rate}</td>
                        <td className={cell}>{d.reference_rate ?? t("reconciliation.unknown")}</td>
                        <td className={cell}>{d.difference ?? t("reconciliation.unknown")}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {!!analysis.xhub_snapshot.usage_differences?.length && (
                <table className="w-full text-left">
                  <caption className="text-left font-semibold">{text("usageDifferences")}</caption>
                  <thead>
                    <tr>
                      {["dimension", "supplierUsage", "billedUsage", "tokenDifference"].map((key) => (
                        <th key={key} className={cell}>
                          {text(key)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {analysis.xhub_snapshot.usage_differences.map((d) => (
                      <tr key={d.dimension}>
                        <td className={cell}>{pricingLabel(t, "dimensions", d.dimension)}</td>
                        <td className={cell}>{d.supplier}</td>
                        <td className={cell}>{d.xhub_billed}</td>
                        <td className={cell}>{d.difference}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              {!!analysis.xhub_snapshot.difference_components?.length && (
                <div>
                  <h4 className="font-semibold">{text("conservation")}</h4>
                  <p>{text("conservationHelp")}</p>
                  <dl className="space-y-2">
                    {analysis.xhub_snapshot.difference_components.map((d) => (
                      <div key={d.kind}>
                        <dt>{pricingLabel(t, "differences", d.kind)}</dt>
                        <dd className="font-mono">{amount(d.amount_usd)}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              )}
            </section>
          )}
        </div>
      )}
    </details>
  );
}
