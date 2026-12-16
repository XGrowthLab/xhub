"use client";
import { useState } from "react";
import { Layers, Route, Plus, ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MonthlySelect } from "./MonthlyControls";
import { FlowDifference } from "./FlowDifference";
import { wallISO } from "./zone";
import { useStudioText, versionFor, box, column, hint, type Operations, type Step, type Template } from "./studio";
import type { MonthlyForm, MonthlyOption } from "./types";

/** 新空节点按单人审批，提交前必须明确选择人员或负责人，禁止无节点通过。 */
function blankStep(): Step {
  return {
    name: "",
    mode: "single",
    lead: false,
    reviewers: [],
    cc: [],
    notify: "enter",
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
    <fieldset className="space-y-2 rounded-lg border p-3">
      <legend className="px-1 font-medium">
        {label} · {ids.length}
      </legend>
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
              <span className="break-all">
                {m.name}{" "}
                <small className="text-muted-foreground">
                  {org.teams.find((t) => t.id === m.team_id)?.name} · {m.email}
                </small>
              </span>
            </label>
          ))}
      </div>
    </fieldset>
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
          {translate("notify")}
          <MonthlySelect value={step.notify} onChange={(e) => onEdit({ notify: e.target.value })}>
            {["submit", "enter", "finish"].map((id) => (
              <option value={id} key={id}>
                {translate("at_" + id)}
              </option>
            ))}
          </MonthlySelect>
        </label>
        <label>
          <input
            type="checkbox"
            checked={step.lead}
            onChange={(e) => onEdit({ lead: e.target.checked, reviewers: [] })}
          />{" "}
          {translate("lead")}
        </label>
        <label>
          <input
            type="checkbox"
            checked={step.reimbursement}
            onChange={(e) => onEdit({ reimbursement: e.target.checked })}
          />{" "}
          {translate("reimbursement")}
        </label>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        {!step.lead && (
          <People
            label={translate("reviewers")}
            org={org}
            ids={step.reviewers ?? []}
            select={(reviewers) => onEdit({ reviewers })}
          />
        )}
        <People label={translate("cc")} org={org} ids={step.cc ?? []} select={(cc) => onEdit({ cc })} />
      </div>
    </>
  );
}
/** 编辑可复制方案或审批模板。模板只保存字段和配置，需通过关联面板显式采用版本。 */
export function TemplateLibrary({ org, data, send, forms, kind }: { kind: "plan" | "flow" } & Operations) {
  const { s: translate, money } = useStudioText(),
    plan = kind === "plan";
  const list = data.templates.filter((t) => t.kind === kind);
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
    setSteps(t?.spec.steps ?? [blankStep()]);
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
          !st.name.trim() || (!st.lead && (st.mode === "single" ? st.reviewers.length !== 1 : st.reviewers.length < 2)),
      );
  return (
    <section className={box}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="flex items-center gap-2 text-base font-semibold">
          {plan ? <Layers size={19} className="text-primary" /> : <Route size={19} className="text-primary" />}
          {translate(kind + "Library")}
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
      <div className="grid gap-3 md:grid-cols-2">
        {list.map((t) => (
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
      {editing && (
        <form className="space-y-4 rounded-xl border border-primary/30 p-4" onSubmit={saveTemplate}>
          <label className={column}>
            {translate("name")}
            <Input required autoFocus value={name} maxLength={80} onChange={(e) => rename(e.target.value)} />
          </label>
          {base && <p className={hint}>{translate("versionTip")}</p>}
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
              <p className={hint}>{translate("flowRule")}</p>
              {steps.map((st, i) => (
                <fieldset className="space-y-3 rounded-xl border p-4" key={i}>
                  <legend className="px-1 text-sm font-semibold">
                    {translate("step")} {i + 1}
                  </legend>
                  <StepEditor
                    org={org}
                    step={st}
                    onEdit={(v) => setSteps(steps.map((x, k) => (k === i ? { ...x, ...v } : x)))}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    disabled={steps.length === 1}
                    onClick={() => setSteps(steps.filter((_, k) => k !== i))}
                  >
                    {translate("remove")}
                  </Button>
                </fieldset>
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
            <FlowPreview amount={trial} steps={steps} price={setTrial} reimburse={expense} toggle={setExpense} />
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
      {!plan && <LinkFlow org={org} data={data} send={send} forms={forms} />}
    </section>
  );
}
/** 按照增加额及报销变化试算有效节点；这里只预览，不改变版本和引用关系。 */
export function previewSteps(steps: Step[], amount: number, reimburse: boolean) {
  return steps.filter((step) => (!step.threshold || amount >= step.threshold) && (!step.reimbursement || reimburse));
}
/** 编辑或切换流程前查看条件路径和抄送时点；人员资格由后端提交时核定。 */
function FlowPreview({
  steps,
  amount,
  price,
  reimburse,
  toggle,
}: {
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
        <label className="flex flex-wrap items-center gap-2">
          {translate("flowTrial")}
          <Input type="number" className="w-28" value={amount} onChange={(e) => price(e.target.value)} />
        </label>
        <label>
          <input type="checkbox" checked={reimburse} onChange={(e) => toggle(e.target.checked)} />{" "}
          {translate("reimbursement")}
        </label>
      </div>
      <ol className="flex flex-wrap gap-2">
        {visible.map((step, i) => (
          <li key={i} className="rounded-lg border bg-card px-3 py-2">
            <b>
              {i + 1} · {step.name}
            </b>
            <p className="text-xs text-muted-foreground">
              {translate(step.mode)} ·{" "}
              {step.lead ? translate("lead") : translate("people", { n: step.reviewers.length })}{" "}
              {step.cc?.length > 0 &&
                " · " +
                  translate("flowCopy", { n: step.cc.length }) +
                  " · " +
                  translate("at_" + (step.notify || "enter"))}
            </p>
          </li>
        ))}
      </ol>
      <p className={hint}>{translate(visible.length ? "flowMemo" : "noRoute")}</p>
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
  }
  const before = flows.find((f) => f.id === old),
    after = flows.find((f) => f.id === template);
  return (
    <div className="space-y-3 border-t pt-4">
      <h3 className="text-base font-semibold">{translate("links")}</h3>
      <p className={hint}>{translate("priority")}</p>
      {data.links.map((l) => (
        <div className="flex flex-wrap justify-between gap-1 rounded-md bg-muted/40 p-2" key={l.trigger + l.scope}>
          <span>
            {names[l.scope] ?? translate("unavailable")} · {translate(l.trigger)}
          </span>
          <strong>{flows.filter((t) => l.template === t.id).map((t) => t.name + " · v" + t.version)}</strong>
        </div>
      ))}
      <div className="grid items-end gap-3 sm:grid-cols-2 xl:grid-cols-4">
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
          <MonthlySelect
            value={scope}
            onChange={(e) => {
              setScope(e.target.value);
              setTemplate("");
            }}
          >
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
          <MonthlySelect value={template} onChange={(e) => setTemplate(e.target.value)}>
            <option value="">{translate("choose")}</option>
            {flows.map((t) => (
              <option key={t.id} value={t.id}>
                {translate("versionLabel", { name: t.name, version: t.version })}
              </option>
            ))}
          </MonthlySelect>
        </label>
        <Button
          disabled={!template || template === old || !names[scope]}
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
      {before && after && before.id !== after.id && <FlowDifference org={org} before={before} after={after} />}
      {flows
        .filter((t) => t.id === (template || old))
        .map((t) => (
          <FlowPreview
            key={t.id}
            steps={t.spec.steps ?? []}
            amount={amount}
            price={price}
            reimburse={reimburse}
            toggle={toggle}
          />
        ))}
    </div>
  );
}
/** 按同一个选项编号比较差异，不用标签猜测同名福利。缺少项目与 0 美元分开显示。 */
export function comparePlans(left: MonthlyForm, right: MonthlyForm) {
  const ids = Array.from(new Set([...left.options, ...right.options].map((o) => o.id)));
  return ids.map((id) => {
    const before = left.options.find((o) => o.id === id),
      after = right.options.find((o) => o.id === id);
    return {
      id,
      before,
      after,
      changed:
        !before ||
        !after ||
        before.label !== after.label ||
        before.amount_usd !== after.amount_usd ||
        before.pool_usd !== after.pool_usd ||
        before.note !== after.note ||
        before.reimbursement_text !== after.reimbursement_text ||
        (left.default_option_id === id) !== (right.default_option_id === id),
    };
  });
}
/** 只比较起止时刻完全相同且已绑定的两张表。多周期并存时切换基准后自动收窄候选范围。 */
function PlanComparison({ forms }: { forms: MonthlyForm[] }) {
  const { s: translate, money } = useStudioText(),
    [base, setBase] = useState(""),
    [other, setOther] = useState("");
  const same = (a: MonthlyForm, b: MonthlyForm) =>
    a.id !== b.id && a.period_start === b.period_start && a.period_end === b.period_end;
  const candidates = forms.filter((f) => forms.some((g) => same(f, g)));
  const a = candidates.find((f) => f.id === base) ?? candidates[0];
  if (!a) return null;
  const peers = candidates.filter((f) => same(a, f)),
    b = peers.find((f) => f.id === other) ?? peers[0];
  return (
    <details className="rounded-xl border bg-muted/20 p-3">
      <summary className="cursor-pointer font-medium text-primary">{translate("diffPlan")}</summary>
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        <label className={column}>
          {translate("baseline")}
          <MonthlySelect
            value={a.id}
            onChange={(e) => {
              setBase(e.target.value);
              setOther("");
            }}
          >
            {candidates.map((f) => (
              <option key={f.id} value={f.id}>
                {f.month} · {f.title}
              </option>
            ))}
          </MonthlySelect>
        </label>
        <label className={column}>
          {translate("comparePlan")}
          <MonthlySelect value={b.id} onChange={(e) => setOther(e.target.value)}>
            {peers.map((f) => (
              <option key={f.id} value={f.id}>
                {f.title}
              </option>
            ))}
          </MonthlySelect>
        </label>
      </div>
      {comparePlans(a, b).map(({ id, before, after, changed }) => (
        <div
          key={id}
          className={"mt-2 grid grid-cols-2 gap-2 rounded-lg p-2 " + (changed ? "bg-primary/5" : "bg-card")}
        >
          {[before, after].map((o, i) => (
            <div key={i} className="break-words">
              {o ? (
                <>
                  <span>{o.label}</span>{" "}
                  {o.id === (i ? b : a).default_option_id && (
                    <span className="text-xs text-primary">{translate("def")}</span>
                  )}
                  <b className="block tabular-nums">{money(o.amount_usd ?? 0)}</b>
                  <p className="text-xs text-muted-foreground">
                    {o.reimbursement_text} {o.note}
                  </p>
                  {o.pool_usd != null && (
                    <small>
                      {translate("pool")} {money(o.pool_usd)}
                    </small>
                  )}
                </>
              ) : (
                <span className="text-muted-foreground">{translate("invalidCountry")}</span>
              )}
            </div>
          ))}
        </div>
      ))}
    </details>
  );
}
/** 对照同一周期中各范围、选项和默认值。只允许关联未发布草稿，发布后保留版本快照。 */
export function Binding({ org, data, forms, form, send }: Operations & { form?: MonthlyForm }) {
  const { s: translate, date, money } = useStudioText();
  const [id, setID] = useState(""),
    [tpl, setTpl] = useState(""),
    [until, setUntil] = useState("");
  const plans = data.templates.filter((t) => t.kind === "plan");
  const list = (form ? [form] : forms).filter((f) => f.studio && !f.voided && (f.status === "draft" || f.linked));
  const target = list.find((f) => f.id === (form?.id || id)) ?? list.find((f) => f.status === "draft");
  const plan = plans.find((t) => t.id === tpl);
  /** 切换目标草稿后清空上一份的版本和截止日，防止误绑。 */
  function selectDraft(value: string) {
    setID(value);
    setTpl("");
    setUntil("");
  }
  return (
    <section className={box}>
      <div className="flex flex-wrap justify-between gap-2">
        <h3 className="text-base font-semibold">{translate("mapping")}</h3>
        <span className="text-sm font-medium text-primary">
          {data.next && (
            <>
              {date(data.next)} — {date(data.end)}
            </>
          )}
          {!data.next && !list.some((f) => f.linked) && translate("noCycle")}
        </span>
      </div>
      <p className={hint}>{translate("mapTip")}</p>
      {!list.length && <p className="rounded-lg bg-muted/50 p-4">{translate("noDraft")}</p>}
      {list.map((f) => {
        const p = plans.find((t) => t.id === f.template_id);
        return (
          <div key={f.id} className="grid gap-2 rounded-xl border p-3 md:grid-cols-[1fr_1fr_2fr]">
            <div>
              <b>{f.title}</b>
              <p className="mt-1 text-xs text-muted-foreground">
                {f.team_ids?.length
                  ? f.team_ids.map((id) => org.teams.find((t) => t.id === id)?.name).join(" · ")
                  : translate("org")}{" "}
                {f.user_ids?.length ? translate("people", { n: f.user_ids.length }) : ""}
              </p>
            </div>
            <div>
              {p ? p.name + " · v" + p.version : translate("standalone")}
              {f.linked && !f.default_option_id && (
                <p className="text-xs text-muted-foreground">{translate("noDef")}</p>
              )}
              <p className="text-xs text-muted-foreground">{f.linked ? date(f.period_start) : translate("noGrant")}</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {f.options.map((o) => (
                <span className="rounded-md bg-muted px-2 py-1 text-xs" key={o.id}>
                  {o.label} {o.amount_usd != null && money(o.amount_usd)}{" "}
                  {f.default_option_id === o.id && translate("def")}
                </span>
              ))}
            </div>
          </div>
        );
      })}
      {!form && <PlanComparison forms={list.filter((f) => f.linked)} />}
      {target && target.status === "draft" && (
        <details open={Boolean(form)}>
          <summary className="flex cursor-pointer items-center gap-2 font-medium text-primary">
            <ChevronDown size={16} />
            {translate("bindTitle")}
          </summary>
          <div className="mt-4 grid items-end gap-3 sm:grid-cols-2">
            {!form && (
              <label className={column}>
                {translate("draft")}
                <MonthlySelect value={target.id} onChange={(e) => selectDraft(e.target.value)}>
                  {list
                    .filter((f) => f.status === "draft")
                    .map((f) => (
                      <option value={f.id} key={f.id}>
                        {f.title}
                      </option>
                    ))}
                </MonthlySelect>
              </label>
            )}
            {!target.linked && (
              <>
                <label className={column}>
                  {translate("plan")}
                  <MonthlySelect value={tpl} onChange={(e) => setTpl(e.target.value)}>
                    <option value="">{translate("choose")}</option>
                    {plans.map((p) => (
                      <option key={p.id} value={p.id}>
                        {translate("versionLabel", { name: p.name, version: p.version })}
                      </option>
                    ))}
                  </MonthlySelect>
                </label>
                <label className={column}>
                  {translate("until")}
                  <Input type="datetime-local" value={until} onChange={(e) => setUntil(e.target.value)} />
                </label>
              </>
            )}
            <Button
              variant={target.linked ? "outline" : "default"}
              disabled={!target.linked && (!plan || !data.next || Date.parse(target.closes_at) > Date.parse(data.next))}
              onClick={() =>
                send({
                  action: target.linked ? "unbind" : "bind",
                  form: target.id,
                  template: tpl,
                  version: target.revision,
                  until: until ? wallISO(until, "Asia/Shanghai") : null,
                })
              }
            >
              {translate(target.linked ? "unbind" : "bind")}
            </Button>
          </div>
          {data.next && !target.linked && Date.parse(target.closes_at) > Date.parse(data.next) && (
            <p className="mt-2 text-destructive">{translate("tooLate")}</p>
          )}
          {plan && !target.linked && (
            <p className="mt-3 rounded-lg bg-sky-50 p-3 dark:bg-sky-950">
              {translate("replace")}{" "}
              {plan.spec.options?.map((o) => o.label + " " + money(o.amount_usd ?? 0)).join(" · ")}
            </p>
          )}
        </details>
      )}
    </section>
  );
}
