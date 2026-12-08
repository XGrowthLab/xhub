"use client";

import { useRef, useState } from "react";
import { useI18n } from "@/i18n";
import { budgetCycleAPI } from "@/lib/http/budgetCycles";
import { randomId } from "@/utils/randomId";
import { formatConsoleMoney } from "@/components/console/money";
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
import { BudgetCycleError } from "./Feedback";
import { parseBudgetAmount } from "./state";
import type { BudgetCycleAdjustment, BudgetCyclePeriod } from "./types";

/** 当期个人总额度调整；参数为可调整周期、会话及完成回调，返回独立确认表单。
 * UI 使用目标总额，接口提交差额；相同载荷重试沿用幂等键，修改目标会生成新操作，旧修订仍由服务器复核。 */
export default function AdjustmentDialog({
  period,
  accessToken,
  onSaved,
  onClose,
}: {
  period: BudgetCyclePeriod;
  accessToken: string;
  onSaved: (period: BudgetCyclePeriod) => void;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const [target, setTarget] = useState(String(period.total_budget));
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [invalid, setInvalid] = useState("");
  const command = useRef<BudgetCycleAdjustment | null>(null);
  const pending = useRef(false);
  const amount = parseBudgetAmount(target);
  const delta = amount === null ? null : amount - period.total_budget;

  /** 提交当前目标总额；无参数，合法输入生成差额和必填原因，失败保持原草稿与幂等键。
   * ref 防止同一渲染中的重复点击并发提交；成功才关闭，后台负责上级上限、历史消费和版本检查。 */
  const save = async () => {
    let problem = "";
    if (!reason.trim()) problem = "reason";
    if (delta === 0) problem = "unchanged";
    if (amount === null) problem = "amount";
    setInvalid(problem);
    if (problem || delta === null) return;
    if (pending.current || !period.can_adjust) return;
    const payload = { amount: delta, reason: reason.trim(), revision: period.revision };
    const previous = command.current;
    const changed =
      previous &&
      (previous.amount !== payload.amount ||
        previous.reason !== payload.reason ||
        previous.revision !== payload.revision);
    if (!previous || changed) command.current = { ...payload, idempotency_key: randomId() };
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await budgetCycleAPI.adjust(accessToken, period.id, period.organization_id, command.current!);
      onSaved(result.period);
    } catch (failure) {
      setError(failure);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  const deltaFormat: Intl.NumberFormatOptions = {
    style: "currency",
    currency: "USD",
    signDisplay: "always",
    maximumFractionDigits: 6,
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t("budgetCycles.adjustTitle", { name: period.name || period.email || period.user_id })}
          </DialogTitle>
          <DialogDescription>{t("budgetCycles.adjustHint")}</DialogDescription>
        </DialogHeader>
        <BudgetCycleError error={error} />
        {invalid && (
          <p role="alert" className="text-sm text-destructive">
            {t(invalid === "unchanged" ? "budgetCycles.unchanged" : `budgetCycles.validation.${invalid}`)}
          </p>
        )}
        <dl className="grid grid-cols-2 gap-3 rounded-lg bg-muted/40 p-3 text-sm">
          <div>
            <dt className="text-muted-foreground">{t("budgetCycles.total")}</dt>
            <dd className="mt-1 font-medium">{formatConsoleMoney(period.total_budget, locale)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t("budgetCycles.spent")}</dt>
            <dd className="mt-1 font-medium">{formatConsoleMoney(period.spend, locale)}</dd>
          </div>
        </dl>
        <fieldset disabled={busy} className="space-y-4">
          <label className="grid gap-2 text-sm font-medium">
            {t("budgetCycles.targetBudget")}
            <Input
              type="number"
              min="0"
              max="1000000000000"
              step="0.01"
              value={target}
              onChange={(event) => setTarget(event.target.value)}
            />
          </label>
          {delta !== null && (
            <p className="text-sm font-medium tabular-nums">
              {t("budgetCycles.delta", {
                amount: new Intl.NumberFormat(locale, deltaFormat).format(delta),
              })}
            </p>
          )}
          <label className="grid gap-2 text-sm font-medium">
            {t("budgetCycles.adjustReason")}
            <Textarea rows={3} maxLength={2000} value={reason} onChange={(event) => setReason(event.target.value)} />
          </label>
        </fieldset>
        <p className="text-xs text-muted-foreground">{t("budgetCycles.retryHint")}</p>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {t("budgetCycles.cancel")}
          </Button>
          <Button disabled={busy} onClick={save}>
            {t(busy ? "budgetCycles.pending" : "budgetCycles.adjustSave")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
