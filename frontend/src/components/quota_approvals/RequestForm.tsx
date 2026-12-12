"use client";
import { useState } from "react";
import { useI18n } from "@/i18n";
import { randomId } from "@/utils/randomId";
import { quotaApprovalAPI } from "@/lib/http/quotaApprovals";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { BudgetCyclePeriod } from "@/components/budget_cycles/types";
import type { QuotaRequest } from "./types";
import { parseQuotaTarget } from "./state";
import { QuotaError, quotaTime } from "./Shared";

/** 返回当前账号在组织内的申请表，兼容普通 HTTP 下的幂等键生成；接收服务端周期快照，提交目标总额而非差额；相同草稿重试保留幂等键，失败留表单。 */
export default function QuotaRequestForm({
  period,
  accessToken,
  organizationID,
  onClose,
  onSaved,
}: {
  period: BudgetCyclePeriod;
  accessToken: string;
  organizationID: string;
  onClose: () => void;
  onSaved: (request: QuotaRequest) => void;
}) {
  const { t, locale } = useI18n();
  const [target, setTarget] = useState("");
  const [reason, setReason] = useState("");
  const [key, setKey] = useState(() => randomId());
  const [busy, setBusy] = useState(false),
    [invalid, setInvalid] = useState("");
  const [error, setError] = useState<unknown>(null);
  /** 显式提交申请；输入来自当前表单，验证目标与原因后调用API，成功交由父级刷新，未知网络结果保留原幂等键。 */
  const submit = async () => {
    const amount = parseQuotaTarget(target, period.total_budget);
    if (amount === null || !reason.trim()) {
      setInvalid(amount === null ? "invalidTarget" : "reasonRequired");
      return;
    }
    setBusy(true);
    setError(null);
    setInvalid("");
    try {
      onSaved(
        await quotaApprovalAPI.create(accessToken, organizationID, {
          period_id: period.id,
          period_revision: period.revision,
          target_budget: amount,
          reason,
          idempotency_key: key,
        }),
      );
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
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("quotaApprovals.requestTitle")}</DialogTitle>
          <DialogDescription>{t("quotaApprovals.requestHint")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <div className="rounded-lg bg-muted/40 p-4 text-sm">
            <p>
              {t("quotaApprovals.currentBudget")}:{" "}
              <strong>
                {new Intl.NumberFormat(locale, { style: "currency", currency: "USD" }).format(period.total_budget)}
              </strong>
            </p>
            <p className="mt-2 text-muted-foreground">
              {t("quotaApprovals.period")}: {quotaTime(period.start_at, locale, t("quotaApprovals.unknownTime"))} –{" "}
              {quotaTime(period.end_at, locale, t("quotaApprovals.unknownTime"))}
            </p>
          </div>
          <label className="grid gap-2 text-sm font-medium">
            {t("quotaApprovals.target")}
            <Input
              type="number"
              step="any"
              value={target}
              disabled={busy}
              onChange={(e) => {
                setTarget(e.target.value);
                setKey(randomId());
              }}
            />
          </label>
          <label className="grid gap-2 text-sm font-medium">
            {t("quotaApprovals.reason")}
            <Textarea
              value={reason}
              maxLength={2000}
              disabled={busy}
              onChange={(e) => {
                setReason(e.target.value);
                setKey(randomId());
              }}
            />
          </label>
          {invalid && (
            <p role="alert" className="text-sm text-destructive">
              {t(`quotaApprovals.${invalid}`)}
            </p>
          )}
          <QuotaError error={error} />
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {t("quotaApprovals.cancel")}
          </Button>
          <Button disabled={busy} onClick={() => void submit()}>
            {t("quotaApprovals.submit")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
