"use client";
import { AudiencePicker, audienceSelection } from "./AudiencePicker";

import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { DraftChoices } from "./DraftChoices";
import { useT } from "@/i18n";
import { monthlyAPI, formInput } from "@/lib/http/monthlyForms";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import FormCycleReuse from "@/components/budget_cycles/FormCycleReuse";
import { MonthlySelect, MonthlyErrorNotice } from "./MonthlyControls";
import { copyBundle, DraftFlows, PeoplePresets, draftApprovals } from "./DraftTemplates";
import { PlanResources } from "./PlanResources";
import { usePlanWindow, type PlanDates } from "./PlanDates";
import { DraftPeriod, DraftGroup } from "./DraftPeriod";
import { GrantTiming, GrantSwitches, type GrantDates, type GrantRules } from "./PlanTerms";
import { customGrantWindow, initialCustomDates } from "./planScope";
import { grantWindow, surveyOptions } from "./credit";
import {
  currentFlows,
  calendarRanges,
  latestTemplates,
  selectWindow,
  type Template,
  useStudioText,
  covers,
} from "./studio";
import { wallInput, wallISO } from "./zone";
import {
  initializeCollection,
  collectionWindow,
  formWriteScope,
  makeFormDraft,
  validateFormDraft,
  type FormDraft,
} from "./formState";
import type { MonthlyForm, MonthlyOrganization } from "./types";

/** 只列出各组的最新额度选项。复用旧方案或并发新增版本时保留原选择，不能悄悄改动已选金额。 */
export function draftOptions(templates: Template[], selected: string) {
  const latest = latestTemplates(templates, "plan");
  const pinned = templates.find((item) => item.kind === "plan" && item.id === selected);
  return pinned && !latest.some((item) => item.id === selected) ? [pinned, ...latest] : latest;
}

/** 方案编辑对话框。接收组织、草稿、模板、会话与完成/取消回调；direct 进入直发编辑，onReview 仅请求核对名单。
 * 保存前验证日期及选项，成功才调用 onSaved；用户输入保持原文，错误保留草稿，不改变预算。 */
export default function MonthlyFormEditor({
  organization,
  form,
  accessToken,
  onSaved,
  onClose,
  blueprint,
  direct = false,
  onReview,
  saveBlueprint,
}: {
  direct?: boolean;
  onReview?: (form: MonthlyForm) => void;
  blueprint?: Template;
  saveBlueprint?: (item: Template | undefined, name: string, id: string) => Promise<void>;
  organization: MonthlyOrganization;
  form?: MonthlyForm;
  accessToken: string;
  onSaved: (form: MonthlyForm) => void;
  onClose: () => void;
}) {
  const t = useT();
  const scope = formWriteScope(organization);
  const preset = blueprint?.spec.bundle;
  const [name, rename] = useState(blueprint?.name ?? "");
  // 复用只带入内容，额度月份必须由经办人重新选。只有编辑原草稿可以回填其月份。
  const [selectedMonth, setMonth] = useState(form?.quota_month ?? "");
  const [periodKey, choosePeriod] = useState("");
  const [bundleID, setBundle] = useState(blueprint?.id ?? "");
  const [individuals, chooseIndividuals] = useState(!!(form ?? preset)?.user_ids?.length);
  const { s } = useStudioText();
  const top = useRef<HTMLFieldSetElement>(null);
  const windowFields = useRef<HTMLDivElement>(null);
  const scheduleFields = useRef<HTMLDivElement>(null);
  const peopleFields = useRef<HTMLFieldSetElement>(null);
  const [resource, show] = useState<"options">();
  const [linked, linkPeriod] = useState(
    !!(
      form?.quota_month ||
      form?.template_id ||
      preset?.plan_id ||
      (direct && !form && !preset && organization.permissions.includes("cycle.confirm"))
    ),
  );
  const [until, setUntil] = useState(
    form?.allow_change && form.change_until ? wallInput(form.change_until, "Asia/Shanghai") : "",
  );
  // 选项组只提供金额和选择项，不从其他发布复制开关，避免新名单意外获得改选或提额资格。
  const [rules, setRules] = useState<GrantRules>({ change: !!form?.allow_change, zero: !!form?.allow_zero_increase });
  const [dates, setDates] = useState<GrantDates>({
    custom: !!form?.custom_window,
    start: form?.custom_window ? wallInput(form.period_start, "Asia/Shanghai") : "",
    end: form?.custom_window ? wallInput(form.period_end, "Asia/Shanghai") : "",
  });
  const [approvals, setApprovals] = useState<Record<string, string>>(() =>
    Object.fromEntries(Object.entries(preset?.approvals ?? {}).map(([kind, r]) => [kind, r.template])),
  );
  const [template, choosePlan] = useState(form?.quota_month ? "saved:draft" : preset?.plan_id ?? "");
  const plans = useQuery({
    queryKey: ["cycle-studio", accessToken, organization.id],
    queryFn: () => monthlyAPI.studio(accessToken, organization.id),
    enabled: form?.studio !== false,
    retry: false,
  });
  const monthly = !!(plans.data?.wallet || organization.monthly_credits || form?.quota_month);
  const currentMonth = plans.data?.wallet?.month ?? wallInput(new Date().toISOString(), "Asia/Shanghai").slice(0, 7);
  const options = draftOptions(plans.data?.templates ?? [], template).filter(
    (item) => !linked || item.spec.options?.every((o) => o.amount_usd != null),
  );
  if (form?.quota_month) {
    options.unshift({
      id: "saved:draft",
      kind: "plan",
      version: 0,
      name: s("credits.savedGroup"),
      spec: { options: form.options, default: form.default_option_id },
    });
  }
  const origin = plans.data?.templates.find((t) => t.kind === "bundle" && t.id === bundleID);
  const saved = origin?.spec.bundle;
  // 原选项组被删除后，复用已保存组合仍可带入它自己的选项快照；不将其放回管理列表。
  if (saved?.plan_id && template === saved.plan_id && !options.some((item) => item.id === template)) {
    const snapshot: Template = {
      id: template,
      name: s("savedChoices"),
      version: 0,
      kind: "plan",
      spec: { options: saved.options, default: saved.default_option_id },
    };
    options.push(snapshot);
  }
  const plan = options.find((item) => item.id === template);
  const [draft, setDraft] = useState(() => {
    const initial = makeFormDraft(
      new Date(),
      {
        title: t("monthlyForms.defaults.title"),
        company: t("monthlyForms.defaults.company"),
        reimbursement: t("monthlyForms.defaults.reimbursement"),
      },
      form,
    );
    if (!form) {
      const now = new Date();
      initializeCollection(initial, now);
      // 使用本月时给实际使用额度留出时间，仅修改初次建议值，复用也不沿用之前的填报时间。
      if (monthly) {
        const soon = wallInput(new Date(now.getTime() + 3 * 86400000).toISOString(), initial.timezone);
        if (soon < initial.closes_at) initial.closes_at = soon;
      }
    }
    if (!form && !scope.all) initial.team_ids = scope.teams.map((team) => team.id);
    if (preset) return { ...initial, ...copyBundle(preset) };
    return initial;
  });
  const [specificTeams, setSpecificTeams] = useState(Boolean((form ?? preset)?.team_ids?.length) || !scope.all);
  const [search, setSearch] = useState("");
  const audience = audienceSelection(organization, draft, { specificTeams, individuals, search });
  const { recipients, missingPeople, stale } = audience;
  const selectedTeams = specificTeams ? draft.team_ids : [];
  const canBind = selectedTeams.length
    ? selectedTeams.every((id) => covers(organization, "cycle.confirm", id))
    : covers(organization, "cycle.confirm");
  const ranges = calendarRanges(plans.data);
  const directDates = !monthly && organization.can_manage_roles;
  const [manual, setManual] = useState<PlanDates>({ start: "", end: "" });
  const canUsePeriod = !saveBlueprint && (directDates || monthly || !bundleID || !!periodKey);
  // 自定义和整月以同一次发布为单位，旧版组织管理员直接录入时间，受限经办人只能选择已授权日期。
  const grant = dates.custom
    ? customGrantWindow(dates.start, dates.end, draft.closes_at, currentMonth)
    : grantWindow(selectedMonth, currentMonth, draft.closes_at);
  const manualWindow = usePlanWindow(manual);
  const legacyWindow = directDates ? manualWindow : selectWindow(ranges, periodKey);
  const windowForDraft = monthly ? grant : legacyWindow;
  const period = canUsePeriod ? windowForDraft : undefined;
  /** 额度生效区间变更时接收日期草稿，仅首次选择自定义区间时从月份预填。更新编辑器、清除旧错误，无返回值，不提交。 */
  function chooseDates(next: GrantDates) {
    // 清空两个日期时不重新填值。显式按月选择才沿用月末到期，单独选日期必须自己确认结束时间。
    if (!dates.custom && next.custom && !next.start && !next.end)
      next = { ...next, ...initialCustomDates(selectedMonth, currentMonth, draft.closes_at) };
    setDates(next);
    setInvalid("");
  }
  /** 新建表单切换用途。需要额度时去掉没有金额的问卷选项组，避免把未配置金额误当作零，保留原文。 */
  function switchPurpose(withCredits: boolean) {
    if (withCredits && plan?.spec.options?.some((o) => o.amount_usd == null)) choosePlan("");
    linkPeriod(withCredits);
    setInvalid("");
  }
  /** 点击自定义时只把所选组的公开文字、编号和默认项复制到问卷草稿；不修改原组，不带入金额或报销字段。 */
  function editSurveyChoices() {
    const choices = plan?.spec.options;
    if (!choices) return;
    setDraft((current) => ({
      ...current,
      options: surveyOptions(choices),
      default_option_id: plan.spec.default ?? "",
    }));
    choosePlan("");
  }
  const activeFlows = currentFlows(approvals, plans.data?.templates ?? []);
  const bundles = latestTemplates(plans.data?.templates ?? [], "bundle");
  /** 套用完整方案并清除前一份草稿的所有关联。仅复制人员、选项和审批。本次起止需重新选择。 */
  function applyBundle(id: string) {
    const b = bundles.find((t) => t.id === id)?.spec.bundle;
    if (!b) return;
    setBundle(id);
    setDraft((current) => ({ ...current, ...copyBundle(b) }));
    setSpecificTeams(!!b.team_ids?.length);
    chooseIndividuals(!!b.user_ids?.length);
    linkPeriod(!!b.plan_id);
    choosePlan(b.plan_id ?? "");
    choosePeriod("");
    setManual({ start: "", end: "" });
    setMonth("");
    setDates({ custom: false, start: "", end: "" });
    setRules({ change: false, zero: false });
    setUntil("");
    setApprovals(Object.fromEntries(Object.entries(b.approvals ?? {}).map(([kind, r]) => [kind, r.template])));
    setInvalid("");
    setError(null);
    setSearch("");
  }

  const newLink = linked && !form?.template_id;
  const readyPeriod = period?.next && period.end ? period : undefined;
  const incompleteWindow = !saveBlueprint && newLink && !readyPeriod;
  const invalidPlan = !canBind || !plan?.spec.default;
  const planMissing = incompleteWindow || (newLink && invalidPlan);
  const hasCutoff = !!until && (!monthly || rules.change);
  const limitTime = hasCutoff ? wallISO(until, "Asia/Shanghai") : undefined;
  const invalidLimit =
    newLink &&
    hasCutoff &&
    (!limitTime ||
      !period?.next ||
      !period?.end ||
      Date.parse(limitTime) <= Date.parse(period.next) ||
      Date.parse(limitTime) > Date.parse(period.end));
  const tooLate = monthly
    ? !!(
        newLink &&
        !saveBlueprint &&
        (dates.custom ? dates.start && dates.end : selectedMonth && selectedMonth >= currentMonth) &&
        draft.closes_at &&
        !readyPeriod
      )
    : !!(
        newLink &&
        period?.next &&
        Date.parse(wallISO(draft.closes_at, draft.timezone) ?? "") > Date.parse(period.next)
      );
  const collectTip = linked ? "planHelp" : "collectionTip";
  const begins = form?.template_id ? form.period_start : period?.next;
  const ends = form?.template_id ? form.period_end : period?.end;
  /** 从人员模板一次性带入团队及明确勾选的成员，清空搜索，不改变审批和问题。 */
  function applyAudience(value: { team_ids: string[]; user_ids: string[] }) {
    setSpecificTeams(!!value.team_ids.length);
    chooseIndividuals(!!value.user_ids.length);
    setSearch("");
    setDraft((current) => ({ ...current, ...value }));
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [invalid, setInvalid] = useState("");

  /** 更新一项草稿字段；参数为字段名和值，不写后台或重置其他字段，供受控输入使用。 */
  const change = <K extends keyof FormDraft>(key: K, value: FormDraft[K]) => {
    setInvalid("");
    setDraft((current) => ({ ...current, [key]: value }));
  };

  /** 提交合法草稿；review 表示保存后核对名单，返回保存 Promise。版本冲突或授权失败保留原输入，避免用户丢失编辑。 */
  const save = async (review = false) => {
    if (planMissing || invalidLimit || tooLate) return;
    let data = form?.template_id ? draft : collectionWindow(draft);
    if (draft.studio && !linked) {
      // 仅收集允许套用金额组选项。实际只写入名称、说明和默认项，永远不携带发放参数。
      data = {
        ...data,
        options: surveyOptions(plan?.spec.options ?? draft.options),
        default_option_id: plan?.spec.default ?? draft.default_option_id,
      };
    }
    if (saveBlueprint && newLink && plan?.spec.options) {
      // 模板只需选项和范围，使用独立收集的兼容归档窗口，实际时间由下次发布选择。
      data = { ...data, options: plan.spec.options, default_option_id: plan.spec.default ?? "" };
    } else if (newLink && plan?.spec.options && readyPeriod) {
      const start = wallInput(readyPeriod.next, draft.timezone);
      data = {
        ...data,
        options: plan.spec.options,
        default_option_id: plan.spec.default ?? "",
        month: start.slice(0, 7),
        period_start: start,
        period_end: wallInput(readyPeriod.end, draft.timezone),
      };
    }
    const problem =
      validateFormDraft(data) ||
      (missingPeople ? "teams" : "") ||
      ((draft.linked || draft.studio) && stale.length > 0 ? "teams" : "") ||
      (specificTeams && draft.team_ids.length === 0 ? "teams" : "");
    setInvalid(problem);
    setError(null);
    if (problem) return;
    setBusy(true);
    try {
      const payload = {
        ...data,
        ...(newLink
          ? {
              ...(directDates && !saveBlueprint ? { direct_window: true } : {}),
              plan_id: plan?.id === "saved:draft" ? undefined : plan?.id,
              bundle_id: saved?.plan_id === plan?.id ? origin?.id : undefined,
              draft_until: limitTime || undefined,
            }
          : {}),
        approvals: draftApprovals(
          linked,
          form?.id ?? "",
          plans.data,
          monthly && !rules.change && !saveBlueprint ? {} : activeFlows,
        ),
        ...(draft.studio
          ? {
              linked: false,
              ...(monthly && newLink && !saveBlueprint
                ? {
                    quota_month: data.month,
                    custom_window: dates.custom,
                    allow_change: rules.change,
                    allow_zero_increase: rules.zero,
                  }
                : {}),
            }
          : {}),
        organization_id: organization.id,
        team_ids: specificTeams ? draft.team_ids : [],
        opens_at: wallISO(draft.opens_at, draft.timezone)!,
        closes_at: wallISO(draft.closes_at, draft.timezone)!,
        period_start: wallISO(data.period_start, draft.timezone)!,
        period_end: wallISO(data.period_end, draft.timezone)!,
      };
      if (saveBlueprint) {
        const body = formInput(payload);
        const existing = blueprint?.name === name.trim() ? blueprint : undefined;
        const receipt = await monthlyAPI.operate(accessToken, {
          action: "template",
          organization_id: organization.id,
          kind: "bundle",
          spec: { bundle: body },
          version: existing?.version ?? 0,
          name: name.trim(),
          receipt: crypto.randomUUID(),
        });
        await saveBlueprint(existing, name.trim(), receipt.id);
        return;
      }
      const result = await monthlyAPI.saveForm(accessToken, payload);
      // 预览也必须先保存，确认前不调用发布接口。只有服务端回传的草稿编号与版本可用于发布。
      if (review && onReview) onReview(result.form);
      else onSaved(result.form);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const canReview =
    !!onReview &&
    !saveBlueprint &&
    (selectedTeams.length
      ? selectedTeams.every((id) => covers(organization, "form.publish", id))
      : covers(organization, "form.publish")) &&
    (!linked || canBind);
  // 底栏只指出下一个未满足的要求，并能直接跳回对应区域。详细原因保留在原字段旁，授权和冲突仍以服务端为准。
  const dateHint = tooLate ? "credits.dateError" : "credits.pickDates";
  const monthHint = tooLate ? "credits.startsLate" : "credits.pickMonth";
  const monthRequirement = dates.custom ? dateHint : monthHint;
  const legacyRequirement = directDates ? "enterPlanDates" : "completePeriod";
  const requirements = [
    { missing: saveBlueprint && !name.trim(), key: "completeName", section: "title" },
    { missing: draft.studio && plans.isError, key: "retryResources", section: "title" },
    {
      missing: incompleteWindow,
      key: monthly ? monthRequirement : legacyRequirement,
      section: "schedule",
    },
    { missing: tooLate, key: "completeDeadline", section: "window" },
    { missing: newLink && !plan?.spec.default, key: plan ? "completeDefault" : "completeOptions", section: "schedule" },
    { missing: invalidLimit, key: "completeChangeDate", section: "schedule" },
    {
      missing: (specificTeams && !selectedTeams.length && direct) || (newLink && !canBind),
      key: "completeTeam",
      section: "people",
    },
    { missing: (draft.linked || draft.studio) && stale.length > 0, key: "completeStale", section: "people" },
    { missing: missingPeople, key: "completeMembers", section: "people" },
  ] as const;
  const blocker = requirements.find((item) => item.missing);

  /** 底栏点击时再从节点引用定位首个需补全的区域。等待下级弹层关闭后再处理，切换模式移除的区域跳过。 */
  function revealRequirement() {
    if (!blocker || resource) return;
    const sections = { title: top, window: windowFields, schedule: scheduleFields, people: peopleFields };
    sections[blocker.section].current?.scrollIntoView({ block: "start" });
  }
  /** 选中刚创建的额度选项后关闭子窗口并清除上次校验提示，保留标题、受众和其他关联。 */
  function applyResourceValue(value: string) {
    choosePlan(value);
    show(undefined);
    setInvalid("");
  }
  const draftTitle = direct && !form ? s("newBundle") : t(form ? "monthlyForms.editForm" : "monthlyForms.newForm");
  const instructions = canReview ? s("draftSteps") : t("monthlyForms.manualHint");
  const disabled = busy || !!blocker || !!resource || (!!draft.studio && plans.isLoading);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="monthly-surface max-h-[90vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>{saveBlueprint ? s(blueprint ? "reviseBundle" : "newReusable") : draftTitle}</DialogTitle>
          <DialogDescription>{saveBlueprint ? s("bundleInfo") : instructions}</DialogDescription>
        </DialogHeader>
        <fieldset ref={top} disabled={busy} className="min-w-0 space-y-5 scroll-mt-4">
          {saveBlueprint ? (
            <label className="grid gap-2 font-semibold text-sm">
              {s("bundleName")}
              <Input value={name} onChange={(e) => rename(e.target.value)} maxLength={80} />
            </label>
          ) : (
            !form &&
            bundles.length > 0 && (
              <label className="grid gap-2 text-sm font-medium rounded-xl bg-primary/5 p-4">
                {s("useBundle")}
                <MonthlySelect value={bundleID} onChange={(e) => applyBundle(e.target.value)}>
                  <option value="" disabled>
                    {s("chooseBundle")}
                  </option>
                  {bundles.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name}
                    </option>
                  ))}
                </MonthlySelect>
              </label>
            )
          )}
          <label className="grid gap-2 text-sm font-medium">
            {t("monthlyForms.titleField")}
            <Input value={draft.title} maxLength={200} onChange={(event) => change("title", event.target.value)} />
          </label>
          <label className="grid gap-2 text-sm font-medium">
            {t("monthlyForms.descriptionField")}
            <Textarea
              value={draft.description}
              rows={2}
              maxLength={4000}
              onChange={(event) => change("description", event.target.value)}
            />
          </label>
          {draft.studio ? (
            <div className="space-y-2">
              {!form?.template_id && organization.permissions.includes("cycle.confirm") && (
                <div className="grid grid-cols-2 rounded-xl bg-muted/60 p-1 text-sm">
                  {[false, true].map((value) => (
                    <label
                      key={String(value)}
                      className={
                        "flex items-center justify-center cursor-pointer gap-1.5 py-2.5 rounded-lg " +
                        (linked === value
                          ? "bg-background text-primary font-semibold shadow-sm"
                          : "text-muted-foreground")
                      }
                    >
                      <input
                        type="radio"
                        name="draft-kind"
                        checked={linked === value}
                        onChange={() => switchPurpose(value)}
                        className="accent-primary"
                      />
                      {s(value ? "withPeriod" : "surveyOnly")}
                    </label>
                  ))}
                </div>
              )}
              {!monthly && (
                <p className="text-sm text-muted-foreground">{s(form?.template_id ? "planLocked" : collectTip)}</p>
              )}
              {newLink && plan && !plan.spec.default && (
                <p role="alert" className="text-sm text-destructive">
                  {s("defaultRequired")}
                </p>
              )}
              {plans.isLoading && <p role="status">{t("monthlyForms.loading")}</p>}
              {plans.error && (
                <>
                  <MonthlyErrorNotice error={plans.error} />
                  <Button size="sm" variant="outline" onClick={() => plans.refetch()}>
                    {t("monthlyForms.retry")}
                  </Button>
                </>
              )}
            </div>
          ) : (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="grid gap-2 text-sm font-medium">
                  {t("monthlyForms.month")}
                  <Input type="month" value={draft.month} onChange={(event) => change("month", event.target.value)} />
                </label>
                <label className="grid gap-2 text-sm font-medium">
                  {t("monthlyForms.timezone")}
                  <Input value={draft.timezone} onChange={(event) => change("timezone", event.target.value)} />
                </label>
              </div>
              {organization.can_manage_roles && (
                <fieldset className="space-y-2">
                  <legend className="text-sm font-medium">{t("monthlyForms.distribution")}</legend>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {[false, true].map((linked) => (
                      <label
                        key={String(linked)}
                        className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 text-sm transition-colors ${Boolean(draft.linked) === linked ? "border-primary/60 bg-primary/5" : "hover:bg-muted/40"}`}
                      >
                        <input
                          type="radio"
                          name="distribution"
                          className="mt-1 accent-primary"
                          checked={Boolean(draft.linked) === linked}
                          onChange={() => change("linked", linked)}
                        />
                        <div>
                          <span className="font-medium">
                            {t(linked ? "monthlyForms.linked" : "monthlyForms.collectOnly")}
                          </span>
                          <p className="mt-1 text-xs leading-5 text-muted-foreground">
                            {t(linked ? "monthlyForms.linkedHint" : "monthlyForms.collectHint")}
                          </p>
                        </div>
                      </label>
                    ))}
                  </div>
                </fieldset>
              )}
              <FormCycleReuse
                organizationID={organization.id}
                accessToken={accessToken}
                onChange={setDraft}
                onBusyChange={setBusy}
                disabled={busy}
              />
            </>
          )}
          {!saveBlueprint && (
            <div ref={windowFields} className="rounded-xl border bg-muted/20 p-4 scroll-mt-4">
              <div className="grid gap-4 sm:grid-cols-2">
                {(
                  [
                    ["opens_at", "opensAt"],
                    ["closes_at", "closesAt"],
                    ["period_start", "periodStart"],
                    ["period_end", "periodEnd"],
                  ] as const
                )
                  .filter(([key]) => !draft.studio || !key.startsWith("period_"))
                  .map(([field, label]) => (
                    <label key={field} className="grid gap-2 text-sm font-medium">
                      {t(`monthlyForms.${label}`)}
                      <Input
                        type="datetime-local"
                        step="1"
                        value={draft[field]}
                        onChange={(event) => change(field, event.target.value)}
                      />
                    </label>
                  ))}
              </div>
              <p className="mt-3 text-xs leading-5 text-muted-foreground">
                {draft.studio
                  ? t("monthlyForms.studio.beijing")
                  : t("monthlyForms.utcHint", { timezone: draft.timezone })}
              </p>
            </div>
          )}
          {draft.studio && (!linked || monthly) && (
            <div ref={scheduleFields} className="scroll-mt-4 space-y-4">
              {linked && !saveBlueprint && (
                <GrantTiming
                  dates={dates}
                  choose={chooseDates}
                  month={selectedMonth}
                  current={currentMonth}
                  chooseMonth={(value) => {
                    setMonth(value);
                    setInvalid("");
                  }}
                  period={readyPeriod}
                  invalid={tooLate}
                />
              )}
              <DraftGroup
                options={options}
                template={template}
                choosePlan={choosePlan}
                linked={linked}
                manageOptions={
                  covers(organization, "cycle.confirm") || covers(organization, "form.write")
                    ? () => show("options")
                    : undefined
                }
                plan={plan}
                customize={editSurveyChoices}
              />
              {linked && !saveBlueprint && (
                <GrantSwitches
                  rules={rules}
                  choose={setRules}
                  until={until}
                  setUntil={setUntil}
                  invalid={invalidLimit}
                />
              )}
            </div>
          )}
          {draft.studio && linked && !monthly && (
            <div ref={scheduleFields} className="scroll-mt-4">
              <DraftPeriod
                reusable={!!saveBlueprint}
                {...{
                  newLink,
                  ranges,
                  period,
                  periodKey,
                  manual: directDates ? manual : undefined,
                  setManual,
                  manageOptions: covers(organization, "cycle.confirm") ? () => show("options") : undefined,
                  choosePeriod: (value: string) => {
                    choosePeriod(value);
                    setInvalid("");
                  },
                  begins,
                  ends,
                  tooLate,
                  canBind,
                  template,
                  choosePlan,
                  options,
                  until,
                  setUntil,
                  invalidLimit,
                  form,
                  plan,
                  draft,
                }}
              />
            </div>
          )}
          {!(draft.studio && (linked || plan)) && (
            <DraftChoices draft={draft} locked={!!form?.template_id} change={change} setDraft={setDraft} />
          )}
          <fieldset ref={peopleFields} className="min-w-0 space-y-3 scroll-mt-4">
            <legend className="mb-2 text-sm font-semibold">{t("monthlyForms.teamScope")}</legend>
            {draft.studio && plans.data && (
              <PeoplePresets
                list={plans.data.templates.filter((t) => t.kind === "audience")}
                scope={{ team_ids: selectedTeams, user_ids: individuals ? draft.user_ids ?? [] : [] }}
                count={recipients.length}
                invalid={audience.invalid}
                reload={plans.refetch}
                accessToken={accessToken}
                org={organization.id}
                onBusy={setBusy}
                onApply={applyAudience}
              />
            )}
            <AudiencePicker
              selection={audience}
              allowIndividuals={!!(draft.studio || draft.linked)}
              setSpecificTeams={setSpecificTeams}
              chooseIndividuals={chooseIndividuals}
              change={change}
              setSearch={setSearch}
            />
          </fieldset>
          {draft.studio &&
            plans.data &&
            (!monthly || saveBlueprint || rules.change) &&
            organization.permissions.includes("workflow.manage") && (
              <DraftFlows
                data={plans.data}
                form={form?.id ?? ""}
                linked={linked}
                teams={selectedTeams}
                choices={activeFlows}
                onChange={setApprovals}
              />
            )}
          {draft.linked && !draft.studio && (
            <p className="rounded-lg border border-primary/20 bg-primary/5 px-3 py-2 text-xs leading-5">
              {t("monthlyForms.enrollmentHint")}
            </p>
          )}
        </fieldset>
        <div className="sticky -bottom-6 z-sticky -mx-6 -mb-6 space-y-2 border-t bg-background px-4 py-3 sm:px-6">
          <MonthlyErrorNotice error={error} />
          {invalid && (
            <p role="alert" className="text-sm text-destructive">
              {t(`monthlyForms.validation.${invalid}`)}
            </p>
          )}
          <DialogFooter className="flex-row flex-wrap items-center justify-end">
            {blocker && !plans.isLoading && (
              <button
                type="button"
                className="mr-auto py-1 text-left text-sm font-medium text-primary underline-offset-4 hover:underline max-sm:w-full"
                onClick={revealRequirement}
              >
                <span aria-hidden>↑ </span>
                {s(blocker.key)}
              </button>
            )}
            <Button variant="ghost" disabled={busy} onClick={onClose}>
              {t("monthlyForms.cancel")}
            </Button>
            <Button variant={canReview ? "outline" : "default"} disabled={disabled} onClick={() => save()}>
              {saveBlueprint && !busy ? s("saveBundle") : t(busy ? "monthlyForms.pending" : "monthlyForms.saveDraft")}
            </Button>
            {canReview && (
              <Button disabled={disabled} onClick={() => save(true)}>
                {s("reviewPublish")}
              </Button>
            )}
          </DialogFooter>
        </div>
        {resource && (
          <PlanResources
            org={organization}
            token={accessToken}
            resource={resource}
            close={() => show(undefined)}
            onPlan={applyResourceValue}
            survey={!linked}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
