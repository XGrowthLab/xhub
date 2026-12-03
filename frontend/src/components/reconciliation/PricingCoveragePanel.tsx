"use client";
import { useEffect, useState } from "react";
import { ArrowRight, RefreshCw, Search } from "lucide-react";
import PricingCoverageDetails from "./PricingCoverageDetails";
import PricingReferenceCards from "./PricingReferenceCards";
import { useT } from "@/i18n";
import { getProxyBaseUrl, getGlobalLitellmHeaderName } from "@/components/networking";
import { createApiClient } from "@/lib/http/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { PricingProfile, PricingCoverage, PricingCapability } from "./pricingTypes";
const api = createApiClient({ getBaseUrl: getProxyBaseUrl, getAuthHeaderName: getGlobalLitellmHeaderName });

/** 独立规则覆盖盘点，进入页签读取三个管理员API；参数为会话，不读取凭据正文。
 * 每个部署均保留，unknown不隐藏；刷新失败显式显示错误，卸载/换会话丢弃过期结果。不会修改价格或对账来源。 */
export default function PricingCoveragePanel({ accessToken }: { accessToken: string }) {
  const t = useT();
  const [revision, setRevision] = useState(0),
    [filter, setFilter] = useState("");
  const [snapshot, setSnapshot] = useState<{
    token: string;
    revision: number;
    failed: boolean;
    data?: { version: string; profiles: PricingProfile[]; coverage: PricingCoverage[]; contracts: PricingCapability[] };
  } | null>(null);
  const [selectedId, setSelectedId] = useState("");
  // 会话或刷新版本变化后立即隐藏旧数据，防止不同管理员会话间短暂显示上一份盘点。
  const current = snapshot?.token === accessToken && snapshot?.revision === revision ? snapshot : null;
  const busy = current === null;
  const failed = current?.failed ?? false;
  const data = current?.data;
  useEffect(() => {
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
  }, [accessToken, revision]);
  /** 本地搜索按部署、型号、供应商过滤；参数是目录字符串，返回命中状态，不改变全量统计。 */
  const matches = (value: string) => value.toLowerCase().includes(filter.toLowerCase());
  /** 读取当前语言的规则盘点文案；未知数据代码留在详情，不补造成价格结论。 */
  const text = (key: string) => t(`reconciliation.pricing.${key}`);
  const selected = data?.coverage.find((row) => row.id === selectedId);
  return (
    <section aria-label={text("coverageTitle")} className="space-y-4 rounded-xl border bg-card p-5 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold">{text("coverageTitle")}</h2>
        <Button variant="outline" disabled={busy} onClick={() => setRevision((value) => value + 1)}>
          <RefreshCw aria-hidden className={busy ? "animate-spin" : ""} />
          {text("refresh")}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{text("ruleCoverageBoundary")}</p>
      {busy && <p role="status">{text("loading")}</p>}
      {failed && (
        <p role="alert" className="text-destructive">
          {text("loadFailed")}
        </p>
      )}
      {data && (
        <>
          <p className="text-sm text-muted-foreground">
            {t("reconciliation.pricing.coverageSummary", {
              total: data.coverage.length,
              available: data.coverage.filter((row) => row.status === "reference_available").length,
              unknown: data.coverage.filter((row) => row.status !== "reference_available").length,
            })}
          </p>
          <div className="relative">
            <Search aria-hidden className="absolute left-3 top-2.5 size-4 text-muted-foreground" />
            <Input
              aria-label={text("filter")}
              placeholder={text("filter")}
              className="pl-9"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
            />
          </div>
          <div className="max-h-[32rem] overflow-auto rounded-lg border">
            <table className="w-full min-w-[600px] text-left text-sm" aria-label={text("deployments")}>
              <thead className="sticky top-0 bg-muted">
                <tr>
                  {["deployment", "supplier", "coverage", "details"].map((key) => (
                    <th key={key} className="border-b px-4 py-3 text-xs font-medium text-muted-foreground">
                      {text(key)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.coverage
                  .filter((row) => matches(`${row.name} ${row.upstream_model} ${row.supplier}`))
                  .map((row) => (
                    <tr key={row.id} className="border-b last:border-0 hover:bg-muted/30">
                      <td className="max-w-72 px-4 py-3">
                        <p className="truncate font-medium" title={row.name}>
                          {row.name}
                        </p>
                        <p className="mt-1 truncate text-xs text-muted-foreground" title={row.upstream_model}>
                          {row.upstream_model}
                        </p>
                      </td>
                      <td className="px-4 py-3">{row.supplier || t("reconciliation.unknown")}</td>
                      <td className="px-4 py-3">
                        <span className="whitespace-nowrap rounded-md bg-muted px-2 py-1 text-xs text-muted-foreground">
                          {text(row.status === "reference_available" ? "ruleAvailable" : "ruleUnavailable")}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right">
                        <Button size="sm" variant="ghost" onClick={() => setSelectedId(row.id)}>
                          {text("details")}
                          <ArrowRight aria-hidden />
                        </Button>
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
            {!data.coverage.length && <p className="p-8 text-center text-muted-foreground">{text("noDeployments")}</p>}
            {!!data.coverage.length &&
              !data.coverage.some((row) => matches(`${row.name} ${row.upstream_model} ${row.supplier}`)) && (
                <p className="p-8 text-center text-muted-foreground">{t("reconciliation.workspace.noMatches")}</p>
              )}
          </div>
          <PricingReferenceCards data={data} filter={filter} />
          {selected && (
            <PricingCoverageDetails row={selected} version={data.version} onClose={() => setSelectedId("")} />
          )}
        </>
      )}
    </section>
  );
}
