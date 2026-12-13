"use client";
import { useState } from "react";
import { useQuery, useInfiniteQuery } from "@tanstack/react-query";
import { ArrowUpRight, Inbox, RefreshCw } from "lucide-react";
import { useI18n } from "@/i18n";
import { quotaApprovalAPI } from "@/lib/http/quotaApprovals";
import { Button } from "@/components/ui/button";
import { MonthlyEmptyState, MonthlyNavigation } from "@/components/monthly_forms/MonthlyLayout";
import { Tabs, TabsContent, TabsTrigger } from "@/components/ui/tabs";
import { QuotaError, QuotaStatusBadge, quotaTime } from "./Shared";
import QuotaRequestForm from "./RequestForm";
import QuotaRequestDetail from "./RequestDetail";
import QuotaPolicyEditor from "./PolicyEditor";
import QuotaDelegations from "./Delegations";
import type { QuotaRequest } from "./types";

const requestViews = ["mine", "inbox", "managed"] as const;

/** 提额入口按照当前会话和组织独立缓存；请求列表、待办、规则和代理互不借权，所有写操作仍须后台重验。
 * 结果导航统一呈现授权页签和刷新操作，读取失败时仍可显式重试。initialRequestID 仅为站内消息定位，详情API会实时授权；组织/会话切换由父级key卸载全部草稿。 */
export default function QuotaApprovalsPanel({
  accessToken,
  organizationID,
  initialRequestID = "",
}: {
  accessToken: string;
  organizationID: string;
  initialRequestID?: string;
}) {
  const { t, locale } = useI18n();
  const [tab, setTab] = useState("mine"),
    [requestID, setRequestID] = useState(initialRequestID),
    [creating, setCreating] = useState(false);
  const context = useQuery({
    queryKey: ["quota-context", accessToken, organizationID],
    queryFn: () => quotaApprovalAPI.context(accessToken, organizationID),
    retry: false,
  });
  const info = context.isError ? undefined : context.data;
  const allowed =
    (tab !== "settings" || info?.can_configure) &&
    (tab !== "delegations" || info?.can_delegate) &&
    (tab !== "managed" || info?.can_reassign);
  const view = allowed ? tab : "mine";
  const listView = view === "inbox" || view === "managed" ? view : "mine";
  const list = useInfiniteQuery({
    queryKey: ["quota-requests", accessToken, organizationID, listView],
    queryFn: ({ pageParam }) => quotaApprovalAPI.list(accessToken, organizationID, listView, pageParam),
    initialPageParam: "",
    getNextPageParam: (last) => last.next_cursor || undefined,
    enabled: Boolean(info && ["mine", "inbox", "managed"].includes(view)),
    retry: false,
  });
  const requests = list.isError ? [] : list.data?.pages.flatMap((page) => page.requests) ?? [];
  const period = info?.periods[0];
  let unavailable = "";
  if (!info?.enabled) unavailable = "disabled";
  else if (!period) unavailable = "noPeriod";
  else if (!info.can_request) unavailable = "requestPermission";
  /** 刷新当前资源；由保存或显式刷新调用，不自动重试申请或预算执行命令。 */
  const refresh = () => {
    void context.refetch();
    void list.refetch();
    window.dispatchEvent(new Event("xhub-notifications-changed"));
  };
  /** 提交成功后打开服务端申请并刷新列表；仅记录实际返回资源，不猜测审批或额度已生效。 */
  const created = (request: QuotaRequest) => {
    setCreating(false);
    setRequestID(request.id);
    setTab("mine");
    refresh();
  };
  const money = new Intl.NumberFormat(locale, { style: "currency", currency: "USD" });
  return (
    <div className="min-w-0 space-y-4">
      {context.isError && (
        <Button variant="outline" size="sm" onClick={() => void context.refetch()}>
          <RefreshCw aria-hidden />
          {t("quotaApprovals.refresh")}
        </Button>
      )}
      <QuotaError error={context.error} />
      {context.isPending && <p role="status">{t("quotaApprovals.loading")}</p>}
      {info && (
        <>
          <Tabs className="min-w-0 gap-4" value={view} onValueChange={(value) => setTab(String(value))}>
            <MonthlyNavigation
              label={t("quotaApprovals.title")}
              actions={
                <Button variant="outline" size="sm" onClick={refresh} aria-busy={context.isFetching || list.isFetching}>
                  <RefreshCw
                    aria-hidden
                    className={context.isFetching || list.isFetching ? "motion-safe:animate-spin" : ""}
                  />
                  {t("quotaApprovals.refresh")}
                </Button>
              }
            >
              <TabsTrigger value="mine">{t("quotaApprovals.mine")}</TabsTrigger>
              <TabsTrigger value="inbox">{t("quotaApprovals.inbox")}</TabsTrigger>
              {info.can_reassign && <TabsTrigger value="managed">{t("quotaApprovals.managed")}</TabsTrigger>}
              {info.can_configure && <TabsTrigger value="settings">{t("quotaApprovals.settings")}</TabsTrigger>}
              {info.can_delegate && <TabsTrigger value="delegations">{t("quotaApprovals.delegations")}</TabsTrigger>}
            </MonthlyNavigation>
            {requestViews
              .filter((item) => item !== "managed" || info.can_reassign)
              .map((item) => (
                <TabsContent key={item} value={item} className="space-y-4">
                  {item === "mine" && (
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card p-4">
                      <div className="text-sm">
                        {unavailable ? (
                          <p className="leading-6 text-muted-foreground">
                            {t(`quotaApprovals.${unavailable}`)}
                            {unavailable === "noPeriod" && info.starts_at && (
                              <span className="mt-1 block text-xs">
                                {t("budgetCycles.launch.firstAt", {
                                  date: quotaTime(info.starts_at, locale, info.starts_at),
                                })}
                              </span>
                            )}
                          </p>
                        ) : (
                          <>
                            <p className="font-medium">
                              {t("quotaApprovals.currentBudget")}{" "}
                              <strong className="ml-1 tabular-nums">{money.format(period!.total_budget)}</strong>
                            </p>
                            <p className="mt-1 text-muted-foreground">{t("quotaApprovals.requestHint")}</p>
                          </>
                        )}
                      </div>
                      {info.can_request && period && (
                        <Button onClick={() => setCreating(true)}>
                          <ArrowUpRight aria-hidden className="size-4" />
                          {t("quotaApprovals.newRequest")}
                        </Button>
                      )}
                    </div>
                  )}
                  <QuotaError error={list.error} />
                  {list.isPending && <p role="status">{t("quotaApprovals.loading")}</p>}
                  {list.isError && (
                    <Button variant="outline" onClick={() => void list.refetch()}>
                      {t("quotaApprovals.refresh")}
                    </Button>
                  )}
                  {!list.isError && list.data && requests.length === 0 && (
                    <MonthlyEmptyState
                      icon={Inbox}
                      title={t(item === "inbox" ? "quotaApprovals.emptyInbox" : "quotaApprovals.empty")}
                      description={item === "mine" && !unavailable ? t("quotaApprovals.description") : undefined}
                    />
                  )}
                  <div className="grid gap-3 empty:hidden">
                    {requests.map((request) => (
                      <article key={request.id} className="space-y-3 rounded-xl border bg-card p-5">
                        <div className="flex flex-wrap justify-between gap-3">
                          <div className="min-w-0">
                            <h3 className="font-medium">
                              {request.name || request.email || t("quotaApprovals.unknownPerson")}
                            </h3>
                            <p className="mt-1 text-xs text-muted-foreground">
                              {request.email} · {request.team_name || t("quotaApprovals.unknownTeam")}
                            </p>
                          </div>
                          <QuotaStatusBadge status={request.status} />
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div>
                            <p className="text-lg font-semibold tabular-nums">
                              {money.format(request.original_budget)} → {money.format(request.target_budget)}
                            </p>
                            <p className="mt-1 text-xs text-muted-foreground">
                              {quotaTime(request.created_at, locale, t("quotaApprovals.unknownTime"))}
                            </p>
                          </div>
                          <Button variant="outline" size="sm" onClick={() => setRequestID(request.id)}>
                            {t("quotaApprovals.details")}
                          </Button>
                        </div>
                        <p className="line-clamp-2 break-words text-sm text-muted-foreground">{request.reason}</p>
                      </article>
                    ))}
                  </div>
                  {list.hasNextPage && (
                    <Button
                      variant="outline"
                      disabled={list.isFetchingNextPage}
                      onClick={() => void list.fetchNextPage()}
                    >
                      {t("quotaApprovals.loadMore")}
                    </Button>
                  )}
                </TabsContent>
              ))}
            {info.can_configure && (
              <TabsContent value="settings" className="min-w-0">
                <QuotaPolicyEditor
                  key={organizationID}
                  context={info}
                  accessToken={accessToken}
                  organizationID={organizationID}
                  onSaved={() => void context.refetch()}
                />
              </TabsContent>
            )}
            {info.can_delegate && (
              <TabsContent value="delegations" className="min-w-0">
                <QuotaDelegations context={info} accessToken={accessToken} organizationID={organizationID} />
              </TabsContent>
            )}
          </Tabs>
          {creating && period && (
            <QuotaRequestForm
              period={period}
              accessToken={accessToken}
              organizationID={organizationID}
              onClose={() => setCreating(false)}
              onSaved={created}
            />
          )}
          {requestID && (
            <QuotaRequestDetail
              key={requestID}
              requestID={requestID}
              context={info}
              accessToken={accessToken}
              organizationID={organizationID}
              onClose={() => setRequestID("")}
              onChanged={refresh}
            />
          )}
        </>
      )}
    </div>
  );
}
