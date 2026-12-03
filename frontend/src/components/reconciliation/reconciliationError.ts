import { ApiError } from "@/lib/http/client";

const errors = new Set(
  [
    "invalid",
    "not_found",
    "storage",
    "upstream",
    "credential_required",
    "encryption_key_required",
    "limit",
    "scope_conflict",
    "missing_unit",
    "collection_busy",
    "job_finished",
    "source_changed",
    "schedule_changed",
    "schedule_corrupt",
    "retry_exhausted",
    "reauthorization_required",
    "refresh_busy",
    "rate_limited",
    "collection_incomplete",
    "period_not_started",
  ].map((code) => "reconciliation_" + code),
);

/** 将接口异常映射为已登记翻译码；参数为未知异常，返回安全键，不回显外部响应或凭据。 */
export function reconciliationError(cause: unknown): string {
  if (cause instanceof ApiError) {
    const body = cause.body as { error?: { type?: string; code?: string } };
    const code = body?.error?.type || body?.error?.code;
    if (cause.status === 403) return "forbidden";
    if (code && errors.has(code)) return code;
  }
  if (cause instanceof Error && ["invalidFile", "importTooLarge"].includes(cause.message)) return cause.message;
  return "failed";
}
