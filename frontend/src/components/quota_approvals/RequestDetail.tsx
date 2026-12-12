"use client";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CheckCircle2, Clock } from "lucide-react";
import { useI18n } from "@/i18n";
import { randomId } from "@/utils/randomId";
import { quotaApprovalAPI } from "@/lib/http/quotaApprovals";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { QuotaError, QuotaPersonSelect, QuotaStatusBadge, quotaText, quotaTime } from "./Shared";
import type { QuotaCommand, QuotaContext, QuotaRequest } from "./types";

/** 返回经后台重新验权的申请详情，普通 HTTP 与 HTTPS 均按本次确认操作生成幂等键；参数为组织/申请编号及候选人，旧消息或列表不能直接授予办理权限。
 * 每项操作使用打开确认窗时的修订号和幂等键；失败保留命令，成功重新获取可执行动作。 */
export default function QuotaRequestDetail({
  accessToken,
  organizationID,
  requestID,
  context,
  onClose,
  onChanged,
}: {
  accessToken: string;
  organizationID: string;
  requestID: string;
  context: QuotaContext;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { t, locale } = useI18n();
  const detail = useQuery({
    queryKey: ["quota-request", accessToken, organizationID, requestID],
    queryFn: () => quotaApprovalAPI.detail(accessToken, organizationID, requestID),
    retry: false,
  });
  const [action, setAction] = useState<{ command: QuotaCommand; request: QuotaRequest; key: string } | null>(null);
  const [reason, setReason] = useState(""),
    [approver, setApprover] = useState("");
  const [busy, setBusy] = useState(false),
    [invalid, setInvalid] = useState(false),
    [notice, setNotice] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const request = detail.isError ? undefined : detail.data;
  const money = new Intl.NumberFormat(locale, { style: "currency", currency: "USD" });
  /** 准备操作确认草稿；仅响应服务端给出的动作，冻结当前修订号，不自动批准或重试。 */
  const choose = (command: QuotaCommand) => {
    if (!request) return;
    setAction({ command, request, key: randomId() });
    setReason("");
    setApprover("");
    setError(null);
    setInvalid(false);
    setNotice(false);
  };
  /** 执行当前确认操作；除批准外原因必填，改派须选人；业务执行失败作为可见状态呈现而非成功发额。 */
  const confirm = async () => {
    if (!action) return;
    if ((action.command !== "approve" && !reason.trim()) || (action.command === "reassign" && !approver)) {
      setInvalid(true);
      return;
    }
    setBusy(true);
    setError(null);
    setInvalid(false);
    try {
      await quotaApprovalAPI.command(accessToken, organizationID, requestID, {
        command: action.command,
        revision: action.request.revision,
        idempotency_key: action.key,
        reason,
        approver_id: approver,
      });
      setAction(null);
      setNotice(true);
      await detail.refetch();
      onChanged();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent showCloseButton={false} className="max-h-[90vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{t("quotaApprovals.detailTitle")}</DialogTitle>
          <DialogDescription>{t("quotaApprovals.description")}</DialogDescription>
        </DialogHeader>
        <QuotaError error={detail.error} />
        {detail.isPending && <p role="status">{t("quotaApprovals.loading")}</p>}
        {detail.isError && (
          <Button variant="outline" onClick={() => void detail.refetch()}>
            {t("quotaApprovals.refresh")}
          </Button>
        )}
        {request && (
          <div className="space-y-5">
            <div className="flex flex-wrap justify-between gap-3">
              <div>
                <h3 className="font-semibold">{request.name || request.email || t("quotaApprovals.unknownPerson")}</h3>
                <p className="mt-1 text-sm text-muted-foreground">
                  {request.email} · {request.team_name || t("quotaApprovals.unknownTeam")}
                </p>
              </div>
              <QuotaStatusBadge status={request.status} />
            </div>
            <dl className="grid gap-4 rounded-xl bg-muted/40 p-4 sm:grid-cols-3">
              {[
                ["oldBudget", money.format(request.original_budget)],
                ["target", money.format(request.target_budget)],
                ["increase", money.format(request.target_budget - request.original_budget)],
              ].map(([key, value]) => (
                <div key={key}>
                  <dt className="text-xs text-muted-foreground">{t(`quotaApprovals.${key}`)}</dt>
                  <dd className="mt-1 text-lg font-semibold tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
            <div className="text-sm">
              <p>
                {t("quotaApprovals.period")}: {quotaTime(request.period_start, locale, t("quotaApprovals.unknownTime"))}{" "}
                – {quotaTime(request.period_end, locale, t("quotaApprovals.unknownTime"))}
              </p>
              <p className="mt-1 text-muted-foreground">
                {t("quotaApprovals.ruleVersion", { version: request.policy_revision })}
              </p>
              <p className="mt-3 whitespace-pre-wrap break-words">{request.reason}</p>
            </div>
            {request.failure_code && (
              <div
                role="alert"
                className="space-y-2 rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm"
              >
                <h4 className="font-semibold">{t("quotaApprovals.failure")}</h4>
                <p>{quotaText("errors", request.failure_code, t)}</p>
                <p className="text-muted-foreground">{t("quotaApprovals.failureHint")}</p>
              </div>
            )}
            <ol className="space-y-3">
              {request.steps.map((step, i) => (
                <li key={step.id} className="flex gap-3 rounded-lg border p-3">
                  {step.status === "approved" ? (
                    <CheckCircle2 aria-hidden className="mt-0.5 size-5 shrink-0 text-emerald-600" />
                  ) : (
                    <Clock aria-hidden className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap justify-between gap-2">
                      <h4 className="text-sm font-medium">
                        {i + 1}. {step.name}
                      </h4>
                      <span className="text-xs text-muted-foreground">{quotaText("stepStatus", step.status, t)}</span>
                    </div>
                    <p className="mt-1 break-words text-sm text-muted-foreground">
                      {step.approver_name || step.approver_email || t("quotaApprovals.unknownPerson")}
                      {step.approver_email && step.approver_name ? ` · ${step.approver_email}` : ""}
                    </p>
                    {step.acted_by && (
                      <p className="mt-1 text-xs">
                        {t("quotaApprovals.handledBy", { name: step.acted_name || t("quotaApprovals.unknownPerson") })}
                        {step.delegation_id && ` · ${t("quotaApprovals.delegate")}`}
                      </p>
                    )}
                    {step.reason && <p className="mt-2 whitespace-pre-wrap text-sm">{step.reason}</p>}
                  </div>
                </li>
              ))}
            </ol>
            <details className="rounded-lg border p-4">
              <summary className="cursor-pointer text-sm font-medium">{t("quotaApprovals.history")}</summary>
              <ul className="mt-3 space-y-3">
                {request.history.map((event, i) => (
                  <li key={i} className="border-l-2 pl-3 text-sm">
                    <p>
                      {quotaText("event", event.action, t)} · {event.actor_name || t("quotaApprovals.unknownPerson")}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {quotaTime(event.created_at, locale, t("quotaApprovals.unknownTime"))}
                    </p>
                    {event.reason && <p className="mt-1 whitespace-pre-wrap break-words">{event.reason}</p>}
                  </li>
                ))}
              </ul>
              <p className="mt-4 break-all text-xs text-muted-foreground">
                {t("quotaApprovals.requestID")}: {request.id}
              </p>
            </details>
            {notice && (
              <p role="status" className="text-sm text-emerald-700">
                {t("quotaApprovals.completed")}
              </p>
            )}
            {!action && (
              <div className="flex flex-wrap gap-2">
                {request.permissions.map((command) => (
                  <Button
                    key={command}
                    variant={command === "approve" || command === "retry" ? "default" : "outline"}
                    onClick={() => choose(command)}
                  >
                    {t(`quotaApprovals.${command}`)}
                  </Button>
                ))}
              </div>
            )}
            {action && (
              <section
                className="space-y-3 rounded-xl border bg-muted/20 p-4"
                aria-label={t("quotaApprovals.decisionTitle", { action: t(`quotaApprovals.${action.command}`) })}
              >
                <h4 className="font-semibold">
                  {t("quotaApprovals.decisionTitle", { action: t(`quotaApprovals.${action.command}`) })}
                </h4>
                <p className="text-sm text-muted-foreground">{t("quotaApprovals.decisionHint")}</p>
                {action.command === "reassign" && (
                  <QuotaPersonSelect
                    label={t("quotaApprovals.assignee")}
                    members={context.members}
                    exclude={request.user_id}
                    value={approver}
                    onChange={(value) => {
                      setApprover(value);
                      setAction({ ...action, key: randomId() });
                    }}
                  />
                )}
                <label className="grid gap-2 text-sm font-medium">
                  {t("quotaApprovals.reason")}
                  <Textarea
                    disabled={busy}
                    maxLength={2000}
                    value={reason}
                    onChange={(e) => {
                      setReason(e.target.value);
                      setAction({ ...action, key: randomId() });
                    }}
                  />
                </label>
                {invalid && (
                  <p role="alert" className="text-sm text-destructive">
                    {t(
                      action.command === "reassign" && !approver
                        ? "quotaApprovals.choosePerson"
                        : "quotaApprovals.reasonRequired",
                    )}
                  </p>
                )}
                <QuotaError error={error} />
                <div className="flex gap-2">
                  <Button disabled={busy} onClick={() => void confirm()}>
                    {t("quotaApprovals.confirm")}
                  </Button>
                  <Button disabled={busy} variant="outline" onClick={() => setAction(null)}>
                    {t("quotaApprovals.cancel")}
                  </Button>
                </div>
              </section>
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {t("quotaApprovals.close")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
