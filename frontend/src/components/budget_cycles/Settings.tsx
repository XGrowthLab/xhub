"use client";

import { useRef, useState } from "react";
import { useT } from "@/i18n";
import { budgetCycleAPI } from "@/lib/http/budgetCycles";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { HelpDisclosure } from "@/components/console/ConsolePrimitives";
import { MonthlySelect } from "@/components/monthly_forms/MonthlyControls";
import { BudgetCycleError } from "./Feedback";
import MemberSelection from "./MemberSelection";
import CyclePreview from "./Preview";
import { budgetCycleInput, makeBudgetCycleDraft, validateBudgetCycleDraft, type BudgetCycleDraft } from "./state";
import type { BudgetCyclePreview, BudgetCycleView } from "./types";

/** 组织管理员的周期编辑器；接收已授权视图与组织编号，保存成功回传新的服务端视图。
 * 阻塞说明只在有成员被阻止时展示，其他辅助规则按需展开。保存必须经过同一份草稿的预览；字段变化立即作废预览，失败保留输入，编辑不修改已有周期。 */
export default function BudgetCycleSettings({
  view,
  organizationID,
  accessToken,
  onSaved,
}: {
  view: BudgetCycleView;
  organizationID: string;
  accessToken: string;
  onSaved: (view: BudgetCycleView) => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState(() => makeBudgetCycleDraft(view.policy));
  const [preview, setPreview] = useState<BudgetCyclePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [invalid, setInvalid] = useState("");
  const pending = useRef(false);

  /** 更新编辑态并清理旧预览；参数为完整草稿，不自动发请求，也不让旧 can_apply 继续授权新配置。 */
  const change = (next: BudgetCycleDraft) => {
    setDraft(next);
    setPreview(null);
    setError(null);
    setInvalid("");
  };

  /** 调用服务器纯预览或明确保存；参数选择动作，输入不合法或未预览时不写入。
   * 请求期间锁住控件以避免晚到结果覆盖新输入；后端仍重新检查修订、授权和预算。 */
  const submit = async (save: boolean) => {
    if (pending.current || !view.can_manage) return;
    const unavailable = draft.userIDs.some((id) => !view.members.some((member) => member.id === id));
    const problem = validateBudgetCycleDraft(draft) || (draft.enabled && unavailable ? "members" : "");
    setInvalid(problem);
    if (problem || (save && !preview?.can_apply)) return;
    pending.current = true;
    if (!save) setPreview(null);
    setBusy(true);
    setError(null);
    try {
      const input = budgetCycleInput(draft);
      if (save) onSaved(await budgetCycleAPI.save(accessToken, organizationID, input));
      else setPreview(await budgetCycleAPI.preview(accessToken, organizationID, input));
    } catch (failure) {
      setError(failure);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };

  return (
    <section className="space-y-5" aria-label={t("budgetCycles.settings")}>
      <BudgetCycleError error={error} />
      {invalid && (
        <p role="alert" className="text-sm text-destructive">
          {t(`budgetCycles.validation.${invalid}`)}
        </p>
      )}
      <fieldset disabled={busy} className="space-y-5 rounded-xl border bg-card p-4 sm:p-5">
        <div className="space-y-1">
          <h3 className="font-semibold">{t("monthlyForms.studio.scheduleStep")}</h3>
          <p className="text-sm text-muted-foreground">
            {t(view.policy ? "budgetCycles.editHint" : "budgetCycles.firstHint")}
          </p>
        </div>
        {view.periods.length > 0 && view.periods.every((period) => period.status === "blocked") && (
          <HelpDisclosure title={t("monthlyForms.studio.blockedRules")}>
            <p>{t("budgetCycles.blockedScopeHint")}</p>
          </HelpDisclosure>
        )}
        <label className="flex items-center gap-3 text-sm font-semibold">
          <input
            type="checkbox"
            className="size-4 accent-primary"
            checked={draft.enabled}
            onChange={(event) => change({ ...draft, enabled: event.target.checked })}
          />
          {t("budgetCycles.enabled")}
        </label>
        {!draft.enabled && view.policy?.enabled && (
          <p className="text-sm leading-6 text-amber-700 dark:text-amber-400">{t("budgetCycles.stopHint")}</p>
        )}
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <label className="grid gap-2 text-sm font-medium">
            {t("budgetCycles.day")}
            <MonthlySelect
              value={draft.day}
              onChange={(event) => change({ ...draft, day: Number(event.target.value) })}
            >
              {Array.from({ length: 31 }, (_, index) => index + 1).map((day) => (
                <option key={day} value={day}>
                  {t("budgetCycles.dayNumber", { day })}
                </option>
              ))}
              <option value={0}>{t("budgetCycles.lastDay")}</option>
            </MonthlySelect>
          </label>
          <label className="grid gap-2 text-sm font-medium">
            {t("budgetCycles.time")}
            <Input
              type="time"
              step="60"
              value={draft.time}
              onChange={(event) => change({ ...draft, time: event.target.value })}
            />
          </label>
          <label className="grid gap-2 text-sm font-medium">
            {t("budgetCycles.timezone")}
            <Input
              value={
                draft.timezone === "Asia/Shanghai"
                  ? t("monthlyForms.studio.zone")
                  : t("monthlyForms.studio.historicalZone", { zone: draft.timezone })
              }
              readOnly
            />
          </label>
        </div>
        <HelpDisclosure title={t("budgetCycles.calendarRules")}>
          <p>{t("budgetCycles.calendarHint")}</p>
          <p>{t("budgetCycles.formHint")}</p>
        </HelpDisclosure>
        <h3 className="border-t pt-4 font-semibold">{t("monthlyForms.studio.membersStep")}</h3>
        <label className="grid max-w-md gap-2 text-sm font-medium">
          {t("budgetCycles.defaultBudget")}
          <Input
            type="number"
            min="0"
            max="1000000000000"
            step="0.01"
            value={draft.defaultBudget}
            onChange={(event) => change({ ...draft, defaultBudget: event.target.value })}
          />
        </label>
        <MemberSelection members={view.members} draft={draft} onChange={change} disabled={busy} />
      </fieldset>
      {preview && <CyclePreview preview={preview} timezone={draft.timezone} enabled={draft.enabled} />}
      <p className="text-sm text-muted-foreground">{t("budgetCycles.previewRequired")}</p>
      <div className="flex flex-wrap gap-3">
        <Button variant="outline" disabled={busy} onClick={() => submit(false)}>
          {t(busy ? "budgetCycles.pending" : "budgetCycles.preview")}
        </Button>
        <Button disabled={busy || !preview?.can_apply} onClick={() => submit(true)}>
          {t(busy ? "budgetCycles.pending" : "budgetCycles.save")}
        </Button>
      </div>
    </section>
  );
}
