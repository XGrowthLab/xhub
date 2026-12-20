"use client";

import { AlertCircle } from "lucide-react";
import { z } from "zod/v4";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { useT } from "@/i18n";

// 错误正文属于外部输入。仅识别服务端定义的原因，不将未知字段、审批人编号或接口原文当作姓名或翻译键。
const reviewerProblem = z.object({
  position: z.int().positive(),
  name: z.string().optional(),
  reason: z.enum(["self", "inactive", "not_member", "expired", "missing_permission", "outside_scope"]),
});
const stepFields = {
  step: z.int().positive(),
  name: z.string(),
  source: z.enum(["named", "lead", "org_admin"]),
  mode: z.enum(["single", "all", "any"]),
  matched: z.int().nonnegative(),
  excluded_self: z.boolean().optional(),
  invalid: z.array(reviewerProblem).nonempty().optional(),
};
// 人数正常且缺少失效席位说明时不能猜测人数不符。旧版本或不完整响应交给通用提示处理。
const stepProblem = z.object(stepFields).refine((step) => {
  const enough = step.mode === "single" ? step.matched === 1 : step.matched >= 2;
  return enough ? step.invalid?.every((person) => person.position <= step.matched) : !step.invalid;
});
const reviewProblems = z.object({
  flow_name: z.string(),
  steps: z.array(stepProblem).nonempty(),
});
export const reviewFailure = z.object({
  code: z.enum(["quota_approval_no_approver", "quota_approval_self_review"]),
  param: z.literal("reviewers"),
  review_path: reviewProblems,
});

/** 展示实际选人失败的节点。输入已校验的后端诊断，按模板原序号逐项列出失效人或匹配人数。
 * 预览与正式提交共用此提示。未披露姓名时按节点内序号定位，不读取其他团队名册，也不修改审批路径。 */
export function ReviewPathNotice({ path }: { path: z.infer<typeof reviewProblems> }) {
  const t = useT();
  return (
    <Alert variant="destructive" className="min-w-0 gap-y-2 border-destructive/25 [overflow-wrap:anywhere]">
      <AlertCircle aria-hidden />
      <AlertTitle className="min-w-0 font-semibold">
        {t("monthlyForms.studio.reviewIssue.title", { name: path.flow_name })}
      </AlertTitle>
      <AlertDescription className="min-w-0">
        <ol className="divide-y divide-border text-foreground/85">
          {path.steps.map((step) => (
            <li key={step.step} className="space-y-1.5 py-2.5 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <strong className="min-w-0 text-foreground">
                  {t("monthlyForms.studio.reviewIssue.step", { number: step.step, name: step.name })}
                </strong>
                <span className="rounded-md bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
                  {t(`monthlyForms.studio.reviewIssue.${step.mode}`)}
                </span>
                {step.source !== "named" && (
                  <span className="text-xs text-muted-foreground">
                    {t(
                      step.source === "lead"
                        ? "monthlyForms.studio.credits.lead"
                        : "monthlyForms.studio.credits.orgAdmin",
                    )}
                  </span>
                )}
              </div>
              {step.invalid ? (
                <ul className="space-y-1">
                  {step.invalid.map((person) => {
                    const label = step.matched > 1 ? "named" : "person";
                    const who = person.name
                      ? t(`monthlyForms.studio.reviewIssue.${label}`, { name: person.name, number: person.position })
                      : t("monthlyForms.studio.reviewIssue.position", { number: person.position });
                    return (
                      <li key={person.position} className="leading-5">
                        {t(`monthlyForms.studio.reviewIssue.${person.reason}`, {
                          who,
                          permission: t("monthlyForms.permission.quota_review"),
                        })}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <div className="leading-5">
                  {step.matched === 0
                    ? t(
                        step.excluded_self
                          ? "monthlyForms.studio.reviewIssue.onlySelf"
                          : `monthlyForms.studio.reviewIssue.empty_${step.source}`,
                      )
                    : t(
                        step.mode === "single"
                          ? "monthlyForms.studio.reviewIssue.singleCount"
                          : "monthlyForms.studio.reviewIssue.multiCount",
                        { count: step.matched },
                      )}
                  {step.excluded_self && step.matched > 0 && <div>{t("monthlyForms.studio.reviewIssue.excluded")}</div>}
                </div>
              )}
            </li>
          ))}
        </ol>
      </AlertDescription>
    </Alert>
  );
}
