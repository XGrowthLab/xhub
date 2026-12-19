"use client";
import type { Dispatch, SetStateAction } from "react";
import { Plus, Trash2 } from "lucide-react";
import { useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { nextOptionID, type FormDraft } from "./formState";

type Props = {
  draft: FormDraft;
  locked: boolean;
  change: <K extends keyof FormDraft>(key: K, value: FormDraft[K]) => void;
  setDraft: Dispatch<SetStateAction<FormDraft>>;
};

/** 仅收集及旧版表单的自定义题目选项，接收草稿、锁定状态和本地更新方法，新增、移除及切换默认均只修改当前草稿。
 * 已绑定的历史选项不能改写。单选最少留一项，删除默认项时保持旧版首项回退规则；此处的参考金额不会触发发放。 */
export function DraftChoices({ draft, locked, change, setDraft }: Props) {
  const t = useT();
  return (
    <fieldset className="space-y-3" disabled={locked}>
      <legend className="mb-2 text-sm font-semibold">{t("monthlyForms.options")}</legend>
      <p className="text-xs text-muted-foreground">
        {t(draft.studio ? "monthlyForms.studio.optionTip" : "monthlyForms.amountHint")}
      </p>
      {draft.studio && (
        <label className="flex items-center gap-2 text-sm">
          <input type="radio" checked={!draft.default_option_id} onChange={() => change("default_option_id", "")} />
          {t("monthlyForms.studio.noDefaultYet")}
        </label>
      )}
      {draft.options.map((option, index) => (
        <div key={option.id} className="rounded-xl border p-3">
          <div
            className={
              draft.studio
                ? "grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
                : "grid gap-3 sm:grid-cols-[minmax(0,1fr)_140px_140px_auto]"
            }
          >
            <label className="grid gap-2 text-sm">
              {t("monthlyForms.optionLabel", { index: index + 1 })}
              <Input
                value={option.label}
                maxLength={200}
                onChange={(event) =>
                  change(
                    "options",
                    draft.options.map((item) =>
                      item.id === option.id ? { ...item, label: event.target.value } : item,
                    ),
                  )
                }
              />
            </label>
            <label className="grid gap-2 text-sm">
              {draft.studio ? t("monthlyForms.studio.usd") : t("monthlyForms.optionAmount", { index: index + 1 })}
              <Input
                type="number"
                min="0"
                step="0.01"
                value={option.amount_usd ?? ""}
                onChange={(event) =>
                  change(
                    "options",
                    draft.options.map((item) =>
                      item.id === option.id
                        ? { ...item, amount_usd: event.target.value === "" ? null : Number(event.target.value) }
                        : item,
                    ),
                  )
                }
              />
            </label>
            {draft.studio ? (
              <>
                {(["note", "reimbursement_text"] as const).map((field) => (
                  <label key={field} className="grid gap-2 text-sm">
                    {t("monthlyForms.studio." + field)}
                    <Input
                      value={option[field] || ""}
                      maxLength={field === "note" ? 500 : 300}
                      onChange={(e) =>
                        change(
                          "options",
                          draft.options.map((o) => (o.id === option.id ? { ...o, [field]: e.target.value } : o)),
                        )
                      }
                    />
                  </label>
                ))}
              </>
            ) : (
              <label className="grid gap-2 text-sm">
                {t("monthlyForms.optionReimburse", { index: index + 1 })}
                <Input
                  type="number"
                  min="0"
                  step="any"
                  value={option.reimbursement_usd ?? ""}
                  onChange={(event) =>
                    change(
                      "options",
                      draft.options.map((item) =>
                        item.id === option.id
                          ? {
                              ...item,
                              reimbursement_usd: event.target.value === "" ? null : Number(event.target.value),
                            }
                          : item,
                      ),
                    )
                  }
                />
              </label>
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="self-end text-muted-foreground sm:col-start-3 sm:row-start-1 hover:text-destructive"
              disabled={draft.options.length <= 1}
              aria-label={t("monthlyForms.removeOption", { index: index + 1 })}
              onClick={() => {
                const remaining = draft.options.filter((item) => item.id !== option.id);
                setDraft((current) => ({
                  ...current,
                  options: remaining,
                  default_option_id:
                    current.default_option_id === option.id ? remaining[0].id : current.default_option_id,
                }));
              }}
            >
              <Trash2 aria-hidden className="size-4" />
            </Button>
          </div>
          <label className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
            <input
              type="radio"
              name="default-option"
              checked={draft.default_option_id === option.id}
              onChange={() => change("default_option_id", option.id)}
              className="accent-primary"
            />
            {t("monthlyForms.optionDefault", { index: index + 1 })}
          </label>
        </div>
      ))}
      <Button
        type="button"
        variant="outline"
        disabled={draft.options.length >= 20}
        onClick={() =>
          change("options", [...draft.options, { id: nextOptionID(draft.options), label: "", amount_usd: null }])
        }
      >
        <Plus className="size-4" aria-hidden />
        {t("monthlyForms.addOption")}
      </Button>
    </fieldset>
  );
}
