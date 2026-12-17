"use client";
import { useState } from "react";
import { Layers, Route, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MonthlySelect } from "./MonthlyControls";
import { FlowDifference } from "./FlowDifference";
import {
  useStudioText,
  reviewerNames,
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
    cc: [],
    notify: "",
    threshold: 0,
    reimbursement: false,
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
        aria-label={label + " · " + translate("find")}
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
                <small className="truncate text-muted-foreground" title={m.email}>
                  {org.teams.find((t) => t.id === m.team_id)?.name} · {m.email}
                </small>
              </span>
            </label>
          ))}
      </div>
    </div>
  );
}
/** 编辑节点顺序、分支、抄送与决策方式，保存动作只创建新版本，不影响已提交单据。 */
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
          {translate("threshold")}
          <Input
            type="number"
            min={0}
            step="any"
            value={step.threshold}
            onChange={(e) => onEdit({ threshold: Number(e.target.value) })}
          />
        </label>
        <label className={column}>
          {translate("approvalCondition")}
          <MonthlySelect
            value={step.reimbursement ? "expense" : "always"}
            onChange={(e) => onEdit({ reimbursement: e.target.value === "expense" })}
          >
            <option value="always">{translate("allRequests")}</option>
            <option value="expense">{translate("expenseOnly")}</option>
          </MonthlySelect>
        </label>
        {step.reimbursement && (
          <p className="text-xs text-amber-800 dark:text-amber-300 md:col-span-2">{translate("expenseHint")}</p>
        )}
        <label>
          <input
            type="checkbox"
            checked={step.lead}
            onChange={(e) => onEdit({ lead: e.target.checked, reviewers: [] })}
          />{" "}
          {translate("lead")}
        </label>
        <label className={column}>
          {translate("notify")}
          <MonthlySelect
            value={step.notify || ""}
            onChange={(e) => onEdit({ notify: e.target.value, ...(!e.target.value ? { cc: [] } : {}) })}
          >
            <option value="">{translate("noCopy")}</option>
            {["submit", "enter", "finish"].map((id) => (
              <option key={id} value={id}>
                {translate("at_" + id)}
              </option>
            ))}
          </MonthlySelect>
        </label>
      </div>
      <div className={"grid gap-3 " + (!step.lead && step.notify ? "md:grid-cols-2" : "")}>
        {!step.lead && (
          <People
            label={translate("reviewers")}
            org={org}
            ids={step.reviewers ?? []}
            select={(reviewers) => onEdit({ reviewers })}
          />
        )}
        {step.notify && (
          <div className="space-y-2">
            <People label={translate("cc")} org={org} ids={step.cc ?? []} select={(cc) => onEdit({ cc })} />
            {!step.cc?.length && (
              <p className="text-xs text-amber-800 dark:text-amber-300">{translate("chooseCopy")}</p>
            )}
          </div>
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

/** 编辑可复制方案或审批模板。模板只保存字段和配置，需通过关联面板显式采用版本。 */
export function TemplateLibrary({ org, data, send, forms, kind }: { kind: "plan" | "flow" } & Operations) {
  const { s: translate, money } = useStudioText(),
    plan = kind === "plan";
  const list = data.templates.filter((t) => t.kind === kind);
  const [term, search] = useState(""),
    [page, move] = useState(0);
  const slice = libraryPage(list, term, page);
  const [editing, edit] = useState(false),
    [base, pick] = useState<Template>(),
    [name, rename] = useState("");
  const [steps, setSteps] = useState<Step[]>([]),
    [options, setOptions] = useState<MonthlyOption[]>([]),
    [def, setDefault] = useState("A"),
    [pool, setPool] = useState(false);
  const version = versionFor(list, name, base);
  const [trial, setTrial] = useState("0"),
    [expense, setExpense] = useState(false);
  /** 保存前复核名称版本与字段；无效数据或接口失败时保留用户的本地输入。 */
  async function saveTemplate(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (invalid || version < 0) return;
    const spec = plan
      ? { options: options.map((o) => ({ ...o, pool_usd: pool ? o.pool_usd : null })), default: def }
      : { steps };
    if (await send({ action: "template", kind, version, name, spec })) edit(false);
  }
  /** 复用现有模板或表单时复制字段，防止修改缓存快照。 */
  function begin(t?: Template, source?: MonthlyForm) {
    edit(true);
    pick(t);
    rename(t?.name ?? source?.title ?? "");
    setSteps(
      t?.spec.steps?.map((step) => ({
        ...step,
        notify: step.cc?.length ? step.notify || "enter" : "",
        cc: step.cc ?? [],
      })) ?? [blankStep()],
    );
    const choices = t?.spec.options ?? source?.options ?? [blankOption("A"), blankOption("B")];
    setOptions(choices);
    setPool(choices[0]?.pool_usd != null);
    setDefault(t?.spec.default ?? source?.default_option_id ?? "A");
  }
  const drafts = forms.filter((f) => f.studio && f.status === "draft" && !f.linked);
  const invalid = plan
    ? options.some((o) => !o.label.trim() || o.amount_usd == null || (pool && o.pool_usd == null))
    : steps.some(
        (st) =>
          !st.name.trim() ||
          (!!st.notify && !st.cc?.length) ||
          (!st.lead && (st.mode === "single" ? st.reviewers.length !== 1 : st.reviewers.length < 2)),
      );
  return (
    <section className={box}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="flex items-center gap-2 text-base font-semibold">
          {plan ? <Layers size={19} className="text-primary" /> : <Route size={19} className="text-primary" />}
          {translate(plan ? "planLibrary" : "flowStepOne")}
          <span className="text-xs text-muted-foreground">{list.length}</span>
        </h3>
        <Button variant="outline" onClick={() => begin()}>
          <Plus size={16} />
          {translate("new" + kind)}
        </Button>
      </div>
      <p className={hint}>{translate(kind + "Tip")}</p>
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
                  <b className="min-w-0 flex-1 break-words">
                    {translate("versionLabel", { name: t.name, version: t.version })}
                  </b>
                  <Button size="sm" variant="ghost" onClick={() => begin(t)}>
                    {translate("copy")}
                  </Button>
                </div>
                {plan ? (
                  t.spec.options?.map((o) => (
                    <p key={o.id} className="flex flex-wrap justify-between gap-1 py-1 text-muted-foreground">
                      <span>
                        {o.label} {o.id === t.spec.default && translate("def")}
                      </span>
                      <span className="font-medium tabular-nums text-foreground">
                        {money(o.amount_usd ?? 0)}{" "}
                        {o.pool_usd != null && " · " + translate("pool") + " " + money(o.pool_usd)}
                      </span>
                    </p>
                  ))
                ) : (
                  <p className={hint}>
                    {t.spec.steps?.map((node) => node.name + " · " + translate(node.mode)).join(" → ")}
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
            {translate("name")}
            <Input required autoFocus value={name} maxLength={80} onChange={(e) => rename(e.target.value)} />
          </label>
          {base && version >= 0 && (
            <p role="status" className="inline-flex rounded-lg bg-primary/5 text-primary px-3 py-2 text-sm">
              {translate(name.trim() === base.name ? "reviseVersion" : "copyVersion", { n: version + 1 })}
            </p>
          )}
          {version < 0 && <p role="alert">{translate("duplicate")}</p>}
          {plan ? (
            <>
              <label className="mr-5">
                <input type="radio" checked={!def} onChange={() => setDefault("")} /> {translate("noDef")}
              </label>
              <label>
                <input type="checkbox" checked={pool} onChange={(e) => setPool(e.target.checked)} />{" "}
                {translate("poolOpt")}
              </label>
              {options.map((o, i) => {
                /** 仅替换当前选项；数字空值保留为空，避免误设为零。 */
                const patch = (v: Partial<MonthlyOption>) =>
                  setOptions(options.map((x) => (x.id === o.id ? { ...o, ...v } : x)));
                return (
                  <div key={o.id} className="grid gap-3 rounded-xl bg-muted/40 p-3 sm:grid-cols-2 lg:grid-cols-3">
                    <label className={column}>
                      {translate("label")} {i + 1}
                      <Input required value={o.label} onChange={(e) => patch({ label: e.target.value })} />
                    </label>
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
                    {pool && (
                      <label className={column}>
                        {translate("poolAmount")}
                        <Input
                          required
                          type="number"
                          min={0}
                          step="any"
                          value={o.pool_usd ?? ""}
                          onChange={(e) => patch({ pool_usd: e.target.value === "" ? null : Number(e.target.value) })}
                        />
                      </label>
                    )}
                    {(["note", "reimbursement_text"] as const).map((k) => (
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
          {!plan && (
            <FlowPreview
              org={org}
              amount={trial}
              steps={steps}
              price={setTrial}
              reimburse={expense}
              toggle={setExpense}
            />
          )}
          {invalid && <p className={hint}>{translate(plan ? "missingChoice" : "missingStep")}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={() => edit(false)}>
              {translate("cancel")}
            </Button>
            <Button type="submit" disabled={invalid || version < 0 || !name.trim()}>
              {translate("versionLabel", { name: translate("saveVersion"), version: Math.max(1, version + 1) })}
            </Button>
          </div>
        </form>
      )}
      {!plan && !editing && list.length > 0 && <LinkFlow org={org} data={data} send={send} forms={forms} />}
    </section>
  );
}
/** 按照增加额及报销变化试算有效节点；这里只预览，不改变版本和引用关系。 */
export function previewSteps(steps: Step[], amount: number, reimburse: boolean) {
  return steps.filter((step) => (!step.threshold || amount >= step.threshold) && (!step.reimbursement || reimburse));
}
/** 编辑或切换流程前查看条件路径和抄送时点；人员资格由后端提交时核定。 */
function FlowPreview({
  org,
  steps,
  amount,
  price,
  reimburse,
  toggle,
}: {
  org: Operations["org"];
  steps: Step[];
  amount: string;
  price: (v: string) => void;
  reimburse: boolean;
  toggle: (v: boolean) => void;
}) {
  const { s: translate } = useStudioText();
  const visible = previewSteps(steps, Number(amount), reimburse);
  return (
    <div className="space-y-3 rounded-lg bg-muted/40 p-3">
      <div className="flex flex-wrap items-center gap-4">
        <b>{translate("flowPreview")}</b>
        {steps.some((n) => n.threshold > 0) && (
          <label className="flex flex-wrap items-center gap-2">
            {translate("flowTrial")}
            <Input type="number" className="w-28" value={amount} onChange={(e) => price(e.target.value)} />
          </label>
        )}
        {steps.some((n) => n.reimbursement) && (
          <label>
            <input type="checkbox" checked={reimburse} onChange={(e) => toggle(e.target.checked)} />{" "}
            {translate("trialExpense")}
          </label>
        )}
      </div>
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
                {step.lead
                  ? translate("lead")
                  : reviewerNames(org, step.reviewers, translate("hiddenReviewer")) || translate("choose")}
              </p>
              {step.lead && <p className="text-xs text-amber-800 dark:text-amber-300">{translate("leadRequired")}</p>}
              {step.mode !== "single" && (
                <p className="text-xs text-muted-foreground">
                  {translate(step.mode === "all" ? "allTrial" : "anyTrial")}
                </p>
              )}
            </div>
            {step.cc?.length ? (
              <div className="grid gap-1 rounded-lg bg-teal-50 text-teal-900 dark:bg-teal-950/40 dark:text-teal-200 p-3">
                <span className="text-xs">
                  {translate("copyWhen", { time: translate("at_" + (step.notify || "enter")) })}
                </span>
                <span className="font-medium">{reviewerNames(org, step.cc, translate("hiddenReviewer"))}</span>
              </div>
            ) : (
              <p className="text-xs text-muted-foreground">{translate(step.notify ? "copyPending" : "noCopy")}</p>
            )}
          </li>
        ))}
      </ol>
      {visible.some((step) => step.cc?.length > 0) && (
        <p className="text-xs text-muted-foreground">{translate("ccNoVote")}</p>
      )}
      <p className={visible.length ? hint : "text-sm font-medium text-amber-800 dark:text-amber-300"}>
        {translate(visible.length ? "flowMemo" : "noRoute")}
      </p>
    </div>
  );
}

/** 为触发场景选择明确范围与版本，展示已生效映射。后端按原关联做并发检查。 */
function LinkFlow({ org, data, send, forms }: Omit<Operations, "refresh" | "accessToken">) {
  const { s: translate } = useStudioText();
  const [kind, setKind] = useState("change"),
    [scope, setScope] = useState("org"),
    [template, setTemplate] = useState("");
  const flows = data.templates.filter((t) => t.kind === "flow");
  const [amount, price] = useState("0"),
    [reimburse, toggle] = useState(false);
  const names: Record<string, string> = { org: translate("org") };
  org.teams.forEach((t) => {
    names["team:" + t.id] = translate("team") + " · " + t.name;
  });
  forms
    .filter((f) => f.studio && !f.voided)
    .forEach((f) => {
      names["form:" + f.id] = translate("form") + " · " + f.month + " · " + f.title;
    });
  const old = data.links.find((l) => l.trigger === kind && l.scope === scope)?.template ?? "";
  /** 切换触发动作时丢弃旧目标，避免误用先前选中的表单和版本。 */
  function changeTrigger(value: string) {
    setKind(value);
    setScope("org");
    setTemplate("");
    price("0");
    toggle(false);
  }
  /** 变更范围或版本时清除之前试填的金额和报销条件，不保存规则。 */
  function previewVersion(id: string) {
    setTemplate(id);
    price("0");
    toggle(false);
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
      <p className={hint}>{translate("assignHelp")}</p>
      <div className="grid items-end gap-3 md:grid-cols-3">
        <label className={column}>
          {translate("trigger")}
          <MonthlySelect value={kind} onChange={(e) => changeTrigger(e.target.value)}>
            {["archive", "change", "increase", "department", "batch"].map((k) => (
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
                    forms.some((f) => "form:" + f.id === k && Boolean(f.linked) !== (kind === "archive"))),
              )
              .map(([k, n]) => (
                <option key={k} value={k}>
                  {n}
                </option>
              ))}
          </MonthlySelect>
        </label>
        <label className={column}>
          {translate("flow")}
          <MonthlySelect value={template} onChange={(e) => previewVersion(e.target.value)}>
            <option value="">{translate("choose")}</option>
            {flows.map((t) => (
              <option key={t.id} value={t.id}>
                {translate("versionLabel", { name: t.name, version: t.version })}
              </option>
            ))}
          </MonthlySelect>
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-primary/5 px-3 py-2 text-sm">
        <span className="text-muted-foreground">{translate("directLink")}</span>
        <b>
          {names[scope] ?? translate("unavailable")} · {translate(kind)}
        </b>{" "}
        →{" "}
        <span>
          {before
            ? translate("versionLabel", { name: before.name, version: before.version })
            : translate(old ? "unavailable" : fallback)}
        </span>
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
          <FlowPreview
            org={org}
            key={t.id}
            steps={t.spec.steps ?? []}
            amount={amount}
            price={price}
            reimburse={reimburse}
            toggle={toggle}
          />
        ))}
      {after && after.id !== old && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
          <span className="text-sm font-medium">
            {names[scope] || translate("unavailable")} · {translate(kind)} →{" "}
            {translate("versionLabel", { name: after.name, version: after.version })}
          </span>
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
      {data.links.some((l) => l.trigger === kind && l.scope !== "org") && (
        <details key={kind} className="rounded-lg border px-3 py-2">
          <summary className="cursor-pointer text-sm font-medium">
            {translate("relatedRules", {
              type: translate(kind),
              n: data.links.filter((l) => l.trigger === kind && l.scope !== "org").length,
            })}
          </summary>
          <p className={hint + " my-2"}>{translate("priority")}</p>
          <div className="max-h-60 divide-y overflow-y-auto">
            {data.links
              .filter((l) => l.trigger === kind && l.scope !== "org")
              .map((l) => {
                const used = flows.find((t) => t.id === l.template);
                return (
                  <div className="flex flex-wrap items-center justify-between gap-2 py-2" key={l.scope}>
                    <span className="min-w-0 break-words">{names[l.scope] ?? translate("unavailable")}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={!names[l.scope] || !used}
                      onClick={() => selectScope(l.scope)}
                    >
                      {used
                        ? translate("versionLabel", { name: used.name, version: used.version })
                        : translate("unavailable")}{" "}
                      →
                    </Button>
                  </div>
                );
              })}
          </div>
        </details>
      )}
    </div>
  );
}
