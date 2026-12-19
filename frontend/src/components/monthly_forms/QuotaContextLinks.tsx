"use client";
import { ArrowUpRight, Layers3, ShieldCheck, Wallet } from "lucide-react";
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
