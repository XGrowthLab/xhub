"use client";
import { useState } from "react";
import { useT } from "@/i18n";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import type { Finding } from "./types";
import PricingAnalysis from "./PricingAnalysis";
import ReconciliationResolution from "./ReconciliationResolution";
import ReconciliationAmount from "./ReconciliationAmount";
import { findingDisplayStatus, findingGroup, isWithinPrecision } from "./presentation";

/** 显示一条核对明细的侧栏；参数为不可变证据和关闭回调，调用方按finding ID重建。
 * 概览不重复提醒精度内金额尾差；其他原因、价格、原文和人工处理保留，关闭或切换不改账单。 */
export default function ReconciliationFinding({
  finding,
  runId,
  accessToken,
  onClose,
}: {
  finding: Finding;
  runId: string;
  accessToken?: string;
  onClose: () => void;
}) {
  const t = useT();
  const [tab, setTab] = useState("overview");
  const local = finding.xhub_record;
  const excluded = findingGroup(finding) === "outside";
  const withinPrecision = isWithinPrecision(finding);
  const reasons = finding.reasons.filter((reason) => !withinPrecision || reason !== "amount_difference");
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <SheetContent className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl">
        <SheetHeader className="border-b p-6 pr-12">
          <SheetTitle>{t("reconciliation.workspace.detail")}</SheetTitle>
          <SheetDescription className="break-all">
            {finding.model} · {t(`reconciliation.workspace.statuses.${findingDisplayStatus(finding)}`)}
          </SheetDescription>
        </SheetHeader>
        <Tabs value={tab} onValueChange={(value) => setTab(String(value))} className="min-h-0 flex-1 gap-0">
          <TabsList
            variant="line"
            className="mx-6 my-3 max-w-[calc(100%-3rem)] flex-wrap justify-start gap-y-2 group-data-horizontal/tabs:h-auto [&_[data-slot=tabs-trigger]]:h-9 [&_[data-slot=tabs-trigger]]:flex-none"
          >
            <TabsTrigger value="overview">{t("reconciliation.workspace.overview")}</TabsTrigger>
            <TabsTrigger value="pricing">{t("reconciliation.pricing.analysis")}</TabsTrigger>
            <TabsTrigger value="raw">{t("reconciliation.workspace.raw")}</TabsTrigger>
            {accessToken && <TabsTrigger value="review">{t("reconciliation.resolution.open")}</TabsTrigger>}
          </TabsList>
          <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6">
            <TabsContent value="overview" className="space-y-5">
              <dl className="grid gap-3 rounded-lg border bg-muted/20 p-4">
                {(
                  [
                    ["xhub_usd", finding.xhub_amount],
                    ["supplier_usd", finding.supplier_amount],
                    ["difference_usd", finding.difference],
                  ] as const
                ).map(([key, value]) => (
                  <div key={key} className="flex flex-wrap justify-between gap-2">
                    <dt className="text-muted-foreground">{t(`reconciliation.${key}`)}</dt>
                    <dd className="break-all font-mono tabular-nums">
                      <ReconciliationAmount
                        value={value}
                        difference={key === "difference_usd"}
                        excluded={excluded}
                        withinPrecision={withinPrecision}
                      />{" "}
                      {value != null && !excluded && !(withinPrecision && key === "difference_usd") ? "USD" : ""}
                    </dd>
                  </div>
                ))}
              </dl>
              {excluded ? (
                <p className="text-muted-foreground">{t("reconciliation.workspace.outsideHelp")}</p>
              ) : (
                <details>
                  <summary className="cursor-pointer font-medium">
                    {t("reconciliation.workspace.originalAmounts")}
                  </summary>
                  <dl className="mt-3 space-y-2">
                    {(
                      [
                        ["xhub_usd", finding.xhub_amount],
                        ["supplier_usd", finding.supplier_amount],
                        ["difference_usd", finding.difference],
                      ] as const
                    ).map(([key, value]) => (
                      <div key={key}>
                        <dt className="text-muted-foreground">{t(`reconciliation.${key}`)}</dt>
                        <dd className="break-all font-mono text-xs">
                          {value == null ? t("reconciliation.unknown") : value + " USD"}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </details>
              )}
              <section className="space-y-2">
                <h3 className="font-medium">{t("reconciliation.workspace.findingReasons")}</h3>
                <ul className="space-y-2 text-muted-foreground">
                  {reasons.map((reason) => (
                    <li key={reason}>{t(`reconciliation.reasons.${reason}`)}</li>
                  ))}
                </ul>
              </section>
              <dl className="space-y-3">
                <div>
                  <dt className="text-muted-foreground">{t("reconciliation.request")}</dt>
                  <dd className="break-all font-mono text-xs">
                    {finding.request_id || finding.xhub_request_id || t("reconciliation.unknown")}
                  </dd>
                </div>
                {local?.attempt_id ? (
                  <div className="space-y-2 border-t pt-3">
                    <dt className="font-medium">
                      {t("reconciliation.attemptNumber", { count: local.attempt_ordinal ?? 0 })}
                    </dt>
                    <dd>{local.supplier}</dd>
                    <dd>{t(`reconciliation.attemptStates.${local.attempt_state ?? "unknown"}`)}</dd>
                    {!!local.status_code && (
                      <dd>{t("reconciliation.upstreamStatus", { status: local.status_code })}</dd>
                    )}
                    <dd>
                      {t(
                        local.attempt_finalized
                          ? "reconciliation.attemptFinalized"
                          : "reconciliation.attemptUnconfirmed",
                      )}
                    </dd>
                    <dd className="break-all font-mono text-xs">{local.attempt_id}</dd>
                    <dd className="break-all text-xs">
                      {t("reconciliation.callIdentifier", { id: local.request_id })}
                    </dd>
                  </div>
                ) : (
                  <div>
                    <dt>{t("reconciliation.logEvidence")}</dt>
                  </div>
                )}
              </dl>
            </TabsContent>
            <TabsContent value="pricing">
              <PricingAnalysis analysis={finding.pricing_analysis} expanded />
            </TabsContent>
            <TabsContent value="raw">
              <p className="mb-3 text-muted-foreground">{t("reconciliation.workspace.rawHelp")}</p>
              <pre className="overflow-auto rounded-lg bg-muted p-4 text-xs leading-relaxed">
                {JSON.stringify({ supplier: finding.supplier_record, xhub: finding.xhub_record }, null, 2)}
              </pre>
            </TabsContent>
            {accessToken && (
              <TabsContent value="review" keepMounted>
                <ReconciliationResolution
                  accessToken={accessToken}
                  runId={runId}
                  findingId={finding.id}
                  onClose={() => setTab("overview")}
                />
              </TabsContent>
            )}
          </div>
        </Tabs>
      </SheetContent>
    </Sheet>
  );
}
