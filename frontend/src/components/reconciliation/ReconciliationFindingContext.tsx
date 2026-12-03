"use client";
import { useI18n, useT } from "@/i18n";
import { displayTime } from "./presentation";
import { differenceCause, findingTime, reviewGroup, scopeReasons, type ReviewContext } from "./triage";
import type { Finding } from "./types";

/** 为列表和详情显示相同的原因与核查依据；compact 只显示简短原因，完整模式补充操作人、时间及账期。
 * 参数使用冻结明细和独立处理摘要，不修改金额；没有具体失败根因时只引用 HTTP 状态，不猜测上游错误。 */
export default function ReconciliationFindingContext({
  finding,
  context,
  compact = false,
}: {
  finding: Finding;
  context: ReviewContext;
  compact?: boolean;
}) {
  const t = useT();
  const { locale } = useI18n();
  const group = reviewGroup(finding, context);
  const event = context.summary?.resolutions[finding.id];
  const excluded = finding.reasons.includes("out_of_scope");
  const time = findingTime(finding);
  const timezone = context.run.source?.timezone ?? "UTC";
  let explanation = "";
  if (group === "differences") explanation = t(`reconciliation.workspace.differenceCauses.${differenceCause(finding)}`);
  if (group === "failed")
    explanation =
      event?.cause && event.cause !== "unknown"
        ? t(`reconciliation.resolution.causes.${event.cause}`)
        : t("reconciliation.workspace.failureStatus", { status: finding.xhub_record?.status_code ?? "—" });
  if (group === "explained")
    explanation = event?.category
      ? t(`reconciliation.resolution.categories.${event.category}`)
      : t("reconciliation.workspace.reasonEvidence");
  return (
    <div className={compact ? "mt-1 max-w-64 space-y-1 text-xs text-muted-foreground" : "space-y-3 text-sm"}>
      {explanation && <p>{explanation}</p>}
      {excluded && (
        <>
          <ul className="space-y-1 text-muted-foreground">
            {scopeReasons(finding, context).map((reason) => (
              <li key={reason}>{t(`reconciliation.workspace.scopeReasons.${reason}`)}</li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">
            {t("reconciliation.workspace.occurrenceTime", {
              time: time ? displayTime(time, locale, timezone) : t("reconciliation.unknown"),
            })}
          </p>
          {!compact && (
            <>
              <p>
                {t(
                  group === "outside"
                    ? "reconciliation.workspace.outsideHelp"
                    : "reconciliation.workspace.scopeUncertainHelp",
                )}
              </p>
              <p>
                {t("reconciliation.workspace.billingWindow", {
                  from: displayTime(context.run.from, locale, timezone),
                  to: displayTime(context.run.to, locale, timezone),
                })}
              </p>
              <p className="text-xs text-muted-foreground">{t("reconciliation.workspace.timezone", { timezone })}</p>
            </>
          )}
        </>
      )}
      {!compact && group === "failed" && (
        <p className="text-muted-foreground">{t("reconciliation.workspace.failedHelp")}</p>
      )}
      {!compact && event && (
        <div className="space-y-2 border-l-2 border-muted pl-3">
          <p className="font-medium">{t(`reconciliation.resolution.actions.${event.action}`)}</p>
          <p className="text-xs text-muted-foreground">
            {t("reconciliation.workspace.confirmedBy", {
              name: event.actor.name || event.actor.id,
              time: displayTime(event.created_at, locale, timezone),
            })}
          </p>
          <p className="whitespace-pre-wrap break-words">{event.reason}</p>
        </div>
      )}
    </div>
  );
}
