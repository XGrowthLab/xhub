"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Plus, Trash2 } from "lucide-react";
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
import { DraftPeriod } from "./DraftPeriod";
import {
  currentFlows,
  calendarRanges,
  latestTemplates,
  selectWindow,
  type Template,
  useStudioText,
  covers,
} from "./studio";
import { collectionWindow } from "./formState";
import { wallInput, wallISO } from "./zone";
import { formWriteScope, makeFormDraft, nextOptionID, validateFormDraft, type FormDraft } from "./formState";
import type { MonthlyForm, MonthlyOrganization } from "./types";

/** 月度草稿编辑对话框；接收当前组织、可选草稿、会话与完成/取消回调，返回完整单选题编辑器。
 * 保存前验证日期及选项，成功才调用 onSaved；用户输入保持原文，错误保留草稿，不改变预算。 */
export default function MonthlyFormEditor({
  organization,
  form,
  accessToken,
  onSaved,
  onClose,
  blueprint,
  initialStart = "",
  saveBlueprint,
}: {
  blueprint?: Template;
  initialStart?: string;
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
  const [periodKey, choosePeriod] = useState(initialStart || (preset?.plan_id ? preset.period_start : ""));
  const [bundleID, setBundle] = useState(blueprint?.id ?? "");
  const [individuals, chooseIndividuals] = useState(!!(form ?? preset)?.user_ids?.length);
  const { s } = useStudioText();
  const [linked, linkPeriod] = useState(!!(form?.template_id || preset?.plan_id || initialStart));
  const [until, setUntil] = useState(preset?.draft_until ? wallInput(preset.draft_until, "Asia/Shanghai") : "");
  const [approvals, setApprovals] = useState<Record<string, string>>(() =>
    Object.fromEntries(Object.entries(preset?.approvals ?? {}).map(([kind, r]) => [kind, r.template])),
  );
  const [template, choosePlan] = useState(preset?.plan_id ?? "");
  const plans = useQuery({
    queryKey: ["cycle-studio", accessToken, organization.id],
    queryFn: () => monthlyAPI.studio(accessToken, organization.id),
    enabled: form?.studio !== false,
    retry: false,
  });
  const options = plans.data?.templates?.filter((item) => item.kind === "plan") ?? [];
  const plan = options.find((item) => item.id === template);
  const teamsByID = new Map(organization.teams.map((team) => [team.id, team.name]));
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
      initial.studio = true;
      initial.options = initial.options.map((o) => ({ ...o, amount_usd: null }));
      initial.default_option_id = "";
      initial.timezone = "Asia/Shanghai";
      initial.opens_at = wallInput(new Date().toISOString(), initial.timezone);
      const today = initial.opens_at.slice(0, 10);
      const next = new Date(today + "T00:00:00Z");
      next.setUTCMonth(next.getUTCMonth() + 1, 0);
      initial.closes_at = next.toISOString().slice(0, 10) + "T23:59";
    }
    if (!form && !scope.all) initial.team_ids = scope.teams.map((team) => team.id);
    if (preset) return { ...initial, ...copyBundle(preset) };
    return initial;
  });
  const [specificTeams, setSpecificTeams] = useState(Boolean((form ?? preset)?.team_ids?.length) || !scope.all);
  const participants = (organization.members ?? []).filter(
    (person) => !specificTeams || draft.team_ids.includes(person.team_id ?? ""),
  );
  const [search, setSearch] = useState("");
  const inTeam = new Set(participants.map((m) => m.id));
  const stale = draft.user_ids?.filter((id) => !inTeam.has(id)) ?? [];
  const selectedPeople = new Set(draft.user_ids ?? []);
  const recipients = individuals ? participants.filter((p) => selectedPeople.has(p.id)) : participants;
  const missingPeople = individuals && !recipients.length;
  const matches = participants.filter((p) =>
    [p.name, p.email, p.id, teamsByID.get(p.team_id ?? "")].some((x) =>
      x?.toLowerCase().includes(search.trim().toLowerCase()),
    ),
  );
  const selectedTeams = specificTeams ? draft.team_ids : [];
  const canBind = selectedTeams.length
    ? selectedTeams.every((id) => covers(organization, "cycle.confirm", id))
    : covers(organization, "cycle.confirm");
  const ranges = calendarRanges(plans.data);
  const period = selectWindow(ranges, periodKey);
  const activeFlows = currentFlows(approvals, plans.data?.templates ?? []);
  const bundles = latestTemplates(plans.data?.templates ?? [], "bundle");
  /** 套用完整方案并清除前一份草稿的所有关联。过期时间保持原样供用户显式修改，不自动换到新周期。 */
  function applyBundle(id: string) {
    const b = bundles.find((t) => t.id === id)?.spec.bundle;
    if (!b) return;
    setBundle(id);
    setDraft((current) => ({ ...current, ...copyBundle(b) }));
    setSpecificTeams(!!b.team_ids?.length);
    chooseIndividuals(!!b.user_ids?.length);
    linkPeriod(!!b.plan_id);
    choosePlan(b.plan_id ?? "");
    choosePeriod(b.plan_id ? b.period_start : "");
    setUntil(b.draft_until ? wallInput(b.draft_until, "Asia/Shanghai") : "");
    setApprovals(Object.fromEntries(Object.entries(b.approvals ?? {}).map(([kind, r]) => [kind, r.template])));
    setInvalid("");
    setError(null);
    setSearch("");
  }

  const newLink = linked && !form?.template_id;
  const planMissing = newLink && (!canBind || !plan?.spec.default || !period?.next || !period?.end);
  const limitTime = until ? wallISO(until, "Asia/Shanghai") : undefined;
  const invalidLimit =
    newLink &&
    !!until &&
    (!limitTime ||
      !period?.next ||
      !period?.end ||
      Date.parse(limitTime) < Date.parse(period.next) ||
      Date.parse(limitTime) > Date.parse(period.end));
  const tooLate = !!(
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
  const change = <K extends keyof FormDraft>(key: K, value: FormDraft[K]) =>
    setDraft((current) => ({ ...current, [key]: value }));

  /** 提交合法草稿；无参数，返回保存 Promise。版本冲突或授权失败保留原输入，避免用户丢失编辑。 */
  const save = async () => {
    if (planMissing || invalidLimit || tooLate) return;
    let data = form?.template_id ? draft : collectionWindow(draft);
    if (newLink && plan?.spec.options && period?.next && period.end) {
      const start = wallInput(period.next, draft.timezone);
      data = {
        ...data,
        options: plan.spec.options,
        default_option_id: plan.spec.default ?? "",
        month: start.slice(0, 7),
        period_start: start,
        period_end: wallInput(period.end, draft.timezone),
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
        ...(newLink ? { plan_id: plan?.id, draft_until: limitTime || undefined } : {}),
        approvals: draftApprovals(linked, form?.id ?? "", plans.data, activeFlows),
        ...(form?.template_id ? { linked: false } : {}),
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
      onSaved(result.form);
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className="monthly-surface max-h-[90vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            {saveBlueprint
              ? s(blueprint ? "reviseBundle" : "newBundle")
              : t(form ? "monthlyForms.editForm" : "monthlyForms.newForm")}
          </DialogTitle>
          <DialogDescription>{saveBlueprint ? s("bundleInfo") : t("monthlyForms.manualHint")}</DialogDescription>
        </DialogHeader>
        <MonthlyErrorNotice error={error} />
        {invalid && (
          <p role="alert" className="text-sm text-destructive">
            {t(`monthlyForms.validation.${invalid}`)}
          </p>
        )}
        <fieldset disabled={busy} className="space-y-5">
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
                        onChange={() => linkPeriod(value)}
                        className="accent-primary"
                      />
                      {s(value ? "withPeriod" : "surveyOnly")}
                    </label>
                  ))}
                </div>
              )}
              <p className="text-sm text-muted-foreground">{s(form?.template_id ? "planLocked" : collectTip)}</p>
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
          <div className="rounded-xl border bg-muted/20 p-4">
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
          {draft.studio && linked && (
            <DraftPeriod
              {...{
                newLink,
                ranges,
                period,
                periodKey,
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
          )}
          {!(draft.studio && linked) && (
            <fieldset className="space-y-3" disabled={!!form?.template_id}>
              <legend className="mb-2 text-sm font-semibold">{t("monthlyForms.options")}</legend>
              <p className="text-xs text-muted-foreground">
                {t(draft.studio ? "monthlyForms.studio.optionTip" : "monthlyForms.amountHint")}
              </p>
              {draft.studio && (
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    checked={!draft.default_option_id}
                    onChange={() => change("default_option_id", "")}
                  />
                  {t("monthlyForms.studio.noDefaultYet")}
                </label>
              )}
              {draft.options.map((option, index) => (
                <div key={option.id} className="rounded-xl border p-3">
                  <div
                    className={
                      draft.studio
                        ? "grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]"
                        : "grid gap-3 sm:grid-cols-[minmax(0,1fr)_140px_140px_auto]"
                    }
                  >
                    <label className="grid gap-2 text-sm">
                      {t("monthlyForms.optionLabel", { index: index + 1 })}
                      <Input
                        value={option.label}
                        maxLength={200}
                        onChange={(event) =>
                          change(
                            "options",
                            draft.options.map((item) =>
                              item.id === option.id ? { ...item, label: event.target.value } : item,
                            ),
                          )
                        }
                      />
                    </label>
                    <label className="grid gap-2 text-sm">
                      {draft.studio
                        ? t("monthlyForms.studio.usd")
                        : t("monthlyForms.optionAmount", { index: index + 1 })}
                      <Input
                        type="number"
                        min="0"
                        step="0.01"
                        value={option.amount_usd ?? ""}
                        onChange={(event) =>
                          change(
                            "options",
                            draft.options.map((item) =>
                              item.id === option.id
                                ? { ...item, amount_usd: event.target.value === "" ? null : Number(event.target.value) }
                                : item,
                            ),
                          )
                        }
                      />
                    </label>
                    {draft.studio ? (
                      <>
                        {(["note", "reimbursement_text"] as const).map((field) => (
                          <label key={field} className="grid gap-2 text-sm">
                            {t("monthlyForms.studio." + field)}
                            <Input
                              value={option[field] || ""}
                              maxLength={field === "note" ? 500 : 300}
                              onChange={(e) =>
                                change(
                                  "options",
                                  draft.options.map((o) =>
                                    o.id === option.id ? { ...o, [field]: e.target.value } : o,
                                  ),
                                )
                              }
                            />
                          </label>
                        ))}
                      </>
                    ) : (
                      <label className="grid gap-2 text-sm">
                        {t("monthlyForms.optionReimburse", { index: index + 1 })}
                        <Input
                          type="number"
                          min="0"
                          step="any"
                          value={option.reimbursement_usd ?? ""}
                          onChange={(event) =>
                            change(
                              "options",
                              draft.options.map((item) =>
                                item.id === option.id
                                  ? {
                                      ...item,
                                      reimbursement_usd: event.target.value === "" ? null : Number(event.target.value),
                                    }
                                  : item,
                              ),
                            )
                          }
                        />
                      </label>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="self-end text-muted-foreground sm:col-start-3 sm:row-start-1 hover:text-destructive"
                      disabled={draft.options.length <= 1}
                      aria-label={t("monthlyForms.removeOption", { index: index + 1 })}
                      onClick={() => {
                        const remaining = draft.options.filter((item) => item.id !== option.id);
                        setDraft((current) => ({
                          ...current,
                          options: remaining,
                          default_option_id:
                            current.default_option_id === option.id ? remaining[0].id : current.default_option_id,
                        }));
                      }}
                    >
                      <Trash2 aria-hidden className="size-4" />
                    </Button>
                  </div>
                  <label className="mt-3 flex items-center gap-2 text-sm text-muted-foreground">
                    <input
                      type="radio"
                      name="default-option"
                      checked={draft.default_option_id === option.id}
                      onChange={() => change("default_option_id", option.id)}
                      className="accent-primary"
                    />
                    {t("monthlyForms.optionDefault", { index: index + 1 })}
                  </label>
                </div>
              ))}
              <Button
                type="button"
                variant="outline"
                disabled={draft.options.length >= 20}
                onClick={() =>
                  change("options", [
                    ...draft.options,
                    { id: nextOptionID(draft.options), label: "", amount_usd: null },
                  ])
                }
              >
                <Plus className="size-4" aria-hidden />
                {t("monthlyForms.addOption")}
              </Button>
            </fieldset>
          )}
          <fieldset className="space-y-3">
            <legend className="mb-2 text-sm font-semibold">{t("monthlyForms.teamScope")}</legend>
            {draft.studio && plans.data && (
              <PeoplePresets
                list={plans.data.templates.filter((t) => t.kind === "audience")}
                scope={{ team_ids: selectedTeams, user_ids: individuals ? draft.user_ids ?? [] : [] }}
                count={recipients.length}
                invalid={missingPeople || !!stale.length || (specificTeams && !selectedTeams.length)}
                reload={plans.refetch}
                accessToken={accessToken}
                org={organization.id}
                onBusy={setBusy}
                onApply={applyAudience}
              />
            )}
            {!scope.all && <p className="text-xs text-muted-foreground">{t("monthlyForms.writeScopeHint")}</p>}
            <label className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="team-scope"
                checked={!specificTeams}
                disabled={!scope.all}
                onChange={() => setSpecificTeams(false)}
                className="accent-primary"
              />
              {t("monthlyForms.allTeams")}
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="team-scope"
                checked={specificTeams}
                onChange={() => setSpecificTeams(true)}
                className="accent-primary"
              />
              {t("monthlyForms.specificTeams")}
            </label>
            {specificTeams && (
              <div className="grid max-h-40 gap-2 overflow-y-auto rounded-lg border p-3 sm:grid-cols-2">
                {scope.teams.map((team) => (
                  <label key={team.id} className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="accent-primary"
                      checked={draft.team_ids.includes(team.id)}
                      onChange={(event) =>
                        change(
                          "team_ids",
                          event.target.checked
                            ? [...draft.team_ids, team.id]
                            : draft.team_ids.filter((id) => id !== team.id),
                        )
                      }
                    />
                    {team.name}
                  </label>
                ))}
              </div>
            )}
          </fieldset>
          {(draft.linked || draft.studio) && stale.length > 0 && (
            <div
              role="alert"
              className="rounded-lg border border-amber-400/40 bg-amber-50/60 p-3 text-sm dark:bg-amber-950/30"
            >
              {t("monthlyForms.studio.stalePicks", { count: stale.length })}
              <Button
                variant="outline"
                type="button"
                className="ml-2"
                onClick={() =>
                  change(
                    "user_ids",
                    (draft.user_ids ?? []).filter((id) => inTeam.has(id)),
                  )
                }
              >
                {t("monthlyForms.studio.clearStale")}
              </Button>
            </div>
          )}
          {(draft.linked || draft.studio) && participants.length > 0 && (
            <details className="rounded-lg border p-3 text-sm" open>
              <summary className="cursor-pointer font-medium">
                {t("monthlyForms.memberScope")} ·{" "}
                {t("monthlyForms.studio.teamsCount", {
                  teams: new Set(recipients.map((p) => p.team_id)).size,
                  n: recipients.length,
                })}
              </summary>
              <div className="my-3 flex flex-wrap gap-4">
                <label className="flex items-center gap-1.5">
                  <input
                    type="radio"
                    name="people-mode"
                    checked={!individuals}
                    onChange={() => {
                      chooseIndividuals(false);
                      change("user_ids", []);
                    }}
                  />
                  {t("monthlyForms.studio.scopeEveryone")}
                </label>
                <label className="flex items-center gap-1.5">
                  <input
                    type="radio"
                    name="people-mode"
                    checked={individuals}
                    onChange={() => chooseIndividuals(true)}
                  />
                  {t("monthlyForms.studio.scopePeople")}
                </label>
              </div>
              {individuals && (
                <div className="mb-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <span>{t("monthlyForms.studio.pickCount", { n: recipients.length, matches: matches.length })}</span>
                  {recipients.slice(0, 5).map((m) => (
                    <span className="rounded-md bg-muted px-2 py-1" key={m.id}>
                      {m.name} · {teamsByID.get(m.team_id ?? "")}
                    </span>
                  ))}
                </div>
              )}
              {missingPeople && (
                <p role="alert" className="mb-2 text-sm text-amber-700 dark:text-amber-400">
                  {t("monthlyForms.studio.scopeRequired")}
                </p>
              )}
              <Input
                aria-label={t("monthlyForms.studio.teamAndEmail")}
                placeholder={t("monthlyForms.studio.teamAndEmail")}
                type="search"
                className="mb-3"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              {matches.length === 0 && (
                <p role="status" className="text-xs text-muted-foreground">
                  {t("monthlyForms.studio.noMatch")}
                </p>
              )}
              <div className="grid max-h-40 gap-2 overflow-auto sm:grid-cols-2">
                {matches.map((person) => (
                  <label className="flex min-w-0 items-start gap-2" key={person.id}>
                    <input
                      className="mt-1 accent-primary"
                      type="checkbox"
                      checked={draft.user_ids?.includes(person.id) ?? false}
                      onChange={(e) => {
                        chooseIndividuals(true);
                        change(
                          "user_ids",
                          e.target.checked
                            ? [...(draft.user_ids ?? []), person.id]
                            : (draft.user_ids ?? []).filter((id) => id !== person.id),
                        );
                      }}
                    />
                    <div className="min-w-0 break-words">
                      <span className="font-medium">{person.name}</span>{" "}
                      <span className="inline-block rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                        {teamsByID.get(person.team_id ?? "") || t("budgetCycles.unknownTeam")}
                      </span>
                      <div className="break-all text-xs text-muted-foreground">{person.email}</div>
                    </div>
                  </label>
                ))}
              </div>
            </details>
          )}
          {draft.studio && plans.data && organization.permissions.includes("workflow.manage") && (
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
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            {t("monthlyForms.cancel")}
          </Button>
          <Button
            disabled={
              busy ||
              (!!saveBlueprint && !name.trim()) ||
              planMissing ||
              invalidLimit ||
              tooLate ||
              missingPeople ||
              ((draft.linked || draft.studio) && stale.length > 0)
            }
            onClick={save}
          >
            {saveBlueprint && !busy ? s("saveBundle") : t(busy ? "monthlyForms.pending" : "monthlyForms.saveDraft")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
