"use client";
import { useState } from "react";
import { Trash2 } from "lucide-react";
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
import { useStudioText } from "./studio";

/** 名单、日期和选项共用的二次确认。name 只用于明确目标，确认后回调交由调用方按版本提交并显示错误。
 * 使用独立对话框，取消不会触发上层方案表单提交，也不删除已保存的方案。 */
export function PresetRemoval({ name, remove }: { name: string; remove: () => void }) {
  const { s } = useStudioText();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="text-destructive"
        onClick={() => setOpen(true)}
        aria-label={s("deleteNamed", { name })}
      >
        <Trash2 />
        {s("deletePreset")}
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent className="monthly-surface">
          <AlertDialogHeader>
            <AlertDialogTitle className="break-words">{s("removePresetTitle", { name })}</AlertDialogTitle>
            <AlertDialogDescription>{s("removePresetHelp")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel type="button">{s("cancel")}</AlertDialogCancel>
            <Button
              type="button"
              variant="destructive"
              onClick={() => {
                setOpen(false);
                remove();
              }}
            >
              {s("confirmRemove")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
