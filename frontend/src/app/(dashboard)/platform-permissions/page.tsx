"use client";
import { useState } from "react";
import { UsersRound, Route, Boxes, ArrowUpRight } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { useSessionIdentity, CAPABILITIES } from "@/app/(dashboard)/hooks/sessionIdentity/useSessionIdentity";
import { uiHref } from "@/utils/uiHref";
import useAuthorized from "@/app/(dashboard)/hooks/useAuthorized";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { ConsolePageHeader } from "@/components/console/ConsolePrimitives";
import { Button } from "@/components/ui/button";
import { MonthlySelect, MonthlyErrorNotice } from "@/components/monthly_forms/MonthlyControls";
import MonthlyRoles from "@/components/monthly_forms/MonthlyRoles";
import StudioPanel from "@/components/monthly_forms/StudioPanel";
import { canOpenPermissions } from "@/components/monthly_forms/quotaAccess";
import { useStudioText, covers } from "@/components/monthly_forms/studio";

/** 权限与审批入口。读取会话授权、组织和可见功能，返回角色、审批或模型页。
 * URL 只作初选。切换组织时卸载编辑器和选人上下文，禁止沿用上个组织的草稿。单个可见功能不重复显示页签。 */
export default function Permissions() {
  const { accessToken } = useAuthorized(),
    { s } = useStudioText();
  // 模型列表的可见范围来自组织授权，只有平台管理员才额外展示前往团队配置页的入口。
  const { data: session } = useSessionIdentity();
  const admin = session?.capabilities?.includes(CAPABILITIES.platformAdmin);
  const [orgId, setId] = useState(() =>
    typeof window === "undefined" ? "" : new URLSearchParams(window.location.search).get("organization_id") || "",
  );
  const [tab, setTab] = useState("");
  const context = useQuery({
    queryKey: ["monthly-context", accessToken],
    queryFn: () => monthlyAPI.context(accessToken!),
    enabled: !!accessToken,
    refetchInterval: 30000,
    retry: false,
  });
  const title = s("platform");
  const orgs = context.isError ? [] : context.data?.organizations.filter(canOpenPermissions) ?? [];
  const org = orgId ? orgs.find((o) => o.id === orgId) : orgs[0];
  const tabs = [
    ...(org?.can_manage_roles ? ["roles"] : []),
    ...(org && covers(org, "workflow.manage") ? ["flowLibrary"] : []),
    ...(!admin && org?.permissions.includes("model.read") ? ["catalog"] : []),
  ];
  const current = tabs.includes(tab) ? tab : tabs[0],
    show = current === "flowLibrary";
  const forms = useQuery({
    queryKey: ["monthly-forms", accessToken, org?.id, false],
    queryFn: () => monthlyAPI.forms(accessToken!, org!.id, false),
    enabled: !!accessToken && show,
    retry: false,
  });
  return (
    <main className="monthly-surface mx-auto w-full min-w-0 max-w-6xl space-y-5 px-3 py-4 sm:p-6">
      <ConsolePageHeader
        title={title}
        description={tabs.length === 1 ? s(current) : undefined}
        actions={
          org && (
            <label className="flex min-w-0 flex-wrap items-center gap-2 text-sm text-muted-foreground">
              {s("scopeOrg")}
              {orgs.length === 1 ? (
                <strong className="rounded-lg border bg-card px-3 py-2 font-medium text-foreground">{org.name}</strong>
              ) : (
                <MonthlySelect
                  aria-label={s("scopeOrg")}
                  className="w-56"
                  value={org.id}
                  onChange={(e) => {
                    setId(e.target.value);
                    setTab("");
                  }}
                >
                  {orgs.map((o) => (
                    <option value={o.id} key={o.id}>
                      {o.name}
                    </option>
                  ))}
                </MonthlySelect>
              )}
            </label>
          )
        }
      />
      <MonthlyErrorNotice error={context.error || forms.error} />
      {!org ? (
        <div className="space-y-3">
          <p role="status">{s(context.isPending ? "loading" : "denied")}</p>
          {orgs.length > 0 && (
            <Button
              variant="outline"
              onClick={() => {
                setId("");
                setTab("");
              }}
            >
              {s("chooseScope")}
            </Button>
          )}
          {context.isError && (
            <Button variant="outline" onClick={() => context.refetch()}>
              {s("refresh")}
            </Button>
          )}
        </div>
      ) : (
        accessToken && (
          <>
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              {tabs.length > 1 && (
                <div
                  role="group"
                  aria-label={title}
                  className="monthly-segment monthly-switcher max-w-full"
                  data-count={tabs.length}
                >
                  {tabs.map((k) => {
                    const Icon = { roles: UsersRound, flowLibrary: Route, catalog: Boxes }[k] ?? Boxes;
                    return (
                      <button key={k} type="button" onClick={() => setTab(k)} aria-pressed={current === k}>
                        <Icon aria-hidden className="hidden size-4 sm:inline-block" />
                        {s(k)}
                      </button>
                    );
                  })}
                </div>
              )}
              {current === "roles" && admin && (
                <a
                  className="ml-auto inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
                  href={uiHref("teams")}
                >
                  {s("teamSettings")}
                  <ArrowUpRight className="size-4" aria-hidden />
                </a>
              )}
            </div>
            <div className="monthly-enter min-w-0 space-y-5" key={current}>
              {current === "catalog" && <StudioPanel mode="catalog" key={org.id} org={org} accessToken={accessToken} />}
              {show && (
                <StudioPanel key={org.id} mode="flow" org={org} accessToken={accessToken} forms={forms.data?.forms} />
              )}
              {current === "roles" && org.can_manage_roles && (
                <MonthlyRoles key={org.id} organization={org} accessToken={accessToken} />
              )}
            </div>
          </>
        )
      )}
    </main>
  );
}
