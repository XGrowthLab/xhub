"use client";
import { ShieldCheck } from "lucide-react";
import { useT } from "@/i18n";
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
                <dt>{t("monthlyForms.permission." + action.replace(/\./g, "_"))}</dt>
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
