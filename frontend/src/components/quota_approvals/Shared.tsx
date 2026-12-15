"use client";
import { useT } from "@/i18n";
import { ApiError, readErrorMessage } from "@/lib/http/client";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { MonthlySelect } from "@/components/monthly_forms/MonthlyControls";
import { quotaUniqueMembers } from "./state";
import type { QuotaContext } from "./types";

/** 状态/错误码按当前语言解释；未知码保留便于排障，绝不当作成功或静默隐藏。 */
export function quotaText(
  kind: "status" | "event" | "errors" | "stepStatus",
  code: string,
  t: ReturnType<typeof useT>,
): string {
  const key = `quotaApprovals.${kind}.${code}`,
    value = t(key);
  return key === value ? t("quotaApprovals.unknownStatus", { status: code }) : value;
}
/** 已验证时间按显示语言格式化；无效数据使用占位，不让渲染异常遮住整个申请详情。 */
export function quotaTime(value: string, locale: string, fallback: string): string {
  const date = new Date(value);
  return Number.isFinite(date.getTime())
    ? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Shanghai" }).format(
        date,
      )
    : fallback;
}
/** 显示审批操作失败及确切字段；未知错误保留后端说明，换语言重算已知错误码。 */
export function QuotaError({ error }: { error: unknown }) {
  const t = useT();
  if (!error) return null;
  const body = error instanceof ApiError ? (error.body as { error?: { code?: string; param?: string } }) : null;
  const code = body?.error?.code;
  const key = `quotaApprovals.errors.${code}`;
  const message = code && t(key) !== key ? t(key) : readErrorMessage(error) || t("quotaApprovals.unknownError");
  return (
    <Alert variant="destructive">
      <AlertTitle>{t("quotaApprovals.errorTitle")}</AlertTitle>
      <AlertDescription>
        {message}
        {body?.error?.param && (
          <p className="mt-2 break-all font-mono text-xs">
            {t("quotaApprovals.errorField", { field: body.error.param })}
          </p>
        )}
      </AlertDescription>
    </Alert>
  );
}
/** 用语义颜色区分审批和发放结果；status 为后台状态，标签始终带文字，不只靠颜色表达。 */
export function QuotaStatusBadge({ status }: { status: string }) {
  const t = useT();
  const styles: Record<string, string> = {
    applied: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
    execution_failed: "bg-red-500/10 text-red-700 dark:text-red-300",
    pending: "bg-blue-500/10 text-blue-700 dark:text-blue-300",
  };
  const style = styles[status] ?? "bg-muted text-muted-foreground";
  return (
    <span className={`inline-flex rounded-full px-2.5 py-1 text-xs font-medium ${style}`}>
      {quotaText("status", status, t)}
    </span>
  );
}
/** 从已授权最小成员目录选择人员；参数控制值、排除人及标签，不查询或猜测无权查看的账号。 */
export function QuotaPersonSelect({
  label,
  value,
  onChange,
  members,
  exclude,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  members: QuotaContext["members"];
  exclude?: string;
}) {
  const t = useT();
  return (
    <label className="grid gap-2 text-sm font-medium">
      {label}
      <MonthlySelect value={value} onChange={(event) => onChange(event.target.value)}>
        <option value="">{t("quotaApprovals.choosePerson")}</option>
        {quotaUniqueMembers(members)
          .filter((person) => person.id !== exclude)
          .map((person) => (
            <option key={person.id} value={person.id}>
              {person.name || person.email || t("quotaApprovals.unknownPerson")}
              {person.email && person.name ? ` · ${person.email}` : ""}
            </option>
          ))}
      </MonthlySelect>
    </label>
  );
}
