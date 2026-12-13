"use client";

import { AlertCircle, Info } from "lucide-react";
import { useT } from "@/i18n";
import { ApiError, readErrorMessage } from "@/lib/http/client";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import type { BudgetCycleIssue } from "./types";

/** 将服务器问题码映射为当前语言；参数为稳定代码及翻译函数，未知代码保留诊断，供预览和已阻止周期使用。 */
export function budgetCycleIssueText(code: string, t: ReturnType<typeof useT>): string {
  const key = `budgetCycles.issues.${code}`;
  const text = t(key);
  return text === key ? t("budgetCycles.unknownIssue", { code }) : text;
}

/** 呈现周期动作失败；参数为原始异常，返回可访问错误区，保留未知后端详情和具体字段，不用通用409覆盖预算原因。 */
export function BudgetCycleError({ error }: { error: unknown }) {
  const t = useT();
  if (!error) return null;
  const body = error instanceof ApiError ? (error.body as { error?: { code?: string; param?: string } }) : undefined;
  const code = body?.error?.code ?? "";
  const monthly: Record<string, string> = {
    monthly_invalid: "invalid",
    monthly_forbidden: "forbidden",
    monthly_conflict: "conflict",
    monthly_not_found: "not_found",
    monthly_internal: "unknown",
  };
  const issueKey = `budgetCycles.issues.${code}`;
  let message = readErrorMessage(error) || t("budgetCycles.errors.unknown");
  if (monthly[code]) message = t(`budgetCycles.errors.${monthly[code]}`);
  else if (t(issueKey) !== issueKey) message = t(issueKey);
  return (
    <Alert variant="destructive">
      <AlertCircle aria-hidden />
      <AlertTitle>{t("budgetCycles.errorTitle")}</AlertTitle>
      <AlertDescription>
        {message}
        {body?.error?.param && (
          <p className="mt-1 font-mono text-xs">{t("budgetCycles.errorField", { field: body.error.param })}</p>
        )}
      </AlertDescription>
    </Alert>
  );
}

/** 概览和设置预览共用的组织级警告。接收后台可选代码列表，返回独立警告或空节点。
 * 周期面板底部常驻上级额度说明，因此只去除这条重复提示，保留未知警告和所有逐人校验结果。 */
export function BudgetCycleWarnings({ codes }: { codes?: string[] }) {
  const issues = (codes ?? []).filter((code) => code !== "budget_cycle_parent_modes").map((code) => ({ code }));
  return <BudgetCycleIssues issues={issues} warning />;
}

/** 呈现预览冲突或运行警示；参数为服务器问题列表、授权成员名称及级别，返回逐条原因。
 * 只用已经获授权的名称替换编号，不猜测身份；未知人员保留服务端编号供排障，警告不伪装成保存成功。 */
export function BudgetCycleIssues({
  issues,
  names = {},
  warning = false,
}: {
  issues: BudgetCycleIssue[];
  names?: Record<string, string>;
  warning?: boolean;
}) {
  const t = useT();
  if (!issues.length) return null;
  return (
    <Alert variant={warning ? "default" : "destructive"}>
      <Info aria-hidden />
      <AlertTitle>{t(warning ? "budgetCycles.warnings" : "budgetCycles.previewBlocked")}</AlertTitle>
      <AlertDescription>
        <ul className="list-disc space-y-1 pl-4">
          {issues.map((issue, index) => {
            const reason = budgetCycleIssueText(issue.code, t);
            const label = issue.user_id
              ? t("budgetCycles.memberIssue", { name: names[issue.user_id] || issue.user_id, reason })
              : reason;
            return <li key={`${issue.code}-${issue.user_id ?? ""}-${index}`}>{label}</li>;
          })}
        </ul>
      </AlertDescription>
    </Alert>
  );
}
