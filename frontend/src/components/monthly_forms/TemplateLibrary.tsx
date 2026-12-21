"use client";
import { surveyOptions } from "./credit";
import { grantOption, optionDraft, teamColumn, teamTotal, type OptionDraft } from "./teamExtra";
import { PresetRemoval } from "./PresetRemoval";
import { ChoiceName, displayChoices } from "./PlanPresentation";
import { useState } from "react";
import { Layers, Route, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MonthlySelect } from "./MonthlyControls";
import { FlowDifference } from "./FlowDifference";
import {
  useStudioText,
  covers,
  latestTemplates,
  reviewerNames,
  reviewerKind,
  versionFor,
  box,
  column,
  hint,
  type Operations,
  type Step,
  type Template,
} from "./studio";
import type { MonthlyForm, MonthlyOption } from "./types";

/** 新空节点按单人审批，提交前必须明确选择人员或负责人，禁止无节点通过。 */
function blankStep(): Step {
  return {
    name: "",
    mode: "single",
    lead: false,
    reviewers: [],
  };
}
/** 生成独立选项对象，未决定的池规则保持关闭，不能以 0 冒充未配置。 */
function blankOption(id: string): MonthlyOption {
  return { id, label: "", amount_usd: null };
}
/** 复选成员。按组织授权上下文渲染姓名，按编号保存，重名时通过邮箱区分。 */
function People({
  org,
  ids,
  select,
  label,
}: {
  org: Operations["org"];
  ids: string[];
  select: (next: string[]) => void;
  label: string;
}) {
  const [query, setQuery] = useState("");
  const { s: translate } = useStudioText();
  return (
    <div role="group" aria-label={label} className="space-y-2 min-w-0 rounded-xl border bg-background p-3">
      <div className="flex gap-2 items-center font-medium">
        {label}
        <span className="rounded-md bg-muted px-2 text-xs tabular-nums">{ids.length}</span>
      </div>
      <Input
        type="search"
        placeholder={translate("find")}
        aria-label={translate("credits.reviewerSearch", { label })}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className="grid max-h-36 gap-1 overflow-auto">
        {org.members
          ?.filter((m) =>
            (m.name + " " + m.email + " " + m.id + " " + (org.teams.find((t) => t.id === m.team_id)?.name ?? ""))
              .toLowerCase()
              .includes(query.trim().toLowerCase()),
          )
          .map((m) => (
            <label key={m.id} className="flex items-center gap-2 rounded-md px-1 py-1.5 hover:bg-muted">
              <input
                type="checkbox"
                checked={ids.includes(m.id)}
                onChange={(e) => select(e.target.checked ? [...ids, m.id] : ids.filter((id) => id !== m.id))}
              />
              <span className="grid min-w-0 flex-1 break-words">
                {m.name}{" "}
                <small className="flex flex-wrap gap-x-2 text-muted-foreground" title={m.email}>
                  <span>{org.teams.find((t) => t.id === m.team_id)?.name}</span>
                  <span className="truncate">{m.email}</span>
                </small>
              </span>
            </label>
          ))}
      </div>
    </div>
  );
}
/** 编辑节点名称、审批人与通过方式，保存动作只创建新版本，不影响已提交单据。 */
function StepEditor({
  step,
  org,
  onEdit,
}: {
  step: Step;
  org: Operations["org"];
  onEdit: (patch: Partial<Step>) => void;
}) {
  const { s: translate } = useStudioText();
  return (
    <>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className={column}>
          {translate("node")}
          <Input required maxLength={80} value={step.name} onChange={(e) => onEdit({ name: e.target.value })} />
        </label>
        <label className={column}>
          {translate("mode")}
          <MonthlySelect value={step.mode} onChange={(e) => onEdit({ mode: e.target.value })}>
            {["single", "all", "any"].map((mode) => (
              <option value={mode} key={mode}>
                {translate(mode)}
              </option>
            ))}
          </MonthlySelect>
        </label>
        <label className={column}>
          {translate("credits.assignee")}
          <MonthlySelect
            value={reviewerKind(step)}
            onChange={(e) =>
              onEdit({ org_admin: e.target.value === "org", lead: e.target.value === "team", reviewers: [] })
            }
          >
            <option value="named">{translate("credits.named")}</option>
            <option value="team">{translate("credits.lead")}</option>
            <option value="org">{translate("credits.orgAdmin")}</option>
          </MonthlySelect>
        </label>
      </div>
      {(step.lead || step.org_admin) && step.mode !== "single" && (
        <p className="text-sm text-muted-foreground">{translate("credits.multiReview")}</p>
      )}
      <div className="grid gap-3">
        {!step.lead && !step.org_admin && (
          <People
            label={translate("reviewers")}
            org={org}
            ids={step.reviewers ?? []}
            select={(reviewers) => onEdit({ reviewers })}
          />
        )}
      </div>
    </>
  );
}
/** 在当前有权查看的模板中按名称、节点或选项查找，每页展示四个版本。过滤或刷新后将页码限制在有效范围内，不修改源数组。 */
export function libraryPage(list: Template[], term: string, page: number) {
  const query = term.trim().toLowerCase();
  const matches = list.filter((t) =>
    [t.name, ...(t.spec.steps ?? []).map((n) => n.name), ...(t.spec.options ?? []).map((o) => o.label)].some((text) =>
      text.toLowerCase().includes(query),
    ),
  );
  const count = Math.max(1, Math.ceil(matches.length / 4));
  const current = Number.isInteger(page) ? Math.max(0, Math.min(page, count - 1)) : 0;
  return { items: matches.slice(current * 4, current * 4 + 4), count, current };
}

/** 管理选项时并排核对个人额度与团队额外可分配额度，历史不足额的组仍标明原计入额。spec 是当前组的只读快照。
 * 未设置团队计入时隐藏整列；金额缺失时不伪装为零，默认项使用单独标签。 */
function OptionAmounts({ spec }: { spec: Template["spec"] }) {
  const { s, money } = useStudioText();
  const options = spec.options ?? [];
  const codes = displayChoices(options);
  const amounts = options.some((o) => o.amount_usd != null);
  const { label, values } = teamColumn(options);
  const team = values.some((n) => n != null);
  if (!options.length) return null;
  return (
    <table className="w-full table-fixed mt-2 text-sm text-right tabular-nums">
      <thead className="text-muted-foreground text-xs">
        <tr>
          <th scope="col" className="py-2 text-left w-[46%] font-medium">
            {s("choiceHeading")}
          </th>
          {amounts && (
            <th scope="col" className="pl-1 font-medium">
              {s("optionPersonal")}
            </th>
          )}
          {team && (
            <th scope="col" className="pl-1 font-medium">
              {s(label)}
            </th>
          )}
        </tr>
      </thead>
      <tbody>
        {options.map((o, i) => (
          <tr key={o.id} className="border-t border-border/60 [overflow-wrap:anywhere]">
            <th scope="row" className="py-2 text-left">
              <span className="flex flex-wrap items-center gap-x-1.5 gap-y-1">
                <ChoiceName choice={codes[i]} />
                {o.id === spec.default && (
                  <span className="rounded-md px-1.5 py-0.5 bg-emerald-500/10 text-xs font-medium text-emerald-800 dark:text-emerald-300">
                    {s("def")}
                  </span>
                )}
              </span>
            </th>
            {amounts && <td className="pl-1 font-semibold">{o.amount_usd == null ? "—" : money(o.amount_usd)}</td>}
            {team && <td className="pl-1">{values[i] == null ? "—" : money(values[i])}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** 通过当前组织和已授权名单编辑选项或审批流程，提交失败保留输入。变更不改动既有方案和已提交的申请。 */
export function TemplateLibrary({
  org,
  data,
  send,
  forms,
  kind,
  survey,
}: { kind: "plan" | "flow"; survey?: boolean } & Operations) {
  const { s: translate, money: formatAmount } = useStudioText(),
    plan = kind === "plan";
  const canGrant = covers(org, "cycle.confirm") || org.can_manage_roles;
  const [money, monetary] = useState(canGrant && !survey);
  const list = latestTemplates(data.templates, kind).filter(
    (item) => !plan || canGrant || item.spec.options?.every((o) => o.amount_usd == null),
  );
  const [term, search] = useState(""),
    [page, move] = useState(0);
  const slice = libraryPage(list, term, page);
  const [editing, edit] = useState(false),
    [base, pick] = useState<Template>(),
    [name, rename] = useState("");
  const [steps, setSteps] = useState<Step[]>([]),
    [options, setOptions] = useState<OptionDraft[]>([]),
    [def, setDefault] = useState("A"),
    [pool, setPool] = useState(false);
  const version = versionFor(list, name, base);
  /** 编辑表单提交时阻止默认跳转；仅发放模式合并个人与团队额外金额，纯收集不发送金额。校验或接口失败时保留输入。 */
  async function saveTemplate(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (invalid || version < 0) return;
    const spec = plan
      ? {
          options: money ? options.map((o) => grantOption(o, pool)) : surveyOptions(options),
          default: def,
        }
      : { steps };
    const command = {
      action: "template",
      kind,
      version,
      name: name.trim(),
      spec,
      ...(plan && base ? { id: base.id, version: base.version } : {}),
    };
    if (await send(command)) edit(false);
  }
  /** 新建或编辑时从模板 t 或表单 source 复制选项；将含个人的团队计入额拆为差额，不改动原快照。 */
  function begin(t?: Template, source?: MonthlyForm) {
    edit(true);
    pick(t);
    rename(t?.name ?? source?.title ?? "");
    setSteps(
      t?.spec.steps?.map((step) => ({
        ...step,
      })) ?? [blankStep()],
    );
    const choices = t?.spec.options ?? source?.options ?? [blankOption("A"), blankOption("B")];
    monetary(canGrant && (t || source ? choices.some((o) => o.amount_usd != null) : !survey));
    setOptions(choices.map(optionDraft));
    setPool(choices[0]?.pool_usd != null);
    setDefault(t?.spec.default ?? source?.default_option_id ?? "A");
  }
  const drafts = forms.filter((f) => f.studio && f.status === "draft" && !f.linked);
  const invalid = plan
    ? !options.some((o) => o.id === def) ||
      options.some((o) => !o.label.trim() || (money && teamTotal(o.amount_usd, pool ? o.extra : 0) == null))
    : steps.some(
        (st) =>
          !st.name.trim() ||
          (!st.lead && !st.org_admin && (st.mode === "single" ? st.reviewers.length !== 1 : st.reviewers.length < 2)),
      );
  return (
    <section className={box}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="flex items-center gap-2 text-base font-semibold">
          {plan ? <Layers size={19} className="text-primary" /> : <Route size={19} className="text-primary" />}
          {translate(plan ? "savedOptions" : "flowStepOne")}
          <span className="text-xs text-muted-foreground">{list.length}</span>
        </h3>
        {!editing && (
          <Button variant={plan ? "default" : "outline"} size="sm" onClick={() => begin()}>
            <Plus size={16} />
            {translate("new" + kind)}
          </Button>
        )}
      </div>
      {!plan && <p className={hint}>{translate("flowTip")}</p>}
      {plan && drafts.length > 0 && (
        <label className={column}>
          {translate("import")}
          <MonthlySelect
            value=""
            onChange={(e) =>
              begin(
                undefined,
                drafts.find((d) => d.id === e.target.value),
              )
            }
          >
            <option disabled value="">
              {translate("choose")}
            </option>
            {drafts.map((d) => (
              <option key={d.id} value={d.id}>
                {d.title}
              </option>
            ))}
          </MonthlySelect>
        </label>
      )}
      {!editing && (
        <>
          {!!list.length && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Input
                className="max-w-sm"
                type="search"
                value={term}
                placeholder={translate(plan ? "findPlan" : "findFlow")}
                aria-label={translate(plan ? "findPlan" : "findFlow")}
                onChange={(e) => {
                  search(e.target.value);
                  move(0);
                }}
              />
              {slice.count > 1 && (
                <div className="flex items-center gap-2 text-xs">
                  <Button size="sm" variant="outline" disabled={!slice.current} onClick={() => move(slice.current - 1)}>
                    {translate("previousPage")}
                  </Button>
                  {slice.current + 1} / {slice.count}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={slice.current + 1 >= slice.count}
                    onClick={() => move(slice.current + 1)}
                  >
                    {translate("nextPage")}
                  </Button>
                </div>
              )}
            </div>
          )}
          {list.length > 0 && !slice.items.length && (
            <p role="status" className={hint}>
              {translate("emptySearch")}
            </p>
          )}
          <div className="grid gap-3 md:grid-cols-2">
            {slice.items.map((t) => (
              <div key={t.id} className="min-w-0 rounded-xl border bg-muted/15 p-3">
                <div className="flex items-center gap-2">
                  <b className="min-w-0 flex-1 break-words">{t.name}</b>
                  <Button size="sm" variant={plan ? "outline" : "ghost"} onClick={() => begin(t)}>
                    {translate(plan ? "editPreset" : "editFlow")}
                  </Button>
                  {plan && (
                    <PresetRemoval
                      name={t.name}
                      remove={() => {
                        const deletion = { action: "remove_template", kind: "plan", id: t.id, version: t.version };
                        void send(deletion);
                      }}
                    />
                  )}
                </div>
                {plan ? (
                  <OptionAmounts spec={t.spec} />
                ) : (
                  <p className={hint}>
                    {t.spec.steps?.map((node, index) => (
                      <span key={index} className="mt-2 flex flex-wrap items-center gap-2">
                        <span className="font-medium text-foreground">{node.name}</span>
                        <span className="rounded-md bg-muted px-2 py-1 text-xs">{translate(node.mode)}</span>
                      </span>
                    ))}
                  </p>
                )}
              </div>
            ))}
          </div>
        </>
      )}
      {editing && (
        <form className="space-y-4 rounded-xl border border-primary/30 p-4" onSubmit={saveTemplate}>
          <label className={column}>
            {translate(plan ? "optionName" : "name")}
            <Input required autoFocus value={name} maxLength={80} onChange={(e) => rename(e.target.value)} />
          </label>
          {base && !plan && version >= 0 && (
            <p role="status" className="inline-flex rounded-lg bg-primary/5 text-primary px-3 py-2 text-sm">
              {translate(name.trim() === base.name ? "reviseVersion" : "copyVersion", { n: version + 1 })}
            </p>
          )}
          {version < 0 && <p role="alert">{translate("duplicate")}</p>}
          {plan ? (
            <>
              {canGrant && (
                <div
                  role="group"
                  aria-label={translate("credits.choicePurpose")}
                  className="flex flex-wrap gap-1 rounded-xl bg-muted/50 p-1"
                >
                  {[false, true].map((flag) => (
                    <Button
                      type="button"
                      key={String(flag)}
                      variant="ghost"
                      className="flex-1 aria-pressed:bg-background aria-pressed:text-primary aria-pressed:shadow-sm"
                      aria-pressed={money === flag}
                      onClick={() => monetary(flag)}
                    >
                      {translate(flag ? "credits.withMoney" : "credits.noMoney")}
                    </Button>
                  ))}
                </div>
              )}
              {money && (
                <div className="flex flex-wrap items-center gap-3 text-sm">
                  <label className="inline-flex items-center gap-2">
                    <input type="checkbox" checked={pool} onChange={(e) => setPool(e.target.checked)} />
                    {translate("credits.extraTeam")}
                  </label>
                  {pool && <span className={hint}>{translate("credits.poolHelp")}</span>}
                </div>
              )}
              {options.map((o, i) => {
                const total = teamTotal(o.amount_usd, o.extra);
                const negative = o.extra != null && o.extra < 0;
                const exceeds = o.extra != null && (o.amount_usd ?? -1) >= 0 && total == null;
                /** 响应输入事件，只将 v 合并到当前草稿；金额留空时保持空值，避免误发零额度。 */
                const patch = (v: Partial<OptionDraft>) =>
                  setOptions(options.map((x) => (x.id === o.id ? { ...o, ...v } : x)));
                return (
                  <div key={o.id} className="grid items-start gap-3 rounded-xl bg-muted/40 p-3 sm:grid-cols-2 lg:grid-cols-3">
                    <label className={column}>
                      {translate("label")} {i + 1}
                      <Input required value={o.label} onChange={(e) => patch({ label: e.target.value })} />
                    </label>
                    {money && (
                      <label className={column}>
                        {translate("usd")}
                        <Input
                          required
                          type="number"
                          min={0}
                          step="any"
                          value={o.amount_usd ?? ""}
                          onChange={(e) => patch({ amount_usd: e.target.value === "" ? null : Number(e.target.value) })}
                        />
                      </label>
                    )}
                    {money && pool && (
                      <div className="space-y-1">
                        <label className={column}>
                          {translate("poolAmount")}
                          <Input
                            required
                            type="number"
                            min={0}
                            step="any"
                            value={o.extra ?? ""}
                            onChange={(e) => patch({ extra: e.target.value === "" ? null : Number(e.target.value) })}
                          />
                        </label>
                        {total != null && (
                          <p className="text-xs tabular-nums text-muted-foreground">
                            {translate("credits.optionTotal", { amount: formatAmount(total) })}
                          </p>
                        )}
                        {(negative || exceeds) && (
                          <p className="text-sm text-destructive" role="alert">
                            {translate(negative ? "credits.poolBelow" : "credits.totalExceeded")}
                          </p>
                        )}
                      </div>
                    )}
                    {(["note", "reimbursement_text"] as const)
                      .filter((k) => money || k === "note")
                      .map((k) => (
                        <label key={k} className={column}>
                          {translate(k)}
                          <Input value={o[k] ?? ""} maxLength={300} onChange={(e) => patch({ [k]: e.target.value })} />
                        </label>
                      ))}
                    <div className="flex items-center gap-3 self-end">
                      <label>
                        <input
                          type="radio"
                          name="default-plan"
                          checked={def === o.id}
                          onChange={() => setDefault(o.id)}
                        />{" "}
                        {translate("def")}
                      </label>
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={def === o.id}
                        onClick={() => setOptions(options.filter((x) => x.id !== o.id))}
                      >
                        {translate("remove")}
                      </Button>
                    </div>
                  </div>
                );
              })}
              <Button
                type="button"
                variant="outline"
                disabled={options.length >= 20}
                onClick={() => setOptions([...options, blankOption(crypto.randomUUID())])}
              >
                {translate("addOption")}
              </Button>
            </>
          ) : (
            <>
              {steps.map((st, i) => (
                <section className="space-y-4 rounded-xl border p-4" key={i}>
                  <div className="flex items-center gap-2 border-b pb-3">
                    <h4 className="flex items-center gap-2 font-semibold">
                      <span className="grid size-6 place-items-center rounded-full bg-primary/10 text-primary tabular-nums">
                        {i + 1}
                      </span>
                      {st.name.trim() || translate("step")}
                    </h4>
                    <span className="ml-auto rounded-md px-2 py-1 text-xs bg-muted">{translate(st.mode)}</span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={steps.length === 1}
                      onClick={() => setSteps(steps.filter((_, k) => k !== i))}
                    >
                      {translate("remove")}
                    </Button>
                  </div>
                  <StepEditor
                    org={org}
                    step={st}
                    onEdit={(v) => setSteps(steps.map((x, k) => (k === i ? { ...x, ...v } : x)))}
                  />
                </section>
              ))}
              <Button
                type="button"
                variant="outline"
                disabled={steps.length >= 12}
                onClick={() => setSteps([...steps, blankStep()])}
              >
                {translate("addStep")}
              </Button>
            </>
          )}
          {!plan && <FlowPreview org={org} steps={steps} />}
          {invalid && <p className={hint}>{translate(plan ? "missingChoice" : "missingStep")}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => edit(false)}>
              {translate("cancel")}
            </Button>
            <Button type="submit" disabled={invalid || version < 0 || !name.trim()}>
              {translate(plan ? "saveOptions" : "saveConfig")}
            </Button>
          </div>
        </form>
      )}
      {!plan && !editing && list.length > 0 && <LinkFlow org={org} data={data} send={send} forms={forms} />}
    </section>
  );
}
/** 按实际执行顺序预览所有节点，输入已选流程与组织名册。提交时由服务器校验人员资格，预览无写操作。 */
function FlowPreview({ org, steps: visible }: { org: Operations["org"]; steps: Step[] }) {
  const { s: translate } = useStudioText();
  return (
    <div className="space-y-3 rounded-lg bg-muted/40 p-3">
      <b>{translate("flowPreview")}</b>
      <ol className="grid gap-3 sm:grid-cols-[repeat(auto-fit,minmax(min(100%,18rem),1fr))]">
        {visible.map((step, i) => (
          <li key={i} className="rounded-xl border bg-card p-4 min-w-0 space-y-3 break-words [overflow-wrap:anywhere]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="grid size-6 place-items-center rounded-full bg-primary text-primary-foreground font-semibold text-xs">
                {i + 1}
              </span>
              <strong className="text-base">{step.name.trim() || translate("unnamedStep")}</strong>
              <span className="rounded-md bg-primary/10 text-primary px-2 py-1 text-xs">{translate(step.mode)}</span>
            </div>
            <div className="space-y-1.5 rounded-lg bg-muted/40 p-3">
              <p className="text-xs text-muted-foreground">{translate("reviewers")}</p>
              <p className="font-semibold">
                {reviewerKind(step) === "named"
                  ? reviewerNames(org, step.reviewers, translate("hiddenReviewer")) || translate("choose")
                  : translate(step.org_admin ? "credits.orgAdmin" : "credits.lead")}
              </p>

              {step.mode !== "single" && (
                <p className="text-xs text-muted-foreground">
                  {translate(step.mode === "all" ? "allTrial" : "anyTrial")}
                </p>
              )}
            </div>
          </li>
        ))}
      </ol>
      {!visible.length && (
        <p className="text-sm font-medium text-amber-800 dark:text-amber-300">{translate("noRoute")}</p>
      )}
    </div>
  );
}

/** 为触发场景选择明确范围与版本，展示已生效映射。后端按原关联做并发检查。 */
function LinkFlow({ org, data, send, forms }: Omit<Operations, "refresh" | "accessToken">) {
  const { s: translate } = useStudioText();
  const [kind, setKind] = useState("change"),
    [scope, setScope] = useState("org"),
    [template, setTemplate] = useState("");
  const flows = latestTemplates(data.templates, "flow");
  const names: Record<string, string> = { org: translate("org") };
  org.teams.forEach((t) => {
    names["team:" + t.id] = translate("credits.teamScope", { team: t.name });
  });
  forms
    .filter((f) => f.studio && !f.voided)
    .forEach((f) => {
      names["form:" + f.id] = translate("credits.planScope", { title: f.title, month: f.quota_month || f.month });
    });
  const old = data.links.find((l) => l.trigger === kind && l.scope === scope)?.template ?? "";
  /** 切换触发动作时丢弃旧目标，避免误用先前选中的表单和版本。 */
  function changeTrigger(value: string) {
    setKind(value);
    setScope("org");
    setTemplate("");
  }
  /** 选择要预览的审批模板编号，不保存规则。 */
  function previewVersion(id: string) {
    setTemplate(id);
  }
  /** 从下拉框或已有规则选择范围，撤销旧范围的未保存版本。 */
  function selectScope(value: string) {
    setScope(value);
    previewVersion("");
  }
  const fallback = scope === "org" ? "noDefaultFlow" : "inheritFlow";
  const before = flows.find((f) => f.id === old),
    after = flows.find((f) => f.id === template);
  return (
    <div className="space-y-3 border-t pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-base font-semibold">
          <span aria-hidden className="mr-2 text-primary">
            2
          </span>
          <span>{translate("links")}</span>
        </h3>
        <span className="text-xs text-muted-foreground">{translate("newOnly")}</span>
      </div>
      <p className={hint}>{translate(data.wallet ? "credits.flowMonthly" : "flowUse")}</p>
      <div className="grid items-end gap-3 md:grid-cols-3">
        <label className={column}>
          {translate("trigger")}
          <MonthlySelect value={kind} onChange={(e) => changeTrigger(e.target.value)}>
            {["increase", "department", "change"].map((k) => (
              <option key={k} value={k}>
                {translate(k)}
              </option>
            ))}
          </MonthlySelect>
        </label>
        <label className={column}>
          {translate("scope")}
          <MonthlySelect value={scope} onChange={(e) => selectScope(e.target.value)}>
            {Object.entries(names)
              .filter(
                ([k]) =>
                  !k.startsWith("form:") ||
                  (kind !== "department" &&
                    (!data.wallet || kind === "change") &&
                    forms.some((f) => "form:" + f.id === k && f.linked)),
              )
              .map(([k, n]) => (
                <option key={k} value={k}>
                  {n}
                </option>
              ))}
          </MonthlySelect>
        </label>
        <label className={column}>
          {translate("chooseFlow")}
          <MonthlySelect value={template} onChange={(e) => previewVersion(e.target.value)}>
            <option value="">{translate("choose")}</option>
            {flows.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </MonthlySelect>
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-primary/5 px-3 py-2 text-sm">
        <span className="text-muted-foreground">{translate("directLink")}</span>
        <span className="rounded-md bg-background px-2 py-1">{names[scope] ?? translate("unavailable")}</span>
        <span className="rounded-md bg-primary/10 px-2 py-1 font-medium text-primary">{translate(kind)}</span>
        <strong className="break-words">{before ? before.name : translate(old ? "unavailable" : fallback)}</strong>
      </div>
      {before && after && before.id !== after.id && <FlowDifference org={org} before={before} after={after} />}
      {(after || before) && (
        <h4 className="pt-1 font-semibold">
          <span className="mr-2 text-primary">3</span>
          {translate(after && after.id !== old ? "trialNew" : "trialActive")}
        </h4>
      )}
      {flows
        .filter((t) => t.id === (template || old))
        .map((t) => (
          <FlowPreview org={org} key={t.id} steps={t.spec.steps ?? []} />
        ))}
      {after && after.id !== old && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span>{names[scope] || translate("unavailable")}</span>
            <span className="rounded-md bg-primary/10 px-2 py-1 font-medium text-primary">{translate(kind)}</span>
            <strong>{after.name}</strong>
          </div>
          <Button
            disabled={!after || template === old || !names[scope]}
            onClick={() =>
              send({
                action: "link",
                kind,
                template,
                previous: old,
                ...(scope === "org" ? {} : { [scope.split(":")[0]]: scope.split(":")[1] }),
              })
            }
          >
            {translate("link")}
          </Button>
        </div>
      )}
    </div>
  );
}
