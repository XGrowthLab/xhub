"use client";

import { useState } from "react";
import { useT } from "@/i18n";
import { budgetCycleAPI } from "@/lib/http/budgetCycles";
import { Button } from "@/components/ui/button";
import type { FormDraft } from "@/components/monthly_forms/formState";
import { BudgetCycleError } from "./Feedback";
import { applyBudgetCycleToForm } from "./state";

/** 表单编辑器的显式周期复用入口；参数为组织/会话及草稿更新器，不在加载时请求或修改表单。
 * 仅预算接口确认管理员且已启用策略时纯预览，再回填日期；普通表单角色仍可手工设期，不获得预算权限。 */
export default function FormCycleReuse({
  organizationID,
  accessToken,
  onChange,
  onBusyChange,
  disabled,
}: {
  organizationID: string;
  accessToken: string;
  onChange: (update: (current: FormDraft) => FormDraft) => void;
  onBusyChange: (busy: boolean) => void;
  disabled: boolean;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");

  /** 重新读取实际策略并复用服务器边界；无参数，任何失败保留草稿，不保存表单或改变额度。
   * 时区与截止边界一并填充，原开窗若不合法由表单校验指出，不静默改写管理员的其他输入。 */
  const reuse = async () => {
    if (busy || disabled) return;
    setBusy(true);
    onBusyChange(true);
    setError(null);
    setNotice("");
    try {
      const view = await budgetCycleAPI.view(accessToken, organizationID);
      if (!view.can_manage) {
        setNotice("reuseForbidden");
        return;
      }
      if (!view.policy?.enabled) {
        setNotice("reuseUnavailable");
        return;
      }
      const preview = await budgetCycleAPI.preview(accessToken, organizationID, view.policy);
      const timezone = view.policy.schedule.timezone;
      // 使用最新草稿完成合并，避免晚到预览覆盖请求期间的其他输入；父级同时锁住保存。
      onChange((current) => applyBudgetCycleToForm(current, preview, timezone));
      setNotice("reuseDone");
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
      onBusyChange(false);
    }
  };

  return (
    <div className="space-y-2 rounded-lg border bg-muted/20 p-3">
      <Button type="button" variant="outline" disabled={disabled || busy} onClick={reuse}>
        {t(busy ? "budgetCycles.pending" : "budgetCycles.reusePeriod")}
      </Button>
      <p className="text-xs leading-5 text-muted-foreground">{t("budgetCycles.reuseHint")}</p>
      <BudgetCycleError error={error} />
      {notice && (
        <p role="status" className="text-sm">
          {t(`budgetCycles.${notice}`)}
        </p>
      )}
    </div>
  );
}
