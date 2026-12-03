"use client";
import { useT } from "@/i18n";
import { PricingReferenceEvidence } from "./PricingAnalysis";
import { PricingReasons, pricingLabel } from "./PricingReasons";
import type { PricingProfile, PricingCapability } from "./pricingTypes";

/** 按需展开官方快照价卡和网关版本契约；参数为只读规则目录及原样搜索词，返回证据列表。
 * 默认收起大段条件，展开后仍保留完整价卡来源、缺项和版本边界；不会同步模型价格。 */
export default function PricingReferenceCards({
  data,
  filter,
}: {
  data: { version: string; profiles: PricingProfile[]; contracts: PricingCapability[] };
  filter: string;
}) {
  const t = useT();
  /** 读取当前语言的规则文案；参数为语义键，返回翻译，不拼接用户内容。 */
  const text = (key: string) => t(`reconciliation.pricing.${key}`);
  /** 按型号执行本地不区分大小写过滤；空搜索保留全部，不改变目录。 */
  const matches = (value: string) => value.toLowerCase().includes(filter.toLowerCase());
  /** 将规则代码转换为当前语言列表；空列表明确为无，不能视为零收费。 */
  const labels = (group: string, codes: string[]) =>
    codes.map((code) => pricingLabel(t, group, code)).join(" · ") || text("none");
  return (
    <div className="space-y-3">
      <details className="rounded-lg border p-4">
        <summary className="cursor-pointer font-medium">{text("profiles")}</summary>
        <div className="mt-4 max-h-96 space-y-4 overflow-auto">
          <p>{text("profileSource")}</p>
          {data.profiles
            .filter((profile) => matches(profile.model_version))
            .map((profile) => (
              <details key={profile.id} className="rounded border p-3">
                <summary className="cursor-pointer font-mono">{profile.model_version}</summary>
                <div className="mt-3 space-y-2">
                  <p>{text("rate")}</p>
                  <dl className="grid gap-1 sm:grid-cols-2">
                    {Object.entries(profile.rates).map(([key, value]) => (
                      <div key={key}>
                        <dt>{pricingLabel(t, "dimensions", key)}</dt>
                        <dd className="font-mono">{value}</dd>
                      </div>
                    ))}
                  </dl>
                  {!!profile.threshold_exclusive && (
                    <p>
                      {t("reconciliation.pricing.threshold", {
                        tokens: profile.threshold_exclusive,
                        input: profile.long_multiplier ?? "",
                        output: profile.long_output_multiplier || profile.long_multiplier || "",
                      })}
                    </p>
                  )}
                  {!!profile.time_policy && <p>{text("timePolicy")}</p>}
                  <p>
                    {text("conditionsTitle")}: {labels("conditions", profile.required_context)}
                  </p>
                  <p>
                    {text("unsupported")}: {labels("conditions", profile.unsupported_dimensions)}
                  </p>
                  <PricingReferenceEvidence reference={profile.reference} />
                </div>
              </details>
            ))}
        </div>
      </details>
      <details>
        <summary className="cursor-pointer font-semibold">{text("capabilities")}</summary>
        <p>{text("contractBoundary")}</p>
        {data.contracts.map((contract) => (
          <div key={contract.id} className="mt-3 border-t pt-2">
            <h4 className="font-mono">{contract.id}</h4>
            <p>
              {text("revision")}: {contract.revision}
            </p>
            <p>
              {text("requiredFields")}: {contract.required_fields.join(", ")}
            </p>
            <PricingReasons reasons={contract.limitations} />
          </div>
        ))}
      </details>
    </div>
  );
}
