"use client";
import { useQuery } from "@tanstack/react-query";
import { ShieldCheck } from "lucide-react";
import { useT } from "@/i18n";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { MonthlyErrorNotice } from "./MonthlyControls";
import MonthlyRoles from "./MonthlyRoles";
import type { MonthlyOrganization } from "./types";

/** 在我的填报页只读展示本人业务权限。逐动作合并授权团队，不将已失效、缺失的范围推断成组织级权限。 */
export function MyFormPermissions({ organization }: { organization: MonthlyOrganization }) {
  const t = useT();
  if (organization.can_manage_roles) return null;
  return (
    <details className="rounded-xl border bg-card px-4 py-3 text-sm">
      <summary className="cursor-pointer font-medium">
        <ShieldCheck aria-hidden className="mx-1 inline size-4 text-primary" />
        {t("monthlyForms.ownAccess")}
      </summary>
      <p className="mt-2 text-muted-foreground">{t("monthlyForms.ownHelp")}</p>
      {!!organization.permissions.length && (
        <dl className="mt-3 divide-y border-t">
          {organization.permissions.map((action) => {
            const grants = organization.grants?.filter((g) => g.action === action) ?? [];
            const scope = new Set(grants.flatMap((g) => g.team_ids ?? []));
            const labels = organization.teams.filter((team) => scope.has(team.id)).map((team) => team.name);
            return (
              <div key={action} className="flex flex-wrap justify-between gap-x-5 gap-y-1 py-2">
                <dt>{t("monthlyForms.permission." + action.replace(".", "_"))}</dt>
                <dd className="break-words text-muted-foreground">
                  {grants.some((g) => g.team_ids?.length === 0)
                    ? t("monthlyForms.allTeams")
                    : labels.join(" · ") || t("monthlyForms.ownScope")}
                </dd>
              </div>
            );
          })}
        </dl>
      )}
    </details>
  );
}

/** 组织详情与原业务页签共用的授权入口。按会话和组织精确取回权限，撤权或无匹配时不展示其他组织的数据。
 * 只渲染月度业务的角色与范围；写入由原角色编辑器和后台权限校验完成。 */
export default function OrganizationRoles({
  organizationId,
  accessToken,
}: {
  organizationId: string;
  accessToken: string;
}) {
  const t = useT();
  const ctx = useQuery({
    queryKey: ["monthly-context", accessToken],
    queryFn: () => monthlyAPI.context(accessToken),
    retry: false,
  });
  const org = ctx.data?.organizations.find((x) => x.id === organizationId && x.can_manage_roles);
  if (ctx.isError) return <MonthlyErrorNotice error={ctx.error} />;
  if (!org) return <p role="status">{t(ctx.isPending ? "monthlyForms.loading" : "monthlyForms.accessDenied")}</p>;
  return (
    <section className="space-y-4">
      <header className="flex items-start gap-3 rounded-xl border bg-card p-4">
        <ShieldCheck aria-hidden className="size-9 shrink-0 rounded-lg bg-primary/10 p-2 text-primary" />
        <div className="space-y-1">
          <h2 className="font-semibold">
            {org.name} · {t("monthlyForms.title")}
          </h2>
          <p className="text-sm text-muted-foreground">{t("monthlyForms.accessHelp")}</p>
        </div>
      </header>
      <MonthlyRoles organization={org} accessToken={accessToken} />
    </section>
  );
}
