"use client";
import { useState } from "react";
import { useT } from "@/i18n";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import type { Finding, ResolutionEvent } from "./types";
import PricingAnalysis from "./PricingAnalysis";
import ReconciliationResolution from "./ReconciliationResolution";
import ReconciliationAmount from "./ReconciliationAmount";
import { isWithinPrecision, missingAmountReason } from "./presentation";
import { isConfirmedFailure, reviewGroup, reviewStatus, type ReviewContext } from "./triage";
import ReconciliationFindingContext from "./ReconciliationFindingContext";

/** 显示一条核对明细的侧栏；参数为不可变证据和关闭回调，调用方按finding ID重建。
 * context 含冻结账期及最新人工处理，onSaved 更新列表；概览明确原因、确认依据和范围时间。
 * 不把缺账推断为零费用；其他证据保留，关闭或切换不改账单。 */
export default function ReconciliationFinding({
  finding,
  runId,
  accessToken,
  context,
  onSaved,
  onClose,
}: {
  finding: Finding;
  runId: string;
  accessToken?: string;
  context: ReviewContext;
  onSaved: (event: ResolutionEvent) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [tab, setTab] = useState("overview");
  const local = finding.xhub_record;
  const excluded = finding.reasons.includes("out_of_scope");
  const group = reviewGroup(finding, context);
  const withinPrecision = isWithinPrecision(finding);
  const reasons = finding.reasons.filter((reason) => !withinPrecision || reason !== "amount_difference");
  // 单边只代表本批次未匹配，不能直接推断绕过网关或上游未收费；失败提示仅引用已记录的 HTTP 状态。
  let unmatchedHelp: string | undefined;
  if (!excluded && group !== "explained" && finding.status === "unmatched_supplier")
    unmatchedHelp = "unmatchedXhubHelp";
  if (!excluded && group !== "failed" && finding.status === "unmatched_xhub") {
    const failed = local?.status_code && local.status_code >= 400 && local.status_code < 600;
    unmatchedHelp = failed ? "unmatchedFailedHelp" : "unmatchedSupplierHelp";
  }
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
            {finding.model} · {t(`reconciliation.workspace.statuses.${reviewStatus(finding, context)}`)}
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
              <ReconciliationFindingContext finding={finding} context={context} />
              <dl className="grid gap-3 rounded-lg border bg-muted/20 p-4">
                {(
                  [
                    ["xhub_usd", "xhub_amount"],
                    ["supplier_usd", "supplier_amount"],
                    ["difference_usd", "difference"],
                  ] as const
                ).map(([key, field]) => (
                  <div key={key} className="flex flex-wrap justify-between gap-2">
                    <dt className="text-muted-foreground">{t(`reconciliation.${key}`)}</dt>
                    <dd className="break-all font-mono tabular-nums">
                      <ReconciliationAmount
                        value={finding[field]}
                        missingReason={missingAmountReason(finding, field)}
                        difference={key === "difference_usd"}
                        excluded={excluded}
                        withinPrecision={withinPrecision}
                      />{" "}
                      {finding[field] && !excluded && !(withinPrecision && key === "difference_usd") ? "USD" : ""}
                    </dd>
                  </div>
                ))}
              </dl>
              {!excluded && (
                <details>
                  <summary className="cursor-pointer font-medium">
                    {t("reconciliation.workspace.originalAmounts")}
                  </summary>
                  <dl className="mt-3 space-y-2">
                    {(
                      [
                        ["xhub_usd", "xhub_amount"],
                        ["supplier_usd", "supplier_amount"],
                        ["difference_usd", "difference"],
                      ] as const
                    ).map(([key, field]) => (
                      <div key={key}>
                        <dt className="text-muted-foreground">{t(`reconciliation.${key}`)}</dt>
                        <dd className="break-all font-mono text-xs">
                          {finding[field] ? (
                            finding[field] + " USD"
                          ) : (
                            <ReconciliationAmount missingReason={missingAmountReason(finding, field)} />
                          )}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </details>
              )}
              {(unmatchedHelp || reasons.length > 0) && (
                <section className="space-y-2">
                  <h3 className="font-medium">{t("reconciliation.workspace.findingReasons")}</h3>
                  {unmatchedHelp && (
                    <p className="text-muted-foreground">
                      {t(`reconciliation.workspace.${unmatchedHelp}`, { status: local?.status_code ?? "" })}
                    </p>
                  )}
                  <ul className="space-y-2 text-muted-foreground">
                    {reasons.map((reason) => (
                      <li key={reason}>{t(`reconciliation.reasons.${reason}`)}</li>
                    ))}
                  </ul>
                </section>
              )}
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
                  finding={finding}
                  allowInitialReopen={isConfirmedFailure(finding, context)}
                  onSaved={onSaved}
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
