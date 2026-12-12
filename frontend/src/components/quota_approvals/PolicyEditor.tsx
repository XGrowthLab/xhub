"use client";
import { useState } from "react";
import { Plus, ArrowDown } from "lucide-react";
import { useT } from "@/i18n";
import { randomId } from "@/utils/randomId";
import { quotaApprovalAPI } from "@/lib/http/quotaApprovals";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MonthlySelect } from "@/components/monthly_forms/MonthlyControls";
import { QuotaError, QuotaPersonSelect } from "./Shared";
import { validQuotaPolicy } from "./state";
import type { QuotaContext, QuotaPolicyInput, QuotaStepRule } from "./types";

/** 根据组织与当前权限上下文返回审批规则编辑器。普通 HTTP 下用兼容 UUID 区分节点；按已读策略初始化，节点顺序即审批顺序，成功刷新版本而失败保留草稿；不隐式授予审批权限。 */
export default function QuotaPolicyEditor({
  context,
  accessToken,
  organizationID,
  onSaved,
}: {
  context: QuotaContext;
  accessToken: string;
  organizationID: string;
  onSaved: () => void;
}) {
  const t = useT();
  const [input, setInput] = useState<QuotaPolicyInput>(() =>
    context.policy
      ? { ...context.policy, steps: context.policy.steps.map((s) => ({ ...s })) }
      : { enabled: false, notifications_enabled: true, revision: 0, steps: [] },
  );
  const [busy, setBusy] = useState(false),
    [invalid, setInvalid] = useState(false),
    [saved, setSaved] = useState(false);
  const [error, setError] = useState<unknown>(null);
  /** 修改单节点白名单字段；参数为索引及局部新值，复制数组避免修改服务器快照，任何编辑清除成功提示。 */
  const editStep = (index: number, patch: Partial<QuotaStepRule>) => {
    setSaved(false);
    setInput((current) => ({ ...current, steps: current.steps.map((s, i) => (i === index ? { ...s, ...patch } : s)) }));
  };
  /** 保存完整策略及版本；客户端基本校验后交由服务器实时校验范围与审批人，失败显示精确原因。 */
  const save = async () => {
    setInvalid(!validQuotaPolicy(input));
    if (!validQuotaPolicy(input)) return;
    setBusy(true);
    setError(null);
    try {
      const result = await quotaApprovalAPI.policy(accessToken, organizationID, input);
      setInput(result);
      setSaved(true);
      onSaved();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="space-y-5" aria-label={t("quotaApprovals.settings")}>
      <p className="max-w-3xl text-sm leading-6 text-muted-foreground">{t("quotaApprovals.policyHint")}</p>
      <fieldset disabled={busy} className="space-y-4">
        <div className="flex flex-wrap gap-5 rounded-xl border bg-card p-4">
          {(["enabled", "notifications_enabled"] as const).map((field) => (
            <label key={field} className="flex items-center gap-2 text-sm font-medium">
              <input
                type="checkbox"
                className="accent-primary"
                checked={input[field]}
                onChange={(e) => {
                  setSaved(false);
                  setInput({ ...input, [field]: e.target.checked });
                }}
              />
              {t(`quotaApprovals.${field === "enabled" ? "enabled" : "notifications"}`)}
            </label>
          ))}
        </div>
        <p className="text-sm text-muted-foreground">{t("quotaApprovals.permissionHint")}</p>
        {input.steps.map((step, index) => (
          <div key={step.id} className="space-y-3">
            {index > 0 && <ArrowDown aria-hidden className="mx-auto size-5 text-muted-foreground" />}
            <fieldset className="space-y-4 rounded-xl border bg-card p-5">
              <legend className="px-2 text-sm font-semibold">{t("quotaApprovals.step", { number: index + 1 })}</legend>
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="grid gap-2 text-sm font-medium">
                  {t("quotaApprovals.stepName")}
                  <Input
                    value={step.name}
                    maxLength={120}
                    onChange={(e) => editStep(index, { name: e.target.value })}
                  />
                </label>
                <label className="grid gap-2 text-sm font-medium">
                  {t("quotaApprovals.condition")}
                  <MonthlySelect
                    value={step.when}
                    disabled={index === 0}
                    onChange={(e) => {
                      // always不使用门槛；清掉此前空输入产生的NaN，避免隐藏字段让合法规则无法保存。
                      const when = e.target.value as QuotaStepRule["when"];
                      editStep(index, { when, threshold: when === "always" ? 0 : step.threshold });
                    }}
                  >
                    <option value="always">{t("quotaApprovals.always")}</option>
                    <option value="gt">{t("quotaApprovals.gt")}</option>
                    <option value="gte">{t("quotaApprovals.gte")}</option>
                  </MonthlySelect>
                </label>
                {step.when !== "always" && (
                  <>
                    <label className="grid gap-2 text-sm font-medium">
                      {t("quotaApprovals.operator")}
                      <MonthlySelect
                        value={step.metric}
                        onChange={(e) => editStep(index, { metric: e.target.value as QuotaStepRule["metric"] })}
                      >
                        <option value="total">{t("quotaApprovals.total")}</option>
                        <option value="delta">{t("quotaApprovals.delta")}</option>
                      </MonthlySelect>
                    </label>
                    <label className="grid gap-2 text-sm font-medium">
                      {t("quotaApprovals.threshold")}
                      <Input
                        type="number"
                        min="0"
                        step="any"
                        value={Number.isFinite(step.threshold) ? step.threshold : ""}
                        onChange={(e) =>
                          editStep(index, { threshold: e.target.value.trim() ? Number(e.target.value) : NaN })
                        }
                      />
                    </label>
                  </>
                )}
                <label className="grid gap-2 text-sm font-medium">
                  {t("quotaApprovals.approverType")}
                  <MonthlySelect
                    value={step.approver_type}
                    onChange={(e) =>
                      editStep(index, {
                        approver_type: e.target.value as QuotaStepRule["approver_type"],
                        approver_id: "",
                      })
                    }
                  >
                    <option value="user">{t("quotaApprovals.namedUser")}</option>
                    <option value="team_admin">{t("quotaApprovals.teamAdmin")}</option>
                  </MonthlySelect>
                </label>
                {step.approver_type === "user" && (
                  <QuotaPersonSelect
                    label={t("quotaApprovals.assignee")}
                    value={step.approver_id}
                    members={context.members}
                    onChange={(approver_id) => editStep(index, { approver_id })}
                  />
                )}
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  setInput({
                    ...input,
                    steps: input.steps
                      .filter((_, i) => i !== index)
                      .map((s, i) => (i === 0 ? { ...s, when: "always" } : s)),
                  })
                }
              >
                {t("quotaApprovals.removeStep", { number: index + 1 })}
              </Button>
            </fieldset>
          </div>
        ))}
        <Button
          variant="outline"
          disabled={input.steps.length >= 8}
          onClick={() => {
            setSaved(false);
            setInput({
              ...input,
              steps: [
                ...input.steps,
                {
                  id: randomId(),
                  name: "",
                  metric: "total",
                  when: input.steps.length ? "gt" : "always",
                  threshold: 0,
                  approver_type: "user",
                  approver_id: "",
                },
              ],
            });
          }}
        >
          <Plus aria-hidden className="size-4" />
          {t("quotaApprovals.addStep")}
        </Button>
      </fieldset>
      {invalid && (
        <p role="alert" className="text-sm text-destructive">
          {t("quotaApprovals.invalidPolicy")}
        </p>
      )}
      <QuotaError error={error} />
      {saved && (
        <p role="status" className="text-sm text-emerald-700">
          {t("quotaApprovals.rulesSaved")}
        </p>
      )}
      <Button disabled={busy} onClick={() => void save()}>
        {t("quotaApprovals.saveRules")}
      </Button>
    </section>
  );
}
