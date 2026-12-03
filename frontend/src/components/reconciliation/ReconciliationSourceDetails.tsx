"use client";
import { Cable, Pencil, Trash2, CheckCircle2, KeyRound, CircleAlert, Info } from "lucide-react";
import { useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import type { Capability, Source } from "./types";

/** 按实际采集能力展示验证结果；参数为只读能力响应，返回短状态、真实限制和自报版本。
 * 通用核验边界合并成按需说明，不当作实测故障；can_sync=false 或缺值绝不展示成功，版本不用于认证规则。 */
function SourceVerification({ capability }: { capability: Capability }) {
  const t = useT();
  const canSync = capability.can_sync === true;
  const hasSamples = capability.sample_count > 0;
  const limitations = capability.limitations.filter((reason) => {
    const genericLimit = ["attempt_history_incomplete", "pricing_rule_not_verified"].includes(reason);
    const repeatedEmptyState = canSync && !hasSamples && reason === "no_sample_records";
    return !genericLimit && !repeatedEmptyState;
  });
  let Icon = CircleAlert;
  let status = "reconciliation.onboarding.notReady";
  if (canSync) {
    Icon = hasSamples ? CheckCircle2 : Info;
    status = hasSamples ? "reconciliation.verified" : "reconciliation.onboarding.noSamples";
  }
  return (
    <div role="status" className="space-y-3 border-t pt-4">
      <p className="flex items-center gap-2 font-medium">
        <Icon aria-hidden className={canSync && hasSamples ? "size-4 text-primary" : "size-4 text-muted-foreground"} />
        {t(status, { count: capability.sample_count })}
      </p>
      {!!limitations.length && (
        <ul className="space-y-1 text-sm text-muted-foreground">
          {limitations.map((reason) => (
            <li key={reason}>{t(`reconciliation.reasons.${reason}`)}</li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span>{t("reconciliation.onboarding.reportedVersion")}</span>
        <span className="text-foreground">
          {capability.upstream_version || t("reconciliation.onboarding.versionUnavailable")}
        </span>
      </div>
      <details className="text-xs text-muted-foreground">
        <summary className="cursor-pointer">{t("reconciliation.workspace.connectionLimits")}</summary>
        <p className="mt-2 leading-relaxed">{t("reconciliation.onboarding.checkScope")}</p>
        {capability.upstream_version && capability.upstream_version_source && (
          <code className="mt-2 block">{capability.upstream_version_source}</code>
        )}
      </details>
    </div>
  );
}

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
          <Button disabled={busy} onClick={onVerify}>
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
            [
              "keys",
              source.upstream_key_ids.length
                ? source.upstream_key_ids.join(", ")
                : t("reconciliation.onboarding.allKeys"),
            ],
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
      {capability && <SourceVerification capability={capability} />}
    </section>
  );
}
