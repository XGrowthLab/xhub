"use client";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CalendarRange, ArrowRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { SourceList } from "./MonthlyWallet";
import { MonthlySelect, MonthlyErrorNotice } from "./MonthlyControls";
import { quotaHref, useQuotaNavigation, type QuotaScope } from "./quotaAccess";
import { useStudioText, type Dispatch } from "./studio";
import { grantSource, Status, issueReason } from "./DispatchBoard";

type Membership = { team_id: string; organization_id?: string | null };

/** 成员详情仅列当前用户、当前团队并有该团队发放权限的记录。本人视角或仅有核对权都不能用于列出他人额度。 */
export function memberPlanRows(rows: Dispatch[], user: string, teams: string[]) {
  const ids = new Set(teams);
  return rows
    .filter((r) => r.linked && r.user === user && r.confirm && ids.has(r.team))
    .sort((a, b) => Date.parse(b.start) - Date.parse(a.start));
}

/** 根据当前查看者对该成员所在团队的授权决定能否查看方案。空名单时不请求其他组织的发放记录。 */
export function memberScopes(scopes: QuotaScope[], teams: Membership[]) {
  return scopes.filter(
    (org) =>
      (org.permissions.includes("cycle.confirm") || org.permissions.includes("cycle.read")) &&
      teams.some(
        (team) =>
          team.organization_id === org.id &&
          !!team.team_id &&
          org.grants?.some(
            (g) =>
              (g.action === "cycle.confirm" || g.action === "cycle.read") &&
              Array.isArray(g.team_ids) &&
              (!g.team_ids.length || g.team_ids.includes(team.team_id)),
          ),
      ),
  );
}

/** 成员预算下的只读方案摘要。仅点击后读取所选组织的服务端工作区，按当前成员和归属团队过滤。
 * user 或组织切换时清空旧数据。方案金额与已发状态分开，未选择不展示默认金额。错误时不使用缓存中的旧权限。 */
export function MemberPlans({ token, user, teams }: { token: string | null; user: string; teams: Membership[] }) {
  const { s, money, date } = useStudioText();
  const [open, toggle] = useState(false);
  const [id, select] = useState("");
  const scopes = memberScopes(useQuotaNavigation(token), teams);
  const org = id ? scopes.find((o) => o.id === id) : scopes[0];
  const query = useQuery({
    queryKey: ["member-plans", token, org?.id, user],
    enabled: !!token && !!org && open,
    queryFn: () => monthlyAPI.studio(token!, org!.id),
    retry: false,
    gcTime: 0,
    refetchInterval: 30000,
  });
  if (!scopes.length || !user) return null;
  // 一人可在不同组织有多个团队；组织级授权也仅限本组织，归属不完整时不能回退到所有可见团队。
  const relevant = teams.filter((team) => team.organization_id === org?.id).map((team) => team.team_id);
  const items = org && query.data ? memberPlanRows(query.data.rows, user, relevant) : [];
  return (
    <>
      <Button className="mt-3" size="sm" variant="outline" onClick={() => toggle(true)}>
        <CalendarRange />
        {s(org?.monthly_credits ? "credits.details" : "memberAllowances")}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(o) => {
          toggle(o);
          if (!o) select("");
        }}
      >
        <DialogContent className="monthly-surface max-h-[85dvh] overflow-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{s(org?.monthly_credits ? "credits.details" : "memberPlansTitle")}</DialogTitle>
            <DialogDescription className={org?.monthly_credits ? "sr-only" : ""}>
              {s(org?.monthly_credits ? "credits.assignedGrants" : "memberPlansHelp")}
            </DialogDescription>
          </DialogHeader>
          {scopes.length > 1 ? (
            <MonthlySelect aria-label={s("scopeOrg")} value={org?.id ?? ""} onChange={(e) => select(e.target.value)}>
              {scopes.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </MonthlySelect>
          ) : (
            <p className="font-medium">{org?.name}</p>
          )}
          {!org && <p role="alert">{s("denied")}</p>}
          {org && query.isError && (
            <>
              <MonthlyErrorNotice error={query.error} />
              <Button variant="outline" onClick={() => query.refetch()}>
                {s("refresh")}
              </Button>
            </>
          )}
          {org && query.isPending && <p role="status">{s("loading")}</p>}
          {org && query.isSuccess && query.data.wallet && (
            <SourceList
              personal
              lines={(query.data.wallet.records ?? []).filter(
                (line) => line.member === user && line.team && relevant.includes(line.team),
              )}
            />
          )}
          {org && query.isSuccess && !query.data.wallet && !items.length && (
            <p className="p-3 text-sm text-muted-foreground">{s("memberPlansNone")}</p>
          )}
          {org && query.isSuccess && !query.data.wallet && items.length > 0 && (
            <ul className="divide-y rounded-xl border">
              {items.map((r) => {
                const unanswered = r.source === "unfilled" && r.state === "collecting";
                return (
                  <li key={r.form} className="space-y-2 p-4 text-sm">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <strong className="break-all">{r.title}</strong>
                      <Status state={r.state} />
                    </div>
                    <p>
                      {r.team_name} · {s(grantSource(r))}{" "}
                      {!unanswered && r.option && (
                        <b className="ml-2">
                          {r.choice} {money(r.amount)}
                        </b>
                      )}
                    </p>
                    {!!r.detail && <p className="font-medium text-destructive">{s(issueReason(r.detail))}</p>}
                    <p className="text-muted-foreground">
                      {date(r.start)} — {date(r.end)}
                    </p>
                    <a
                      className="inline-flex items-center gap-2 font-medium text-primary hover:underline"
                      href={quotaHref("plans", org.id, r.form)}
                    >
                      {s("openResults")}
                      <ArrowRight aria-hidden className="size-4" />
                    </a>
                  </li>
                );
              })}
            </ul>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
