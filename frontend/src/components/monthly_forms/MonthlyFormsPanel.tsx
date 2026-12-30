"use client";
import { Building2, ClipboardList, ShieldAlert } from "lucide-react";
import { useCallback, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useT } from "@/i18n";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { ConsolePageHeader } from "@/components/console/ConsolePrimitives";
import { Button } from "@/components/ui/button";
import QuotaApprovalsPanel from "@/components/quota_approvals/QuotaApprovalsPanel";
import { quotaDeepLink } from "@/components/quota_approvals/state";
import { MonthlyErrorNotice, MonthlySelect } from "./MonthlyControls";
import { SubmissionTasks } from "./SubmissionTasks";
import { MonthlyEmptyState } from "./MonthlyLayout";
import { MyFormPermissions } from "./OrganizationRoles";
import { usePlanTime } from "./usePlanTime";
import { monthlyFormState } from "./formState";
import StudioPanel from "./StudioPanel";
import MonthlyResponse from "./MonthlyResponse";
import BenefitPanel from "./BenefitPanel";
import { availableScopes, canOpenPlans, hasReviewAccess, quotaHref, type QuotaArea } from "./quotaAccess";
import { PlanWorkspace, AllowanceLedger } from "./PlanWorkspace";
import type { MonthlyForm, MonthlyOrganization } from "./types";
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

/** 个人填报入口。只读取本人的参与列表；优先显示即将截止的任务，允许切换任意一期和复查当前额度。
 * 仅有一份有效任务时直接显示答卷，保留已关联方案的额度明细。会话或组织变化会卸载本组件。
 * 无权书签仍提示不可用并提供切换入口，禁止静默跳转至其他任务。 */
function MySubmissions({
  org,
  token,
  user,
  initialForm,
  locate,
}: {
  org: MonthlyOrganization;
  token: string;
  user?: string | null;
  initialForm: string;
  locate?: (org: string, form?: string) => void;
}) {
  const t = useT(),
    client = useQueryClient();
  const [localChoice, setChoice] = useState(initialForm);
  const choice = locate ? initialForm : localChoice;
  /** 切换本人可见单据；路由页把选择写入地址以便刷新，独立嵌入时只影响本组件。 */
  function choose(id: string) {
    if (locate) locate(org.id, id);
    else setChoice(id);
  }
  const list = useQuery({
    queryKey: ["monthly-forms", token, org.id, true],
    queryFn: () => monthlyAPI.forms(token, org.id, true),
    retry: false,
    refetchInterval: 30000,
  });
  const forms = (list.data?.forms ?? []).filter((f) => f.organization_id === org.id && f.status === "published");
  const now = usePlanTime(forms, list.dataUpdatedAt);
  // 复用同页额度卡的查询缓存，任务标签只认本人真实回执，不因到达计划日期就提前标成到账。
  const receipt = useQuery({
    queryKey: ["cycle-studio", token, org.id],
    queryFn: () => monthlyAPI.studio(token, org.id),
    enabled: false,
  });
  const tasks = employeeTasks(forms, now);
  const selected = choice ? forms.find((f) => f.id === choice) : tasks.open[0] ?? tasks.period ?? forms[0];
  const detail = useQuery({
    queryKey: ["monthly-detail", token, selected?.id, "mine"],
    queryFn: () => monthlyAPI.detail(token, selected!.id),
    enabled: !!selected && !list.isError,
    retry: false,
    refetchInterval: 30000,
  });
  const refetch = detail.refetch;
  const refresh = useCallback(() => {
    void refetch();
    void client.invalidateQueries({ queryKey: ["monthly-forms", token, org.id, true] });
    void client.invalidateQueries({ queryKey: ["cycle-studio", token, org.id] });
  }, [refetch, token, org.id, client]);
  const form = detail.data?.form;
  // 旧周期的结转流水不带表单号，按本人实际发放结果补充状态，禁止用预定日期推断已到账。
  const applied = receipt.isError
    ? []
    : receipt.data?.rows?.filter((row) => row.user === user && row.state === "applied").map((row) => row.form);
  const showPicker = forms.length > 1 || (forms.length === 1 && !selected);
  const showLedger = !org.monthly_credits && form?.linked && !detail.isPending && selected?.id === form.id;
  if (list.isError || detail.isError)
    return (
      <>
        <MonthlyErrorNotice error={list.error || detail.error} />
        <Button variant="outline" onClick={() => (list.isError ? list.refetch() : detail.refetch())}>
          {t("monthlyForms.retry")}
        </Button>
      </>
    );
  if (list.isPending) return <p role="status">{t("monthlyForms.loading")}</p>;
  const manage = canOpenPlans(org) ? (
    <a className="text-sm font-semibold text-primary hover:underline" href={quotaHref("plans", org.id)}>
      {t("monthlyForms.studio.openPlans")}
    </a>
  ) : undefined;
  return (
    <>
      <div className={showPicker && org.monthly_credits ? "monthly-task-card min-w-0 rounded-2xl border bg-card shadow-sm" : "contents"}>
      {(showPicker || showLedger) && (
        <div className="flex min-w-0 flex-col items-stretch gap-3 lg:flex-row lg:items-center">
          {showPicker && (
            <SubmissionTasks
              forms={forms}
              selected={selected}
              applied={applied}
              issued={org.monthly_credits && !receipt.isError ? receipt.data?.wallet?.mine : undefined}
              entry={detail.data?.my_entry}
              now={now}
              choose={choose}
            />
          )}
          {showLedger && (
            <div className="shrink-0">
              <AllowanceLedger org={org} token={token} user={user} personal />
            </div>
          )}
        </div>
      )}
      {!selected && (
        <MonthlyEmptyState
          icon={ClipboardList}
          title={t(choice ? "monthlyForms.studio.unavailablePlan" : "monthlyForms.emptyMine")}
          action={
            choice ? (
              <Button variant="outline" onClick={() => choose("")}>
                {t("monthlyForms.studio.backMine")}
              </Button>
            ) : (
              manage
            )
          }
        />
      )}
      {selected && detail.isPending && <p role="status">{t("monthlyForms.loading")}</p>}
      {selected && form && form.id === selected.id && form.organization_id === org.id && (
        <>
          {form.studio && monthlyFormState(form, now) === "closed" && (
            <StudioPanel
              key={"result-" + form.id}
              mode="mine"
              org={org}
              form={form}
              user={detail.data?.my_entry?.user_id}
              accessToken={token}
            />
          )}
          <MonthlyResponse
            key={"entry-" + form.id}
            form={form}
            entry={detail.data!.my_entry}
            accessToken={token}
            onRefresh={refresh}
          />
          {!form.studio && form.linked && !form.voided && detail.data?.my_entry && (
            <BenefitPanel
              key={"my-" + form.id}
              form={form}
              accessToken={token}
              mine
              currentUserID={detail.data.my_entry.user_id}
            />
          )}
        </>
      )}
      </div>
      {org.permissions.length > 0 && <MyFormPermissions organization={org} />}
    </>
  );
}

const titles = {
  mine: "monthlyForms.mine",
  plans: "monthlyForms.studio.planLibrary",
  approvals: "monthlyForms.studio.requests",
  pools: "monthlyForms.studio.pools",
};
const hints = { mine: "employeeTask", plans: "managePlans", approvals: "requestTask", pools: "poolTask" };

/** 入口共用组织选择与错误边界，按当前组织的审批权限选择任务提示。area 来自固定路由，查询只作定位。
 * 兼容旧消息中的提额详情。组织、团队或已撤权的链接不能落到其他资源，切换组织卸载输入和回执。 */
export default function MonthlyFormsPanel({
  accessToken,
  currentUserID,
  initialSearch,
  area = "mine",
  locate,
}: {
  accessToken: string | null;
  currentUserID?: string | null;
  initialSearch?: string;
  area?: QuotaArea;
  locate?: (org: string, form?: string) => void;
}) {
  const t = useT();
  const search = initialSearch ?? (typeof window === "undefined" ? "" : window.location.search);
  const query = new URLSearchParams(search);
  const link = quotaDeepLink(search);
  const current = area === "mine" && link.approvals ? "approvals" : area;
  const initialOrg = query.get("organization_id") ?? "";
  const [chosenOrg, setOrg] = useState(initialOrg);
  const organizationID = locate ? initialOrg : chosenOrg;
  const [legacy, setLegacy] = useState(current === "approvals" && link.approvals && !!link.requestID);
  const context = useQuery({
    queryKey: ["monthly-context", accessToken],
    queryFn: () => monthlyAPI.context(accessToken!),
    enabled: !!accessToken,
    retry: false,
    refetchInterval: 30000,
  });
  const scopes = availableScopes(context.isError ? [] : context.data?.organizations ?? [], current);
  const org = organizationID ? scopes.find((o) => o.id === organizationID) : scopes[0];
  const [localized, clearLocation] = useState(true);
  const target = localized || locate ? query.get("form_id") ?? "" : "";
  /** 组织切换或失效书签恢复时，清除旧的方案和审批定位，避免请求其他组织的同名单据。 */
  function changeScope(id: string) {
    if (locate) locate(id);
    else {
      setOrg(id);
      setLegacy(false);
      clearLocation(false);
    }
  }
  const team = localized ? query.get("pool") ?? "*" : "*";
  const hint =
    current === "approvals" && org && hasReviewAccess(org)
      ? "reviewTask"
      : hints[current];
  const denied = !!organizationID || current === "plans" || current === "pools";
  return (
    <div className="monthly-surface mx-auto w-full max-w-7xl min-w-0 space-y-5">
      <ConsolePageHeader
        title={t(titles[current])}
        description={
          org && !org.monthly_credits && !(current === "plans" && target) ? t("monthlyForms.studio." + hint) : undefined
        }
        actions={
          org && (
            <label className="flex min-w-0 max-w-full items-center gap-2 text-sm font-medium">
              <span className="flex shrink-0 items-center gap-1.5 text-muted-foreground">
                <Building2 aria-hidden className="size-4" />
                {t("monthlyForms.organization")}
              </span>
              {scopes.length === 1 ? (
                <strong className="truncate rounded-lg border bg-card px-3 py-2 font-medium">{org.name}</strong>
              ) : (
                <MonthlySelect
                  value={org.id}
                  className="w-44 max-w-full truncate bg-card sm:w-52"
                  onChange={(e) => changeScope(e.target.value)}
                >
                  {scopes.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </MonthlySelect>
              )}
            </label>
          )
        }
      />
      {context.isError && (
        <>
          <MonthlyErrorNotice error={context.error} />
          <Button variant="outline" onClick={() => context.refetch()}>
            {t("monthlyForms.retry")}
          </Button>
        </>
      )}
      {(!accessToken || context.isPending) && <p role="status">{t("monthlyForms.loading")}</p>}
      {context.isSuccess && !org && (
        <MonthlyEmptyState
          icon={denied ? ShieldAlert : Building2}
          title={t(denied ? "monthlyForms.studio.denied" : "monthlyForms.noOrganization")}
          action={
            scopes.length ? (
              <Button variant="outline" onClick={() => changeScope("")}>
                {t("monthlyForms.studio.chooseScope")}
              </Button>
            ) : undefined
          }
        />
      )}
      {accessToken && org && (
        <div
          key={JSON.stringify([org.id, accessToken, current, org.grants, org.permissions])}
          className="monthly-form-pane min-w-0 space-y-4"
        >
          {current === "mine" && org.monthly_credits && (
            <StudioPanel mode="wallet" org={org} accessToken={accessToken} />
          )}
          {current === "mine" && (
            <MySubmissions org={org} token={accessToken} user={currentUserID} initialForm={target} locate={locate} />
          )}
          {current === "plans" && (
            <PlanWorkspace org={org} token={accessToken} user={currentUserID} initialForm={target} locate={locate} />
          )}
          {current === "approvals" &&
            (legacy && org.id === link.organizationID ? (
              <>
                <Button size="sm" variant="outline" onClick={() => setLegacy(false)}>
                  ← {t("monthlyForms.studio.backInbox")}
                </Button>
                <QuotaApprovalsPanel
                  accessToken={accessToken}
                  organizationID={org.id}
                  initialRequestID={link.requestID}
                />
              </>
            ) : (
              <StudioPanel
                mode="approvals"
                org={org}
                accessToken={accessToken}
                requestID={localized && organizationID === org.id ? query.get("request_id") ?? undefined : undefined}
              />
            ))}
          {current === "pools" && (
            <StudioPanel mode="pools" org={org} accessToken={accessToken} focus={{ start: "", form: "", team }} />
          )}
        </div>
      )}
    </div>
  );
}
