"use client";

import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CalendarClock, ClipboardList, Wallet } from "lucide-react";
import { planDelivery, usePlanTime } from "./usePlanTime";
import { useI18n } from "@/i18n";
import { ApiError } from "@/lib/http/client";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { MonthDates } from "./CreditMonth";
import { GrantEstimate } from "./PlanTerms";
import { estimateTeams } from "./planScope";
import { PlanResources } from "./PlanResources";
import BudgetCyclesPanel from "@/components/budget_cycles/BudgetCyclesPanel";
import { MonthlyErrorNotice } from "./MonthlyControls";
import { MonthlyEmptyState } from "./MonthlyLayout";
import { DraftRemoval } from "./DraftRemoval";
import { PlanIndex } from "./PlanIndex";
import { PlanAudience, PlanHeading } from "./PlanPresentation";
import { DraftCapacity, PlanOptions } from "./TeamPlans";
import { BundleShelf } from "./BundleShelf";
import { AudiencePreview, LifecycleActions } from "./Lifecycle";
import { monthlyFormState } from "./formState";
import { canOpenPools, quotaHref } from "./quotaAccess";
import { covers, useStudioText, type Template } from "./studio";
import type { MonthlyForm, MonthlyOrganization } from "./types";
import MonthlyFormEditor from "./MonthlyFormEditor";
import MonthlyEntries from "./MonthlyEntries";
import BenefitPanel from "./BenefitPanel";
import StudioPanel from "./StudioPanel";

type Scope = { org: MonthlyOrganization; token: string; user?: string | null };
type Editor = { draft?: MonthlyForm; template?: Template; store?: boolean };

/** 打开指定组织的周期明细。个人入口只显示本人的只读额度；组织明细按后台授权显示成员、调整和报表。关闭时清空账本选项。 */
export function AllowanceLedger({ org, token, user, personal = false }: Scope & { personal?: boolean }) {
  const { s } = useStudioText();
  const [open, toggle] = useState(false);
  return (
    <>
      <Button variant="outline" onClick={() => toggle(true)}>
        <Wallet />
        {s(personal ? "myLedger" : "orgLedger")}
      </Button>
      <Dialog open={open} onOpenChange={toggle}>
        <DialogContent className="max-h-[88dvh] overflow-y-auto sm:max-w-6xl">
          <DialogHeader>
            <DialogTitle>{s(personal ? "myLedger" : "orgLedger")}</DialogTitle>
            <DialogDescription>{s(personal ? "ledgerHelp" : "orgLedgerHelp")}</DialogDescription>
          </DialogHeader>
          {open && (
            <BudgetCyclesPanel
              key={org.id}
              organizationID={org.id}
              currentUserID={user}
              task="overview"
              accessToken={token}
              teamNames={org.teams}
              personal={personal}
              canExport={!personal && org.permissions.includes("usage.export")}
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

/** 方案主页以现有草稿及发布快照为唯一操作对象。传入组织、会话及可选表单定位。只对当前组织服务端返回的表单发出详情请求。
 * 经办人可直接创建并核对发布，也可复用旧模板；模板保存和发布各自有独立回执，均不直接写入额度。删除仅向管理员开放，按选中版本确认。 */
export function PlanWorkspace({
  org,
  token,
  user,
  initialForm,
  locate,
}: Scope & { initialForm: string; locate?: (org: string, form?: string) => void }) {
  const { t } = useI18n(),
    { s } = useStudioText(),
    client = useQueryClient();
  const [localPlan, setPlan] = useState(initialForm);
  const selection = locate ? initialForm : localPlan;
  const alive = useRef(true);
  /** 支持控制台内分享当前单据，独立嵌入时保留本地选择。旧会话异步回执不能干扰新组织。 */
  function select(id: string) {
    if (!alive.current) return;
    if (locate) locate(org.id, id);
    else setPlan(id);
  }
  const [deleting, remove] = useState<MonthlyForm>();
  const [editor, edit] = useState<Editor>();
  const [resource, show] = useState<"bundles" | "people" | "options">();
  const [notice, notify] = useState("");
  const [review, preview] = useState<{ id: string; revision: number; audience?: string }>();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState<unknown>(null);
  const [results, inspect] = useState<string>();
  const listKey = ["monthly-forms", token, org.id, false];
  const workKey = ["cycle-studio", token, org.id];
  const list = useQuery({
    queryKey: listKey,
    queryFn: () => monthlyAPI.forms(token, org.id, false),
    retry: false,
    refetchInterval: 30000,
  });
  const forms = (list.data?.forms ?? []).filter(
    (f) => f.organization_id === org.id && (!f.permissions || f.permissions.some((a) => a !== "workflow.manage")),
  );
  const selected = forms.find((f) => f.id === selection);
  // 不同组织、授权变化或成员撤权不能共用之前的名单。详情以接口复核结果为准，刷新失败不保留可操作状态。
  const detail = useQuery({
    queryKey: ["monthly-detail", token, selection, "plans", org.id, selected?.revision, selected?.permissions],
    queryFn: () => monthlyAPI.detail(token, selection),
    enabled: !!selected && !list.isError,
    retry: false,
    refetchOnMount: "always",
    gcTime: 0,
  });
  const form =
    selected && !detail.isError && detail.data?.form.id === selected.id && detail.data.form.organization_id === org.id
      ? detail.data.form
      : undefined;
  const actions = detail.data?.permissions ?? [];
  const create = org.permissions.includes("form.write");
  const canPlan = covers(org, "cycle.confirm") || covers(org, "form.write");
  const publishable =
    form?.status === "draft" &&
    actions.includes("form.publish") &&
    (!form.linked || !form.studio || actions.includes("cycle.confirm"));
  const issued = !!(
    form?.studio &&
    form.linked &&
    form.status === "published" &&
    !form.voided &&
    (actions.includes("cycle.confirm") || actions.includes("cycle.read"))
  );
  const now = usePlanTime(forms, Math.max(list.dataUpdatedAt, detail.dataUpdatedAt));
  const state = form ? monthlyFormState(form, now) : undefined;
  const frozen = !!form && (form.status === "published" || form.voided);
  const closed = state === "closed";
  useEffect(() => {
    alive.current = true;
    /** 浏览器前进或后退时丢弃原页面的临时弹窗与提示，避免用户返回列表时仍能操作上一份单据。 */
    function dismissPrevious() {
      remove(undefined);
      edit(undefined);
      preview(undefined);
      show(undefined);
      inspect(undefined);
      notify("");
      fail(null);
    }
    window.addEventListener("popstate", dismissPrevious);
    return () => {
      alive.current = false;
      window.removeEventListener("popstate", dismissPrevious);
    };
  }, []);
  /** 进入单个方案或返回列表，清空上一单据的弹窗。新旧修订不匹配时必须刷新，不能确认其他草稿。 */
  function open(id: string) {
    select(id);
    notify("");
    fail(null);
    preview(undefined);
    inspect(undefined);
    edit(undefined);
    show(undefined);
  }
  /** 更新草稿、作废和发布后刷新服务器权威列表、单项及工作区；不把列表摘要代替包含完整名单的详情。 */
  async function refresh(id: string) {
    await Promise.all([
      client.invalidateQueries({ queryKey: listKey }),
      client.invalidateQueries({ queryKey: ["monthly-detail", token, id] }),
      client.invalidateQueries({ queryKey: workKey }),
      client.invalidateQueries({ queryKey: ["monthly-entries", token, id] }),
    ]);
  }
  /** 删除回执只移除指定组织内的目标编号。清除已删除的详情缓存并刷新工作区，不再请求已删除的详情。 */
  function removed(id: string) {
    client.setQueryData<{ forms: MonthlyForm[] }>(
      listKey,
      (previous) => previous && { ...previous, forms: previous.forms.filter((f) => f.id !== id) },
    );
    client.removeQueries({ queryKey: ["monthly-detail", token, id] });
    void client.invalidateQueries({ queryKey: listKey });
    void client.invalidateQueries({ queryKey: workKey });
    if (!alive.current) return;
    remove(undefined);
    if (selection === id) open("");
    notify("studio.draftDeleted");
  }
  /** 按保存回执定位草稿。需发布时只打开核对弹窗，必须由用户再确认；保存前的名单和修订号不可复用。 */
  async function saved(draft: MonthlyForm, check = false) {
    if (draft.organization_id !== org.id) return;
    edit(undefined);
    show(undefined);
    fail(null);
    await refresh(draft.id);
    select(draft.id);
    notify("savedDraft");
    preview(check ? { id: draft.id, revision: draft.revision, audience: draft.audience_key } : undefined);
  }
  /** 确认时锁定刚核对的版本与名单。无参数，成功后重新读取发放状态。名单失效需重看，临时错误留在原弹窗重试。 */
  async function publish() {
    if (
      !form ||
      !publishable ||
      busy ||
      review?.id !== form.id ||
      review.revision !== form.revision ||
      (review.audience && review.audience !== form.audience_key)
    )
      return;
    setBusy(true);
    fail(null);
    try {
      if (form.plan_scoped && form.audience_key)
        await monthlyAPI.publish(token, form.id, form.revision, form.audience_key);
      else await monthlyAPI.publish(token, form.id, form.revision);
      preview(undefined);
      notify("published");
      await refresh(form.id);
    } catch (failure) {
      // 版本冲突或授权变化后必须重新取名单，旧的确认不可直接重放。网络错误仍允许在同一核对页重试。
      if (failure instanceof ApiError && [403, 404, 409].includes(failure.status)) {
        preview(undefined);
        notify("");
        fail(failure);
        await refresh(form.id);
      } else fail(failure);
    } finally {
      setBusy(false);
    }
  }
  /** 打开编辑器前卸载模板列表，避免两个对话框抢占键盘焦点。 */
  function compose(next: Editor) {
    show(undefined);
    notify("");
    edit(next);
    fail(null);
  }
  const confirmation =
    publishable &&
    form &&
    review?.id === form.id &&
    review.revision === form.revision &&
    (!review.audience || review.audience === form.audience_key) &&
    !detail.isFetching;
  const checks = useQuery({
    queryKey: workKey,
    queryFn: () => monthlyAPI.studio(token, org.id),
    enabled: !!confirmation && !!form?.linked && !form?.quota_month,
    retry: false,
  });
  if (list.isError)
    return (
      <>
        <MonthlyErrorNotice error={list.error} />
        <Button variant="outline" onClick={() => list.refetch()}>
          {t("monthlyForms.retry")}
        </Button>
      </>
    );
  if (list.isPending) return <p role="status">{t("monthlyForms.loading")}</p>;
  return (
    <>
      {deleting && org.can_manage_roles && (
        <DraftRemoval token={token} form={deleting} cancel={() => remove(undefined)} removed={removed} />
      )}
      <div hidden={!!selection} className="space-y-4">
        {notice === "studio.draftDeleted" && (
          <p role="status" className="text-sm font-medium text-emerald-700 dark:text-emerald-300">
            {s("draftDeleted")}
          </p>
        )}
        <PlanIndex
          forms={forms}
          org={org}
          now={now}
          open={open}
          remove={org.can_manage_roles ? remove : undefined}
          create={create ? () => compose({}) : undefined}
          library={create ? () => show("bundles") : undefined}
          people={create ? () => show("people") : undefined}
          options={canPlan ? () => show("options") : undefined}
        />
      </div>
      {selection && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Button variant="outline" onClick={() => open("")}>
            <ArrowLeft />
            {s("backPlans")}
          </Button>
          {form && issued && (
            <div className="flex flex-wrap gap-2">
              {!org.monthly_credits && <AllowanceLedger org={org} token={token} user={user} />}
              <Button variant="outline" onClick={() => inspect("")}>
                <ClipboardList />
                {s("viewGrant")}
              </Button>
            </div>
          )}
        </div>
      )}
      {selection && review === undefined && <MonthlyErrorNotice error={error} />}
      {selection && notice && (
        <p role="status" className="text-sm font-medium text-emerald-700 dark:text-emerald-300">
          {t("monthlyForms." + notice)}
        </p>
      )}
      {selection && !selected && !list.isFetching && (
        <MonthlyEmptyState icon={ClipboardList} title={s("unavailablePlan")} />
      )}
      {selected && detail.isPending && <p role="status">{t("monthlyForms.loading")}</p>}
      {detail.isError && (
        <>
          <MonthlyErrorNotice error={detail.error} />
          <Button variant="outline" onClick={() => detail.refetch()}>
            {t("monthlyForms.retry")}
          </Button>
        </>
      )}
      {form && (
        <>
          <section className="space-y-4 rounded-2xl border bg-card p-4 shadow-sm sm:p-5">
            <header className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 space-y-3">
                <h2 className="text-lg" aria-label={form.title}>
                  <PlanHeading title={form.title} linked={!!form.linked} state={state} />
                </h2>
                <PlanAudience form={form} org={org} />
              </div>
              {!frozen && (
                <div className="flex flex-wrap gap-2">
                  {actions.includes("form.write") && (!form.linked || actions.includes("cycle.confirm")) && (
                    <Button variant="outline" onClick={() => compose({ draft: form })}>
                      {t("monthlyForms.editForm")}
                    </Button>
                  )}
                  {org.can_manage_roles && form.status === "draft" && (
                    <Button
                      type="button"
                      variant="ghost"
                      className="text-destructive"
                      disabled={detail.isFetching}
                      onClick={() => remove(form)}
                    >
                      {s("deleteDraft")}
                    </Button>
                  )}
                  {publishable && (
                    <Button
                      disabled={detail.isFetching}
                      onClick={() => {
                        preview({ id: form.id, revision: form.revision, audience: form.audience_key });
                        fail(null);
                      }}
                    >
                      {s("reviewPublish")}
                    </Button>
                  )}
                </div>
              )}
            </header>
            {form.description && (
              <p className="whitespace-pre-wrap text-sm text-muted-foreground [overflow-wrap:anywhere]">
                {form.description}
              </p>
            )}
            {form.quota_month ? <MonthDates form={form} showRules /> : <PlanDates form={form} />}
            <PlanOptions options={form.options} defaultID={form.default_option_id} />
            {form.status === "published" &&
              actions.includes("form.publish") &&
              (!form.linked || org.can_manage_roles) && (
                <LifecycleActions
                  canEdit={actions.includes("form.write")}
                  key={form.id}
                  form={form}
                  now={now}
                  accessToken={token}
                  refresh={() => {
                    notify("savedChange");
                    void refresh(form.id);
                  }}
                />
              )}
          </section>
          {review?.id === selection && !detail.isFetching && !confirmation && (
            <p role="alert" className="text-sm text-destructive">
              {s("refreshPreview")}
            </p>
          )}
          {form.studio ? (
            <StudioPanel
              key={"roster-" + form.id}
              mode="collection"
              org={org}
              permissions={actions}
              closed={closed}
              form={form}
              accessToken={token}
              reviewTeam={
                canOpenPools(org)
                  ? (team) => {
                      if (canOpenPools(org, team)) window.location.assign(quotaHref("pools", org.id, team));
                    }
                  : undefined
              }
              go={issued && !form.automatic ? (team) => inspect(team) : undefined}
            />
          ) : (
            form.status === "published" &&
            !form.voided && (
              <>
                {form.linked && org.can_manage_roles && (
                  <BenefitPanel key={"benefit-" + form.id} accessToken={token} form={form} />
                )}
                <MonthlyEntries key={"entries-" + form.id} form={form} permissions={actions} accessToken={token} />
              </>
            )
          )}
          {issued && results !== undefined && (
            <Dialog
              open
              onOpenChange={(o) => {
                if (!o) inspect(undefined);
              }}
            >
              <DialogContent className="monthly-surface max-h-[90dvh] overflow-auto sm:max-w-5xl">
                <DialogHeader>
                  <DialogTitle>{form.title}</DialogTitle>
                  <DialogDescription>{s("scopedResults")}</DialogDescription>
                </DialogHeader>
                <StudioPanel
                  key={form.id}
                  mode="records"
                  org={org}
                  forms={[form]}
                  accessToken={token}
                  focus={{ form: form.id, start: form.period_start, team: results }}
                />
              </DialogContent>
            </Dialog>
          )}
          {confirmation && (
            <Dialog
              open
              onOpenChange={(open) => {
                if (!open && !busy) {
                  preview(undefined);
                  fail(null);
                }
              }}
            >
              <DialogContent className="monthly-surface max-h-[90dvh] overflow-auto sm:max-w-2xl">
                <DialogHeader>
                  <DialogTitle>{t("monthlyForms.publishTitle")}</DialogTitle>
                  <DialogDescription className={form.quota_month ? "sr-only" : undefined}>
                    {t("monthlyForms.publishHint")}
                  </DialogDescription>
                </DialogHeader>
                {form.quota_month && <GrantEstimate form={form} org={org} />}
                <AudiencePreview organization={org} form={form} />
                {form.linked &&
                  !form.quota_month &&
                  (checks.isError ? (
                    <>
                      <MonthlyErrorNotice error={checks.error} />
                      <Button variant="outline" onClick={() => checks.refetch()}>
                        {t("monthlyForms.retry")}
                      </Button>
                    </>
                  ) : (
                    checks.data && <DraftCapacity form={form} org={org} data={checks.data} />
                  ))}
                <MonthlyErrorNotice error={error} />
                <DialogFooter className="sticky -bottom-6 z-raised -mx-6 -mb-6 border-t bg-background px-6 py-3">
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      preview(undefined);
                      fail(null);
                    }}
                  >
                    {t("monthlyForms.cancel")}
                  </Button>
                  <Button
                    disabled={
                      busy ||
                      !!(form.plan_scoped && (!form.audience_key || estimateTeams(form).invalid.length > 0)) ||
                      !!(
                        form.linked &&
                        !form.quota_month &&
                        (checks.isError || checks.isFetching || checks.isPending)
                      ) ||
                      !!form.clashes?.length ||
                      !!(form.studio && !form.default_option_id) ||
                      form.preview?.length === 0
                    }
                    onClick={publish}
                  >
                    {t(busy ? "monthlyForms.pending" : "monthlyForms.publish")}
                  </Button>
                </DialogFooter>
              </DialogContent>
            </Dialog>
          )}
        </>
      )}
      {resource === "bundles" && create && (
        <Dialog
          open
          onOpenChange={(o) => {
            if (!o) show(undefined);
          }}
        >
          <DialogContent className="monthly-surface max-h-[88dvh] overflow-auto sm:max-w-4xl">
            <DialogHeader>
              <DialogTitle>{s("reuse")}</DialogTitle>
              <DialogDescription>{s("bundleInfo")}</DialogDescription>
            </DialogHeader>
            {notice === "studio.bundleSaved" && (
              <p role="status" className="text-sm font-medium text-emerald-700 dark:text-emerald-300">
                {s("bundleSaved")}
              </p>
            )}
            <BundleShelf
              org={org}
              token={token}
              compose={(template) => compose({ template, store: true })}
              use={(template) => compose({ template })}
            />
          </DialogContent>
        </Dialog>
      )}
      {resource && resource !== "bundles" && (
        <PlanResources org={org} token={token} resource={resource} close={() => show(undefined)} />
      )}
      {editor && create && (
        <MonthlyFormEditor
          organization={org}
          accessToken={token}
          form={editor.draft}
          blueprint={editor.template}
          direct
          onSaved={saved}
          onReview={(draft) => saved(draft, true)}
          onClose={() => edit(undefined)}
          saveBlueprint={
            editor.store
              ? async () => {
                  await client.invalidateQueries({ queryKey: workKey });
                  edit(undefined);
                  notify("studio.bundleSaved");
                  show("bundles");
                }
              : undefined
          }
        />
      )}
    </>
  );
}

/** 方案详情按 form 快照分列开放、截止和可选的用额时间，返回北京时间。
 * 旧发放模式仍明确展示，纯问卷不重复解释用途，也不显示占位用额日期。 */
function PlanDates({ form }: { form: MonthlyForm }) {
  const { s, date } = useStudioText();
  const delivery = planDelivery(form);
  return (
    <dl className="flex flex-wrap gap-x-10 gap-y-3 rounded-xl bg-muted/40 px-4 py-3 text-sm">
      {(
        [
          ["openFrom", form.opens_at],
          ["respondBy", form.closes_at],
        ] as const
      ).map(([label, time]) => (
        <div key={label}>
          <dt className="flex items-center gap-1.5 text-muted-foreground">
            <CalendarClock className="size-4" aria-hidden />
            {s(label)}
          </dt>
          <dd className="mt-1.5 font-semibold tabular-nums">{date(time)}</dd>
        </div>
      ))}
      {form.linked && (
        <div>
          <dt className="flex flex-wrap items-center gap-1.5 text-muted-foreground">
            <Wallet className="size-4" aria-hidden />
            {s("planTime")}
            {delivery && (
              <span className="rounded-md bg-background px-2 py-0.5 text-xs font-semibold text-foreground">
                {s(delivery)}
              </span>
            )}
          </dt>
          <dd className="mt-1.5 font-semibold tabular-nums">
            {date(form.period_start)} — {date(form.period_end)}
          </dd>
        </div>
      )}
    </dl>
  );
}
