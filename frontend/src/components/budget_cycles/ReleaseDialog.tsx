"use client";

import { useRef, useState } from "react";
import { useT } from "@/i18n";
import { budgetCycleAPI } from "@/lib/http/budgetCycles";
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
import type { BudgetCyclePeriod } from "./types";

/** 停止周期后显式转回累计预算；输入为已授权成员和完成回调，初始金额留空要求管理员明确指定。
 * 保留真实已消费金额，不恢复旧周期临时提额或旧个人刷新；服务端重新核对停止状态、成员与父级容量。 */
export default function ReleaseDialog({
  period,
  accessToken,
  onClose,
  onSaved,
}: {
  period: BudgetCyclePeriod;
  accessToken: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [invalid, setInvalid] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);

  /** 提交明确的新累计上限；合法数值和原因缺一不可，失败保留草稿，成功才关闭并刷新。
   * 请求中防重入；本操作不是追加金额，不在前端推算或清零历史消费。 */
  const save = async () => {
    const budget = parseBudgetAmount(amount);
    let problem = reason.trim() ? "" : "reason";
    if (budget === null) problem = "amount";
    setInvalid(problem);
    if (problem || budget === null) return;
    if (pending.current || !period.can_release) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    try {
      await budgetCycleAPI.release(accessToken, period.user_id, period.organization_id, {
        max_budget: budget,
        reason: reason.trim(),
      });
      onSaved();
    } catch (failure) {
      setError(failure);
    } finally {
      pending.current = false;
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
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {t("budgetCycles.releaseTitle", { name: period.name || period.email || period.user_id })}
          </DialogTitle>
          <DialogDescription>{t("budgetCycles.releaseHint")}</DialogDescription>
        </DialogHeader>
        <BudgetCycleError error={error} />
        {invalid && (
          <p role="alert" className="text-sm text-destructive">
            {t(`budgetCycles.validation.${invalid}`)}
          </p>
        )}
        <fieldset disabled={busy} className="space-y-4">
          <label className="grid gap-2 text-sm font-medium">
            {t("budgetCycles.releaseAmount")}
            <Input
              type="number"
              min="0"
              max="1000000000000"
              step="0.01"
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
            />
          </label>
          <label className="grid gap-2 text-sm font-medium">
            {t("budgetCycles.adjustReason")}
            <Textarea rows={3} maxLength={2000} value={reason} onChange={(event) => setReason(event.target.value)} />
          </label>
        </fieldset>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {t("budgetCycles.cancel")}
          </Button>
          <Button disabled={busy} onClick={save}>
            {t(busy ? "budgetCycles.pending" : "budgetCycles.release")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
