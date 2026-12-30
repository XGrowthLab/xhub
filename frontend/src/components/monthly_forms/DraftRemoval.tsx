"use client";
import { useState } from "react";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogFooter,
  AlertDialogCancel,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { MonthlyErrorNotice } from "./MonthlyControls";
import { useStudioText } from "./studio";
import type { MonthlyForm } from "./types";

/** 列表与详情共用的删除确认。form 是点按钮时的快照，token 为当前会话；确认后按原版本写入。
 * 仅成功时通知父级刷新。取消不写请求，失败保留弹窗和错误，不能自动套用后台刷新的版本。 */
export function DraftRemoval({
  form,
  token,
  cancel,
  removed,
}: {
  form: MonthlyForm;
  token: string;
  cancel: () => void;
  removed: (id: string) => void;
}) {
  const { s, date } = useStudioText();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  /** 确认删除当前草稿，无参数。等待服务端回执期间禁止重复确认和关闭，发生冲突需退出并重新核对。 */
  async function confirm() {
    if (busy || error || form.status !== "draft" || form.voided) return;
    setBusy(true);
    try {
      await monthlyAPI.deleteDraft(token, form.id, form.revision);
      removed(form.id);
    } catch (failure) {
      setError(failure);
      setBusy(false);
    }
  }
  return (
    <AlertDialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) cancel();
      }}
    >
      <AlertDialogContent className="monthly-surface">
        <AlertDialogHeader>
          <AlertDialogTitle className="break-words">{s("deleteDraftTitle", { name: form.title })}</AlertDialogTitle>
          <AlertDialogDescription>{s("deleteDraftHelp", { date: date(form.closes_at) })}</AlertDialogDescription>
        </AlertDialogHeader>
        <MonthlyErrorNotice error={error} />
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{s("cancel")}</AlertDialogCancel>
          <Button variant="destructive" disabled={busy || !!error} onClick={confirm}>
            {s("confirmRemove")}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
