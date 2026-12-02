"use client";
import { useEffect, useState } from "react";
import { useT } from "@/i18n";
import { getProxyBaseUrl, getGlobalLitellmHeaderName } from "@/components/networking";
import { createApiClient } from "@/lib/http/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { PricingReferenceEvidence } from "./PricingAnalysis";
import { PricingReasons, pricingLabel } from "./PricingReasons";
import type { PricingProfile, PricingCoverage, PricingCapability } from "./pricingTypes";
const api = createApiClient({ getBaseUrl: getProxyBaseUrl, getAuthHeaderName: getGlobalLitellmHeaderName });

/** 独立价卡与覆盖盘点，展开后获取三个只读管理员API；参数为会话，不读取任何凭据正文。
 * 每个部署均保留，unknown不隐藏；刷新失败显式显示错误，卸载/换会话丢弃过期结果。不会修改价格或对账来源。 */
export default function PricingCoveragePanel({ accessToken }: { accessToken: string }) {
  const t = useT();
  const [open, setOpen] = useState(false),
    [revision, setRevision] = useState(0),
    [filter, setFilter] = useState("");
  const [snapshot, setSnapshot] = useState<{
    token: string;
    revision: number;
    failed: boolean;
    data?: { version: string; profiles: PricingProfile[]; coverage: PricingCoverage[]; contracts: PricingCapability[] };
  } | null>(null);
  // 会话或刷新版本变化后立即隐藏旧数据，防止不同管理员会话间短暂显示上一份盘点。
  const current = snapshot?.token === accessToken && snapshot?.revision === revision ? snapshot : null;
  const busy = open && current === null;
  const failed = current?.failed ?? false;
  const data = current?.data;
  useEffect(() => {
    if (!open) return;
    let active = true;
    void Promise.all([
      api.get<{ version: string; data: PricingProfile[] }>("/reconciliation/pricing/profiles", { accessToken }),
      api.get<{ version: string; data: PricingCoverage[] }>("/reconciliation/pricing/coverage", { accessToken }),
      api.get<{ version: string; contracts: PricingCapability[] }>("/reconciliation/pricing/capabilities", {
        accessToken,
      }),
    ])
      .then(([profiles, coverage, capabilities]) => {
        // 三个快照来自不同请求，发布切换期间版本不一致时不可拼出看似一致的盘点。
        const sameVersion = profiles.version === coverage.version && profiles.version === capabilities.version;
        const validArrays =
          Array.isArray(profiles.data) && Array.isArray(coverage.data) && Array.isArray(capabilities.contracts);
        if (!sameVersion || !validArrays) throw new Error("invalid pricing snapshot");
        const data = {
          version: profiles.version,
          profiles: profiles.data,
          coverage: coverage.data,
          contracts: capabilities.contracts,
        };
        const next = { token: accessToken, revision, failed: false, data };
        if (active) setSnapshot(next);
      })
      .catch(() => {
        const next = { token: accessToken, revision, failed: true };
        if (active) setSnapshot(next);
      });
    return () => {
      active = false;
    };
  }, [accessToken, open, revision]);
  /** 本地搜索只过滤展示；用户原始搜索词保持不变，计数仍显示全部部署总数。 */
  const matches = (value: string) => value.toLowerCase().includes(filter.toLowerCase());
  /** 用当前语言读取本组件静态键；不拼接用户文案。 */
  const text = (key: string) => t(`reconciliation.pricing.${key}`);
  /** 将服务端维度代码翻译为列表，空列表明确显示无，不代表零费用。 */
  const labels = (group: string, codes: string[]) =>
    codes.map((code) => pricingLabel(t, group, code)).join(" · ") || text("none");
  const cell = "border-b p-2 align-top";
  return (
    <section aria-label={text("coverageTitle")} className="space-y-4 rounded-xl border bg-card p-5 text-sm">
      <h2 className="text-lg font-semibold">{text("coverageTitle")}</h2>
      <p className="text-sm text-muted-foreground">{text("referenceBoundary")}</p>
      <Button variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
        {text(open ? "hideCoverage" : "showCoverage")}
      </Button>
      {open && (
        <div className="space-y-4">
          <Button variant="outline" disabled={busy} onClick={() => setRevision((v) => v + 1)}>
            {text("refresh")}
          </Button>
          {busy && <p role="status">{text("loading")}</p>}
          {failed && <p role="alert">{text("loadFailed")}</p>}
          {data && (
            <>
              <p>
                {t("reconciliation.pricing.coverageSummary", {
                  total: data.coverage.length,
                  available: data.coverage.filter((row) => row.status === "reference_available").length,
                  unknown: data.coverage.filter((row) => row.status !== "reference_available").length,
                })}
              </p>
              <p className="text-sm">
                {text("ruleVersion")}: {data.version}
              </p>
              <label className="block">
                {text("filter")}
                <Input value={filter} onChange={(event) => setFilter(event.target.value)} />
              </label>
              <h3 className="font-semibold">{text("deployments")}</h3>
              <p>{text("coverageBoundary")}</p>
              {data.coverage.length === 0 && <p>{text("noDeployments")}</p>}
              <div className="max-h-96 overflow-auto rounded-lg border">
                <table className="w-full min-w-[640px] text-left text-sm">
                  <caption className="sr-only">{text("deployments")}</caption>
                  <thead className="sticky top-0 bg-muted">
                    <tr>
                      {["deployment", "identity", "coverage", "dimensionsTitle"].map((key) => (
                        <th key={key} className={cell}>
                          {text(key)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {data.coverage
                      .filter((row) => matches(`${row.name} ${row.upstream_model} ${row.supplier}`))
                      .map((row) => (
                        <tr key={row.id}>
                          <td className={cell}>
                            <p>{row.name}</p>
                            <p className="text-xs">{row.id}</p>
                            <p>
                              {text("supplier")}: {row.supplier || t("reconciliation.unknown")}
                            </p>
                            {row.disabled && <p>{text("disabled")}</p>}
                          </td>
                          <td className={cell}>
                            <p>
                              {text("upstreamModel")}: {row.upstream_model || t("reconciliation.unknown")}
                            </p>
                            <p>
                              {text("pricingModel")}: {row.pricing_model || t("reconciliation.unknown")}
                            </p>
                            <p>
                              {text("pricingSource")}: {pricingLabel(t, "sources", row.pricing_source || "unknown")}
                            </p>
                          </td>
                          <td className={cell}>
                            <p>{pricingLabel(t, "statuses", row.status)}</p>
                            <PricingReasons reasons={row.reasons} />
                          </td>
                          <td className={cell}>
                            <p>
                              {text("supported")}: {labels("dimensions", row.supported_dimensions)}
                            </p>
                            <p>
                              {text("missing")}: {labels("dimensions", row.missing_dimensions)}
                            </p>
                            <p>
                              {text("conditionsTitle")}: {labels("conditions", row.required_context)}
                            </p>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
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
            </>
          )}
        </div>
      )}
    </section>
  );
}
