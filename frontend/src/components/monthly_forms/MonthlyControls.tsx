"use client";

import type { ComponentProps } from "react";
import { AlertCircle, ChevronDown } from "lucide-react";
import { useT } from "@/i18n";
import { ApiError, readErrorMessage } from "@/lib/http/client";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { cn } from "@/lib/cva.config";
import { ReviewPathNotice, reviewFailure } from "./ReviewPathNotice";
import "./monthly-motion.css";

/** 月度页面统一原生下拉框；参数沿用 select 属性，返回可键盘操作的选择器，只触发调用方传入的值变更。
 * 弹层与展开状态由浏览器维护，动效样式不拦截键盘事件，不支持自定义弹层时保留系统选择器。 */
export function MonthlySelect({ className, children, ...props }: ComponentProps<"select">) {
  return (
    <div className="monthly-picker relative min-w-0">
      <select
        {...props}
        className={cn(
          "h-9 w-full max-w-full appearance-none rounded-md border border-input bg-background py-1.5 pl-3 pr-9 text-sm font-medium text-foreground shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
          className,
        )}
      >
        {children}
      </select>
      <ChevronDown
        className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 size-4 text-muted-foreground"
        aria-hidden
      />
    </div>
  );
}

/** 将接口错误转为当前语言提示；参数为失败对象，返回错误区或空节点。
 * 月度表单及角色操作调用。审批人校验失败时优先展示服务端定位的具体节点，旧接口或不完整诊断显示安全的通用提示。
 * 其他已知错误保留字段诊断，未知错误保留后端详情。 */
export function MonthlyErrorNotice({ error }: { error: unknown }) {
  const t = useT();
  if (!error) return null;
  const body =
    error instanceof ApiError
      ? (error.body as { error?: { code?: string; param?: string; review_path?: unknown } })
      : undefined;
  const code = body?.error?.code ?? "";
  if (body?.error?.review_path) {
    const result = reviewFailure.safeParse(body.error);
    if (result.success) return <ReviewPathNotice path={result.data.review_path} />;
  }
  const suffix = code.replace(/^monthly_/, "");
  const known: Record<string, string> = {
    cycle_member: "cycle_member",
    cycle_mismatch: "cycle_mismatch",
    bridge_busy: "bridge_busy",
    budget_cycle_allocation: "allocation",
    invalid: "invalid",
    forbidden: "forbidden",
    not_found: "not_found",
    conflict: "conflict",
    closed: "closed",
    not_open: "not_open",
    supplement_closed: "supplement_closed",
    published: "published",
    form_limit: "form_limit",
    participant_limit: "participant_limit",
    internal: "unknown",
  };
  // 余额、迁移或过期的错误按本地语言说明业务原因，不向用户显示内部字段、记录编号或他人预留。
  const creditCodes = [
    "credit_migration_busy",
    "credit_insufficient",
    "credit_change_short",
    "credit_personal_used",
    "credit_settling",
    "monthly_audience_conflict",
    "quota_approval_pending",
    "quota_approval_stale",
    "quota_approval_expired",
    "quota_approval_not_pending",
  ];
  const creditError = creditCodes.includes(code);
  const statusMessages: Record<number, string> = { 403: "forbidden", 404: "not_found", 409: "conflict" };
  const fallback = error instanceof ApiError ? statusMessages[error.status] : "";
  const details: Record<string, string> = {
    "monthly_conflict.preflight": "staleCheck",
    "monthly_conflict.revision": "revisionUpdated",
    "monthly_conflict.workflow": "workflowChanged",
    "quota_approval_disabled.template": "workflowMissing",
    "quota_approval_no_approver.reviewers": "noReviewer",
    "quota_approval_no_approver.steps": "noSteps",
    "quota_approval_self_review.reviewers": "selfExcluded",
    "budget_cycle_allocation.pool": "shortPool",
  };
  const specific = details[code + "." + (body?.error?.param ?? "")];
  const translation = creditError ? code : specific || known[suffix] || fallback;
  return (
    <Alert variant="destructive">
      <AlertCircle aria-hidden />
      <AlertTitle>{t("monthlyForms.errorTitle")}</AlertTitle>
      <AlertDescription>
        {translation
          ? t(`monthlyForms.errors.${translation}`)
          : readErrorMessage(error) || t("monthlyForms.errors.unknown")}
        {!creditError && !specific && body?.error?.param && (
          <p className="mt-1 font-mono text-xs">{t("monthlyForms.errorField", { field: body.error.param })}</p>
        )}
      </AlertDescription>
    </Alert>
  );
}

/** 浏览器保存后台生成的文件；参数为 Blob 和文件名，返回无值，下载后撤销临时 URL。
 * 仅在用户点击导出且接口成功后调用，不把报表持久存入浏览器缓存。 */
export function saveMonthlyDownload({ blob, filename }: { blob: Blob; filename: string }): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    URL.revokeObjectURL(url);
  }
}
