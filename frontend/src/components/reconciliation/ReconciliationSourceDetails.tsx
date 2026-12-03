"use client";
import { Cable, Pencil, Trash2, CheckCircle2, KeyRound } from "lucide-react";
import { useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import type { Capability, Source } from "./types";

/** 展示来源公开连接信息和授权健康状态；参数含只读来源及父页操作回调，不读取令牌正文。
 * 验证成功只表示日志接口可读；限制按需展开，缺授权和失败不会被绿色成功状态遮盖。 */
export default function ReconciliationSourceDetails({
  source,
  capability,
  busy,
  onEdit,
  onVerify,
  onDelete,
}: {
  source: Source;
  capability: Capability | null;
  busy: boolean;
  onEdit: () => void;
  onVerify: () => void;
  onDelete: () => void;
}) {
  const t = useT();
  const authorization = source.authorization_status || (source.has_credential ? "configured" : "credential_required");
  return (
    <section aria-label={t("reconciliation.sources")} className="space-y-5 rounded-xl border bg-card p-5 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-base font-semibold">{source.name}</h2>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" disabled={busy} onClick={onEdit}>
            <Pencil aria-hidden />
            {t("reconciliation.edit")}
          </Button>
          <Button variant="outline" disabled={busy} onClick={onVerify}>
            <Cable aria-hidden />
            {t("reconciliation.verify")}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={onDelete}>
            <Trash2 aria-hidden />
            {t("reconciliation.delete")}
          </Button>
        </div>
      </div>
      <dl className="grid gap-x-8 gap-y-4 sm:grid-cols-2">
        {(
          [
            ["baseUrl", source.base_url],
            ["account", source.account_id],
            ["suppliers", (source.supplier_names ?? source.supplier_ids).join(", ")],
            ["timezone", source.timezone],
          ] as const
        ).map(([key, value]) => (
          <div key={key}>
            <dt className="mb-1 text-xs text-muted-foreground">{t(`reconciliation.${key}`)}</dt>
            <dd className="break-all">{value || t("reconciliation.unknown")}</dd>
          </div>
        ))}
      </dl>
      <p className="flex items-center gap-2 rounded-lg bg-muted/40 px-3 py-2 text-muted-foreground">
        <KeyRound aria-hidden className="size-4 shrink-0" />
        {t(`reconciliation.authorization.${authorization}`)}
      </p>
      {capability && (
        <div role="status" className="space-y-3 border-t pt-4">
          <p className="flex items-center gap-2">
            <CheckCircle2 aria-hidden className="size-4 text-primary" />
            {t("reconciliation.verified", { count: capability.sample_count })}
          </p>
          {!!capability.limitations.length && (
            <details>
              <summary className="cursor-pointer text-xs text-muted-foreground">
                {t("reconciliation.workspace.connectionLimits")}
              </summary>
              <ul className="mt-2 space-y-1 text-xs text-muted-foreground">
                {capability.limitations.map((reason) => (
                  <li key={reason}>{t(`reconciliation.reasons.${reason}`)}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
    </section>
  );
}
