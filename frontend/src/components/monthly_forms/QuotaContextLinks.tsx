"use client";
import { ArrowUpRight, Layers3, ShieldCheck, Wallet } from "lucide-react";
import { useStudioText } from "./studio";
import { useT } from "@/i18n";
import {
  canOpenPermissions,
  canOpenPlans,
  canOpenPools,
  quotaHref,
  useQuotaNavigation,
  type QuotaScope,
} from "./quotaAccess";

type Context = { token: string | null; org?: string | null; team?: string; fromProject?: boolean };

/** 目录里的额度入口只接受当前组织和团队。未传团队表示组织或总览；团队无所属组织时不得跳到其他组织。 */
export function directoryQuotaLinks(scopes: QuotaScope[], org?: string | null, team?: string) {
  const within = org ? scopes.filter((o) => o.id === org) : scopes;
  if (team && !org) return { permissions: false, plans: false, pools: false };
  return {
    permissions: !!org && !team && within.some(canOpenPermissions),
    plans: !!org && !team && within.some(canOpenPlans),
    pools: within.some((o) => canOpenPools(o, team)),
  };
}

/** 在团队列表、团队详情、项目归属和组织概览内显示对应操作。按会话及具体授权读取，不授予修改项目、密钥或模型的能力。 */
export function QuotaContextLinks({ token, org, team, fromProject }: Context) {
  const t = useT();
  const scopes = useQuotaNavigation(token);
  const { plans, pools, permissions } = directoryQuotaLinks(scopes, org, team);
  if (!plans && !pools && !permissions) return null;
  const style =
    "inline-flex min-h-9 shrink-0 items-center gap-1.5 rounded-lg border bg-background px-3 py-1.5 text-sm font-medium transition-colors hover:bg-muted focus-visible:outline-primary";
  return (
    <div className={org ? "mt-3 flex flex-wrap items-center gap-2" : "flex flex-wrap gap-2"}>
      {plans && (
        <a className={style} href={quotaHref("plans", org)}>
          <Layers3 className="size-4 text-primary" aria-hidden />
          {t("monthlyForms.studio.planLibrary")}
          <ArrowUpRight className="size-3.5" aria-hidden />
        </a>
      )}
      {pools && (
        <a className={style} href={quotaHref("pools", org, team)}>
          <Wallet className="size-4 text-primary" aria-hidden />
          {t(fromProject ? "monthlyForms.studio.poolFromProject" : "monthlyForms.studio.pools")}
          <ArrowUpRight className="size-3.5" aria-hidden />
        </a>
      )}
      {permissions && (
        <a className={style} href={quotaHref("permissions", org)}>
          <ShieldCheck className="size-4 text-primary" aria-hidden />
          {t("monthlyForms.studio.platform")}
          <ArrowUpRight className="size-3.5" aria-hidden />
        </a>
      )}
      {fromProject && pools && (
        <p className="text-xs leading-5 text-muted-foreground">{t("monthlyForms.studio.independentBudget")}</p>
      )}
    </div>
  );
}

/** 组织内的团队编辑器只读展示当前实际预算和已选来源。输入团队、上限及访问令牌，
 * 返回只读文本及按团队授权的额度池链接；不由前端重新计算未生效方案，也不回传预算。 */
export function TeamLimitSummary({
  token,
  org,
  team,
  mode,
  limit,
}: Context & { mode?: string; limit?: number | null }) {
  const { s, money } = useStudioText();
  if (mode === "monthly")
    return (
      <section className="rounded-lg bg-muted/35 p-3 text-sm">
        <strong>{s("credits.monthly")}</strong>
        <QuotaContextLinks token={token} org={org} team={team} />
      </section>
    );
  const source = mode || (limit != null ? "cumulative" : "unset");
  return (
    <section className="rounded-lg bg-muted/35 p-3 text-sm">
      <strong className="tabular-nums">
        {s("currentTeamLimit", { n: limit == null ? s("noCeiling") : money(limit) })}
      </strong>
      <p className="mt-1 text-muted-foreground">
        {source === "unset" ? s("monthlyManaged") : s("ceilingFrom", { mode: s("mode_" + source) })}
      </p>
      <QuotaContextLinks token={token} org={org} team={team} />
    </section>
  );
}
