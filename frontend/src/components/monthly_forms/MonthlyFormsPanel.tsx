"use client";

import { uiHref } from "@/utils/uiHref";
import { BundleShelf } from "./BundleShelf";
import type { Template } from "./studio";
import { PlanOptions } from "./TeamPlans";
import StudioPanel from "./StudioPanel";
import { LifecycleActions, AudiencePreview } from "./Lifecycle";
import BenefitPanel from "./BenefitPanel";
import { useCallback, useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Layers3,
  Wallet,
  Send,
  Building2,
  CalendarClock,
  ClipboardList,
  FolderOpen,
  Plus,
  ShieldCheck,
  TrendingUp,
} from "lucide-react";
import { useI18n } from "@/i18n";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { ConsolePageHeader } from "@/components/console/ConsolePrimitives";
import { Button } from "@/components/ui/button";
import { MonthlyEmptyState, MonthlyNavigation } from "./MonthlyLayout";
import { Tabs, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { MonthlyErrorNotice, MonthlySelect } from "./MonthlyControls";
import MonthlyFormEditor from "./MonthlyFormEditor";
import MonthlyResponse from "./MonthlyResponse";
import MonthlyEntries from "./MonthlyEntries";
import { MyFormPermissions } from "./OrganizationRoles";
import QuotaApprovalsPanel from "@/components/quota_approvals/QuotaApprovalsPanel";
import { quotaDeepLink } from "@/components/quota_approvals/state";
import ManualCycle from "@/components/budget_cycles/ManualCycle";
import BudgetCyclesPanel from "@/components/budget_cycles/BudgetCyclesPanel";
import { formatMonthlyDate, monthlyFormState } from "./formState";
import type { MonthlyForm, MonthlyOrganization } from "./types";

/** 为刚进入组织的用户选择首个任务。只读取后端授予的动作，不根据岗位名称扩大权限。
 * 显式点击和审批深链优先，组织管理员可从收集页开始，只有发放权限的专员直达周期。
 */
export function initialMonthlyTask(org?: MonthlyOrganization) {
  if (!org) return "mine";
  const permissions = org.permissions;
  if (!org.can_manage_roles && permissions.includes("quota.review")) return "approvals";
  if (permissions.some((p) => p.startsWith("entry.") || p.startsWith("form.") || p === "usage.export"))
    return "collection";
  if (permissions.includes("cycle.confirm")) return "grants";
  return "mine";
}

/** 从员工本人可见的已发布表单定位正在填写和当期申请的入口。按截止先后排序，保留手动选择，过期或作废表不可跳转。 */
export function employeeTasks(forms: MonthlyForm[], now: number) {
  const active = forms.filter((f) => f.studio && !f.voided && f.status === "published");
  const open = active
    .filter((f) => monthlyFormState(f, now) === "open")
    .sort((a, b) => Date.parse(a.closes_at) - Date.parse(b.closes_at) || Number(!!b.linked) - Number(!!a.linked));
  const period = active.find(
    (f) =>
      f.linked &&
      monthlyFormState(f, now) === "closed" &&
      Date.parse(f.period_start) <= now &&
      now < Date.parse(f.period_end),
  );
  return { open, period };
}

const formViews = ["mine", "collection"] as const;

/** 月度业务统一入口；参数为当前会话、本人编号和可选站内查询，返回填报、额度周期、提额审批和授权页签。
 * 顶部切换组织时重置页签和选择，二级导航由独立业务面板维护。
 * initialSearch 只定位组织/申请，不能授予读取或办理权限；路由按会话与查询变化重新挂载。
 * 组织和资源权限均由后台返回，查询键包含身份和组织防止串数据；所有写入由专用 API 执行，额度周期另行使用预算权限校验。 */
export default function MonthlyFormsPanel({
  accessToken,
  currentUserID,
  initialSearch,
}: {
  accessToken: string | null;
  currentUserID?: string | null;
  initialSearch?: string;
}) {
  const { t, locale } = useI18n();
  const [link] = useState(() =>
    quotaDeepLink(initialSearch ?? (typeof window === "undefined" ? "" : window.location.search)),
  );
  const [organizationID, setOrganizationID] = useState(link.organizationID);
  const [legacyOrg, setLegacyOrg] = useState(link.approvals ? link.organizationID : "");
  const [view, setView] = useState(link.approvals ? "approvals" : "");
  const [selection, setSelection] = useState<Record<string, string>>({});

  const [focus, setFocus] = useState<{ start: string; form: string; team: string }>();
  /** 按组织和页签记录所选表单，切回后仍须在已授权列表中命中。 */

  const [library, setLibrary] = useState(false);
  const [compose, openComposer] = useState<{ edit: boolean; blueprint?: Template; start?: string }>();
  const [ledger, setLedger] = useState(false);
  const [editor, setEditor] = useState<MonthlyForm | "new" | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(timer);
  }, []);
  const queryClient = useQueryClient();
  const context = useQuery({
    refetchInterval: 30000,
    queryKey: ["monthly-context", accessToken],
    queryFn: () => monthlyAPI.context(accessToken!),
    enabled: Boolean(accessToken),
    retry: false,
  });
  const organizations = context.data?.organizations ?? [];
  const organization = organizations.find((item) => item.id === organizationID) ?? organizations[0];
  const canCollect = Boolean(
    organization?.permissions.some(
      (action) =>
        action.startsWith("form.") ||
        action.startsWith("entry.") ||
        action === "usage.export" ||
        action === "cycle.confirm",
    ),
  );
  const canGrant = organization?.permissions.includes("cycle.confirm");
  const canPool = organization?.permissions.some((p) => p === "pool.request" || p === "pool.read");
  const canSchedule = organization?.can_manage_roles;
  const viewAllowed =
    (view !== "bundles" || organization?.permissions.includes("form.write")) &&
    (view !== "budget-cycles" || canSchedule) &&
    (!["grants", "records"].includes(view) || canGrant) &&
    (view !== "pools" || canPool) &&
    (view !== "roles" || organization?.can_manage_roles) &&
    (view !== "collection" || canCollect);
  const activeView = viewAllowed && view ? view : initialMonthlyTask(organization);
  const selectionKey = organization?.id + ":" + activeView;
  const selectedID = selection[selectionKey] ?? "";
  const setSelectedID = (id: string) => setSelection((prev) => ({ ...prev, [selectionKey]: id }));
  const canCreate = organization?.permissions.includes("form.write");
  let taskHint = "employeeTask";
  if (activeView === "approvals")
    taskHint = organization?.permissions.includes("quota.review") ? "reviewTask" : "requestTask";
  if (activeView === "bundles") taskHint = "bundleInfo";
  if (activeView === "budget-cycles") taskHint = "templateTask";
  if (activeView === "records") taskHint = "recordHelp";
  if (activeView === "grants") taskHint = "grantTask";
  if (activeView === "pools") taskHint = "poolTask";
  if (activeView === "collection") {
    taskHint = "readTask";
    if (canCreate) taskHint = "manageTask";
    else if (organization?.permissions.includes("entry.verify")) taskHint = "checkTask";
    else if (organization?.permissions.includes("entry.export") || organization?.permissions.includes("usage.export"))
      taskHint = "downloadTask";
  }
  const forms = useQuery({
    queryKey: ["monthly-forms", accessToken, organization?.id, activeView === "mine"],
    queryFn: () => monthlyAPI.forms(accessToken!, organization!.id, activeView === "mine"),
    enabled: Boolean(
      accessToken &&
        organization &&
        (activeView === "mine" || activeView === "collection" || (activeView === "grants" && canCollect)),
    ),
    retry: false,
  });
  const tasks = employeeTasks(activeView === "mine" ? forms.data?.forms ?? [] : [], now);
  const selected =
    forms.data?.forms.find((form) => form.id === selectedID) ?? tasks.open[0] ?? tasks.period ?? forms.data?.forms[0];
  const detail = useQuery({
    queryKey: ["monthly-detail", accessToken, selected?.id],
    queryFn: () => monthlyAPI.detail(accessToken!, selected!.id),
    enabled: Boolean(accessToken && selected && (activeView === "mine" || activeView === "collection")),
    retry: false,
  });
  const form = detail.data?.form.id === selected?.id ? detail.data?.form : undefined;
  // 提前截止可能使开始与结束落在同一分钟，只有这时才展开秒数。
  const briefWindow =
    !!form && Math.floor(Date.parse(form.opens_at) / 60000) === Math.floor(Date.parse(form.closes_at) / 60000);
  const permissions = detail.data?.permissions ?? [];
  const refetchDetail = detail.refetch;
  const refreshDetail = useCallback(() => {
    void refetchDetail();
    void queryClient.invalidateQueries({ queryKey: ["cycle-studio", accessToken, organization?.id] });
  }, [refetchDetail, queryClient, accessToken, organization?.id]);
  /** 状态变更完成后同时刷新列表和详情，避免撤表后仍显示过期操作。 */
  const refreshState = () => {
    setNotice("savedChange");
    void forms.refetch();
    refreshDetail();
  };
  const loadingContext = !accessToken || context.isPending;
  const loadingForm = forms.isPending || Boolean(selected && detail.isPending);

  /** 更换期次时清理上个资源的操作提示；参数为新表单 ID，无后台写入，详情由查询键自动刷新。 */
  const selectForm = (id: string) => {
    setSelectedID(id);
    setError(null);
    setNotice("");
  };

  /** 切换组织或视图前清理当前资源引用；参数为目标视图，避免另一组织的旧草稿或错误短暂出现在新页面。 */
  const changeView = (next: string) => {
    if (next !== "approvals") setLegacyOrg("");
    setView(next);
    openComposer(undefined);
    setLibrary(false);
    setLedger(false);
    setFocus(undefined);
    setEditor(null);
    setPublishing(false);
    setNotice("");
    setError(null);
  };

  /** 草稿保存完成后定位到该表单；参数为后台保存结果，重新查询列表，不把本地草稿当作发布成功。 */
  const saved = (savedForm: MonthlyForm) => {
    setEditor(null);
    setSelectedID(savedForm.id);
    setNotice("savedDraft");
    void forms.refetch();
    if (selected?.id === savedForm.id) void detail.refetch();
  };

  /** 发布当前草稿；无参数，提交已读修订号，成功后刷新参与者快照，失败保留确认窗和详细原因。 */
  const publish = async () => {
    if (!form || !accessToken) return;
    setBusy(true);
    setError(null);
    try {
      await monthlyAPI.publish(accessToken, form.id, form.revision);
      setPublishing(false);
      setNotice("published");
      await Promise.all([forms.refetch(), detail.refetch()]);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="monthly-surface mx-auto w-full min-w-0 max-w-7xl space-y-4 p-4 sm:p-6">
      <ConsolePageHeader
        title={t("monthlyForms.title")}
        description={organization ? t(`monthlyForms.studio.${taskHint}`) : t("monthlyForms.description")}
        actions={
          !loadingContext &&
          organization && (
            <label className="flex min-w-0 max-w-full items-center gap-2 text-sm font-medium">
              <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
                <Building2 aria-hidden className="size-4" />
                {t("monthlyForms.organization")}
              </span>
              {organizations.length === 1 ? (
                <strong className="rounded-lg border bg-card px-3 py-2 font-medium">{organization.name}</strong>
              ) : (
                <MonthlySelect
                  value={organization.id}
                  className="w-44 max-w-full truncate bg-card sm:w-52"
                  onChange={(event) => {
                    setOrganizationID(event.target.value);
                    changeView("");
                  }}
                >
                  {organizations.map((item) => (
                    <option value={item.id} key={item.id}>
                      {item.name}
                    </option>
                  ))}
                </MonthlySelect>
              )}
            </label>
          )
        }
      />
      <MonthlyErrorNotice error={context.error} />
      {context.isError && (
        <Button variant="outline" onClick={() => context.refetch()}>
          {t("monthlyForms.retry")}
        </Button>
      )}
      {loadingContext && (
        <p role="status" className="text-sm text-muted-foreground">
          {t("monthlyForms.loading")}
        </p>
      )}
      {!loadingContext && !context.isError && !organization && (
        <MonthlyEmptyState icon={Building2} title={t("monthlyForms.noOrganization")} />
      )}
      {!loadingContext && organization && (
        <>
          {(organization.can_manage_roles ||
            organization.permissions.includes("workflow.manage") ||
            organization.permissions.includes("model.read")) && (
            <div className="flex justify-end">
              <a
                className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
                href={uiHref("platform-permissions") + "?organization_id=" + encodeURIComponent(organization.id)}
              >
                <ShieldCheck size={16} />
                {t("monthlyForms.studio.platform")}
              </a>
            </div>
          )}
          <Tabs className="min-w-0 gap-5" value={activeView} onValueChange={(next) => changeView(String(next))}>
            <MonthlyNavigation primary label={t("monthlyForms.title")}>
              <TabsTrigger value="mine">
                <ClipboardList aria-hidden />
                {t("monthlyForms.mine")}
              </TabsTrigger>
              {canCreate && (
                <TabsTrigger value="bundles">
                  <Layers3 aria-hidden />
                  {t("monthlyForms.studio.planLibrary")}
                </TabsTrigger>
              )}
              {canCollect && (
                <TabsTrigger value="collection">
                  <FolderOpen aria-hidden />
                  {t("monthlyForms.collection")}
                </TabsTrigger>
              )}
              {canSchedule && (
                <TabsTrigger value="budget-cycles">
                  <CalendarClock aria-hidden />
                  {t("monthlyForms.studio.calendar")}
                </TabsTrigger>
              )}
              {canGrant && (
                <TabsTrigger value="grants">
                  <Send aria-hidden />
                  {t("monthlyForms.studio.issueTab")}
                </TabsTrigger>
              )}
              {canGrant && (
                <TabsTrigger value="records">
                  <ClipboardList aria-hidden />
                  {t("monthlyForms.studio.issueLog")}
                </TabsTrigger>
              )}
              {canPool && (
                <TabsTrigger value="pools">
                  <Wallet aria-hidden />
                  {t("monthlyForms.studio.pools")}
                </TabsTrigger>
              )}
              <TabsTrigger value="approvals">
                <TrendingUp aria-hidden />
                {t("monthlyForms.studio.requests")}
              </TabsTrigger>
            </MonthlyNavigation>
            {formViews
              .filter((tab) => tab === "mine" || canCollect)
              .map((tab) => (
                <TabsContent key={tab} value={tab} className="monthly-form-pane min-w-0 space-y-4">
                  <div className="flex flex-wrap items-end gap-3 empty:hidden">
                    {tab === "collection" && canCreate && (!selected || selected.status === "draft") && (
                      <p
                        className={`text-sm leading-6 text-muted-foreground ${selected ? "order-last basis-full" : "max-w-2xl flex-1 basis-64 self-center"}`}
                      >
                        {t("monthlyForms.manualHint")}
                      </p>
                    )}
                    {(forms.data?.forms.length ?? 0) > 0 && (
                      <label className="mr-auto grid min-w-0 w-full max-w-lg gap-2 text-sm font-medium md:flex-1">
                        {t("monthlyForms.selectForm")}
                        <MonthlySelect value={selected?.id ?? ""} onChange={(event) => selectForm(event.target.value)}>
                          {forms.data!.forms.map((item) => (
                            <option key={item.id} value={item.id}>
                              {item.month} · {item.title}
                              {item.studio && (
                                <>
                                  {" "}
                                  · {t(`monthlyForms.status.${monthlyFormState(item, now)}`)}
                                  {item.team_ids.length === 1 && (
                                    <> · {organization.teams?.find((team) => team.id === item.team_ids[0])?.name}</>
                                  )}
                                </>
                              )}
                            </option>
                          ))}
                        </MonthlySelect>
                      </label>
                    )}
                    {tab === "collection" && organization.permissions.includes("form.write") && (
                      <Button onClick={() => setEditor("new")}>
                        <Plus aria-hidden className="size-4" />
                        {t("monthlyForms.newForm")}
                      </Button>
                    )}
                  </div>

                  {tab === "mine" && tasks.period && tasks.open.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        variant={selected?.id === tasks.period.id ? "default" : "outline"}
                        onClick={() => selectForm(tasks.period!.id)}
                      >
                        {t("monthlyForms.studio.currentAction")}
                      </Button>
                      {tasks.open.map((item) => (
                        <Button
                          key={item.id}
                          size="sm"
                          variant={selected?.id === item.id ? "default" : "outline"}
                          className="h-auto max-w-full whitespace-normal text-left [overflow-wrap:anywhere]"
                          onClick={() => selectForm(item.id)}
                        >
                          {t("monthlyForms.studio.openAction", { title: item.title })}
                        </Button>
                      ))}
                    </div>
                  )}
                  <MonthlyErrorNotice error={forms.error || detail.error || (!publishing ? error : null)} />
                  {(forms.isError || detail.isError) && (
                    <Button
                      variant="outline"
                      onClick={() => {
                        void forms.refetch();
                        if (selected) void detail.refetch();
                      }}
                    >
                      {t("monthlyForms.retry")}
                    </Button>
                  )}
                  {notice && (
                    <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">
                      {t(`monthlyForms.${notice}`)}
                    </p>
                  )}
                  {loadingForm && (
                    <p role="status" className="text-sm text-muted-foreground">
                      {t("monthlyForms.loading")}
                    </p>
                  )}
                  {!loadingForm && !forms.isError && !selected && (
                    <MonthlyEmptyState
                      icon={tab === "mine" ? ClipboardList : FolderOpen}
                      title={t(tab === "mine" ? "monthlyForms.emptyMine" : "monthlyForms.empty")}
                    />
                  )}
                  {!loadingForm &&
                    selected &&
                    form &&
                    accessToken &&
                    (tab === "mine" ? (
                      <>
                        {form.studio && monthlyFormState(form, now) === "closed" && (
                          <StudioPanel
                            key={"result-" + form.id}
                            mode="mine"
                            org={organization}
                            form={form}
                            user={detail.data?.my_entry?.user_id}
                            accessToken={accessToken}
                          />
                        )}
                        {form.linked && (
                          <div className="flex justify-end">
                            <Button size="sm" variant="ghost" onClick={() => setLedger(true)}>
                              <Wallet aria-hidden />
                              {t("monthlyForms.studio.ledger")}
                            </Button>
                          </div>
                        )}
                        <MonthlyResponse
                          key={"entry-" + form.id}
                          form={form}
                          entry={detail.data!.my_entry}
                          accessToken={accessToken}
                          onRefresh={refreshDetail}
                        />
                        {!form.studio && form.linked && !form.voided && detail.data?.my_entry && (
                          <BenefitPanel
                            key={"my-" + form.id}
                            form={form}
                            accessToken={accessToken}
                            mine
                            currentUserID={detail.data.my_entry.user_id}
                          />
                        )}
                      </>
                    ) : (
                      <>
                        <section
                          key={"intro-" + form.id}
                          className="space-y-3 rounded-2xl border bg-card p-4 shadow-sm sm:p-5"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div>
                              <h2 className="text-lg font-semibold">{form.title}</h2>
                              <p className="mt-1 text-sm text-muted-foreground">
                                {form.month} · {t(`monthlyForms.status.${monthlyFormState(form, now)}`)}
                              </p>
                            </div>
                            <div className="flex flex-wrap gap-2">
                              {form.status === "draft" &&
                                (!form.template_id || permissions.includes("cycle.confirm")) &&
                                permissions.includes("form.write") && (
                                  <Button variant="outline" onClick={() => setEditor(form)}>
                                    {t("monthlyForms.editForm")}
                                  </Button>
                                )}
                              {form.status === "draft" && permissions.includes("form.publish") && (
                                <Button
                                  onClick={() => {
                                    setPublishing(true);
                                    setError(null);
                                  }}
                                >
                                  {t("monthlyForms.publish")}
                                </Button>
                              )}
                            </div>
                          </div>
                          {form.description && (
                            <p className="whitespace-pre-wrap text-sm text-muted-foreground">{form.description}</p>
                          )}
                          {form.audience_limited && (
                            <p className="text-sm text-muted-foreground">{t("monthlyForms.audienceLimited")}</p>
                          )}
                          {form.studio ? (
                            <dl className="flex flex-wrap gap-x-10 gap-y-2 text-sm">
                              <div>
                                <dt className="text-xs text-muted-foreground">
                                  {t("monthlyForms.studio.collectTime")}
                                </dt>
                                <dd className="mt-1 tabular-nums">
                                  {formatMonthlyDate(form.opens_at, locale, "Asia/Shanghai", briefWindow)} —{" "}
                                  {formatMonthlyDate(form.closes_at, locale, "Asia/Shanghai", briefWindow)}
                                </dd>
                              </div>
                              {form.linked ? (
                                <div>
                                  <dt className="text-xs text-muted-foreground">{t("monthlyForms.studio.planTime")}</dt>
                                  <dd className="mt-1 tabular-nums">
                                    {formatMonthlyDate(form.period_start, locale, "Asia/Shanghai")} —{" "}
                                    {formatMonthlyDate(form.period_end, locale, "Asia/Shanghai")}
                                  </dd>
                                </div>
                              ) : (
                                <div>
                                  <dt className="text-xs text-muted-foreground">
                                    {t("monthlyForms.studio.standalone")}
                                  </dt>
                                  <dd className="mt-1">{t("monthlyForms.studio.noGrant")}</dd>
                                </div>
                              )}
                            </dl>
                          ) : (
                            <dl className="grid gap-3 text-sm sm:grid-cols-2">
                              <div>
                                <dt className="text-muted-foreground">
                                  {t(form.studio && !form.linked ? "monthlyForms.opensAt" : "monthlyForms.period")}
                                </dt>
                                <dd className="mt-1">
                                  {form.studio && !form.linked ? (
                                    formatMonthlyDate(form.opens_at, locale, "Asia/Shanghai")
                                  ) : (
                                    <>
                                      {formatMonthlyDate(form.period_start, locale, "Asia/Shanghai")} —{" "}
                                      {formatMonthlyDate(form.period_end, locale, "Asia/Shanghai")}
                                    </>
                                  )}
                                </dd>
                              </div>
                              <div>
                                <dt className="text-muted-foreground">{t("monthlyForms.deadline")}</dt>
                                <dd className="mt-1">
                                  {formatMonthlyDate(form.closes_at, locale, "Asia/Shanghai")} ·{" "}
                                  {t("monthlyForms.studio.zone")}
                                </dd>
                              </div>
                            </dl>
                          )}
                          <PlanOptions options={form.options} defaultID={form.default_option_id} />
                          {form.status === "published" &&
                            permissions.includes("form.publish") &&
                            (!form.linked || organization.can_manage_roles) && (
                              <LifecycleActions
                                key={"actions-" + form.id}
                                form={form}
                                now={now}
                                accessToken={accessToken}
                                refresh={refreshState}
                              />
                            )}
                        </section>
                        {form.studio && (
                          <StudioPanel
                            key={"roster-" + form.id}
                            mode="collection"
                            reviewTeam={
                              canPool
                                ? (team) => {
                                    changeView("pools");
                                    setFocus({ form: form.id, start: form.period_start, team });
                                  }
                                : undefined
                            }
                            permissions={permissions}
                            closed={monthlyFormState(form, now) === "closed"}
                            go={
                              form.linked && permissions.includes("cycle.confirm")
                                ? (team) => {
                                    changeView("grants");
                                    setFocus({ form: form.id, team, start: form.period_start });
                                  }
                                : undefined
                            }
                            org={organization}
                            form={form}
                            accessToken={accessToken}
                          />
                        )}
                        {!form.studio &&
                          form.linked &&
                          form.status === "published" &&
                          !form.voided &&
                          organization.can_manage_roles && (
                            <BenefitPanel key={"benefit-" + form.id} accessToken={accessToken} form={form} />
                          )}
                        {!form.studio && form.status === "published" && !form.voided && (
                          <MonthlyEntries
                            key={"entries-" + form.id}
                            form={form}
                            permissions={permissions}
                            accessToken={accessToken}
                          />
                        )}
                      </>
                    ))}
                  {tab === "mine" && <MyFormPermissions organization={organization} />}
                </TabsContent>
              ))}
            {accessToken && (
              <>
                {canCreate && (
                  <TabsContent value="bundles" className="min-w-0 space-y-4">
                    <BundleShelf
                      key={organization.id}
                      token={accessToken}
                      org={organization}
                      options={canGrant ? () => setLibrary(true) : undefined}
                      compose={(blueprint) => openComposer({ edit: true, blueprint })}
                      use={(blueprint) => {
                        changeView("collection");
                        openComposer({ edit: false, blueprint });
                      }}
                    />
                    {notice === "bundleSaved" && (
                      <p className="text-emerald-700 dark:text-emerald-300 text-sm" role="status">
                        {t("monthlyForms.studio.bundleSaved")}
                      </p>
                    )}
                  </TabsContent>
                )}
                <TabsContent value="approvals" className="min-w-0 space-y-4">
                  {legacyOrg !== organization.id ? (
                    <>
                      <StudioPanel
                        key={organization.id}
                        mode="approvals"
                        org={organization}
                        accessToken={accessToken}
                      />
                    </>
                  ) : (
                    <>
                      <Button variant="outline" size="sm" onClick={() => setLegacyOrg("")}>
                        ← {t("monthlyForms.studio.backInbox")}
                      </Button>
                      <QuotaApprovalsPanel
                        key={`${accessToken}:${organization.id}`}
                        accessToken={accessToken}
                        organizationID={organization.id}
                        initialRequestID={link.organizationID === organization.id ? link.requestID : ""}
                      />
                    </>
                  )}
                </TabsContent>
                {canSchedule && (
                  <TabsContent value="budget-cycles" className="min-w-0">
                    <ManualCycle
                      key={organization.id}
                      accessToken={accessToken}
                      org={organization.id}
                      onCollect={(start) => {
                        changeView("bundles");
                        openComposer({ edit: true, start });
                      }}
                    />
                  </TabsContent>
                )}
                {(["grants", "records", "pools"] as const)
                  .filter((task) => (task === "pools" ? canPool : canGrant))
                  .map((task) => (
                    <TabsContent key={task} value={task} className="min-w-0 space-y-4">
                      {activeView === task && (
                        <StudioPanel
                          key={organization.id}
                          mode={task}
                          org={organization}
                          accessToken={accessToken}
                          forms={forms.data?.forms ?? []}
                          focus={focus}
                          openLedger={() => setLedger(true)}
                          openPool={canPool ? () => changeView("pools") : undefined}
                        />
                      )}
                    </TabsContent>
                  ))}
                <Dialog open={library && !!canGrant} onOpenChange={setLibrary}>
                  <DialogContent className="max-h-[88dvh] overflow-y-auto sm:max-w-4xl">
                    <DialogHeader>
                      <DialogTitle>{t("monthlyForms.studio.optionSet")}</DialogTitle>
                      <DialogDescription>{t("monthlyForms.studio.libraryHelp")}</DialogDescription>
                    </DialogHeader>
                    {library && (
                      <StudioPanel key={organization.id} mode="plans" org={organization} accessToken={accessToken} />
                    )}
                  </DialogContent>
                </Dialog>
                <Dialog open={ledger} onOpenChange={setLedger}>
                  <DialogContent className="max-h-[88dvh] overflow-y-auto sm:max-w-6xl">
                    <DialogHeader>
                      <DialogTitle>{t("monthlyForms.studio.ledger")}</DialogTitle>
                      <DialogDescription>{t("monthlyForms.studio.ledgerHelp")}</DialogDescription>
                    </DialogHeader>
                    {ledger && (
                      <BudgetCyclesPanel
                        key={organization.id}
                        organizationID={organization.id}
                        currentUserID={currentUserID}
                        task="overview"
                        accessToken={accessToken}
                        teamNames={organization.teams}
                        canExport={organization.permissions.includes("usage.export")}
                      />
                    )}
                  </DialogContent>
                </Dialog>
              </>
            )}
          </Tabs>
          {compose && accessToken && canCreate && (
            <MonthlyFormEditor
              organization={organization}
              accessToken={accessToken}
              blueprint={compose.blueprint}
              initialStart={compose.start}
              onSaved={(f) => {
                openComposer(undefined);
                saved(f);
              }}
              onClose={() => openComposer(undefined)}
              saveBlueprint={
                compose.edit
                  ? async () => {
                      await queryClient.invalidateQueries({ queryKey: ["cycle-studio", accessToken, organization.id] });
                      openComposer(undefined);
                      setNotice("bundleSaved");
                    }
                  : undefined
              }
            />
          )}
          {editor && accessToken && (
            <MonthlyFormEditor
              organization={organization}
              form={editor === "new" ? undefined : editor}
              accessToken={accessToken}
              onClose={() => setEditor(null)}
              onSaved={saved}
            />
          )}
          {publishing && form && (
            <Dialog
              open
              onOpenChange={(open) => {
                if (!busy) setPublishing(open);
              }}
            >
              <DialogContent className="max-h-[90vh] overflow-auto">
                <DialogHeader>
                  <DialogTitle>{t("monthlyForms.publishTitle")}</DialogTitle>
                  <DialogDescription>{t("monthlyForms.publishHint")}</DialogDescription>
                </DialogHeader>
                <AudiencePreview organization={organization} form={form} />
                <MonthlyErrorNotice error={error} />
                <DialogFooter>
                  <Button variant="outline" disabled={busy} onClick={() => setPublishing(false)}>
                    {t("monthlyForms.cancel")}
                  </Button>
                  <Button disabled={busy || Boolean(form.clashes?.length)} onClick={publish}>
                    {t(busy ? "monthlyForms.pending" : "monthlyForms.publish")}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          )}
        </>
      )}
    </div>
  );
}
