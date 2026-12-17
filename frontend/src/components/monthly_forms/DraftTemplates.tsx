"use client";
import { wallInput } from "./zone";
import { useState } from "react";
import { UsersRound, BookmarkPlus, Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { MonthlySelect, MonthlyErrorNotice } from "./MonthlyControls";
import { latestTemplates, useStudioText, hint, type Template, type Workspace } from "./studio";

type Audience = { team_ids: string[]; user_ids: string[] };
type LinkChoice = Record<string, string>;

/** 把模板范围复制为独立草稿。空用户列表表示跟随团队，明确勾选的人不会变成整队，其他模板类型不能套用。 */
export function audienceCopy(t?: Template): Audience | null {
  if (t?.kind !== "audience") return null;
  return { team_ids: [...(t.spec.team_ids ?? [])], user_ids: [...(t.spec.user_ids ?? [])] };
}

/** 建表时在人员区套用或另存范围。仅模板写入使用独立的幂等回执，失败保留原输入，更新版本不会修改已发布的名单。 */
export function PeoplePresets({
  list,
  scope,
  count,
  invalid,
  onApply,
  reload,
  accessToken,
  org,
  onBusy,
}: {
  list: Template[];
  scope: Audience;
  count: number;
  invalid: boolean;
  onApply: (a: Audience) => void;
  reload: () => Promise<unknown>;
  accessToken: string;
  org: string;
  onBusy: (busy: boolean) => void;
}) {
  const { s } = useStudioText();
  const [name, setName] = useState(""),
    [error, setError] = useState<unknown>(null),
    [opened, setOpened] = useState(false);
  const [applied, setApplied] = useState<{ id: string; scope: string }>();
  // 仅在选人范围仍与套用时一致时回显模板。手动修改名单后自动回到自定义选择，不向模板反写。
  const current = applied?.scope === JSON.stringify(scope) && list.some((t) => t.id === applied.id) ? applied.id : "";
  const [saved, setSaved] = useState("");
  /** 切换另存区域时仅重置提示，不改变用户已经选择的成员。 */
  function toggle() {
    setOpened(!opened);
    setSaved("");
    setError(null);
  }
  const existing = list.find((t) => t.name === name.trim());
  const [retry, setRetry] = useState<{ body: string; receipt: string }>();
  /** 仅保存选人条件，不保存或发布表单。旧版本由后端复核，网络重试时复用相同的参数和凭证。 */
  async function save() {
    const data = {
      organization_id: org,
      action: "template",
      kind: "audience",
      name: name.trim(),
      spec: scope,
      version: existing?.version ?? 0,
    };
    const body = JSON.stringify(data),
      receipt = retry?.body === body ? retry.receipt : crypto.randomUUID();
    onBusy(true);
    setError(null);
    setRetry({ body, receipt });
    try {
      await monthlyAPI.operate(accessToken, { ...data, receipt });
      await reload();
      setSaved(name.trim());
      setRetry(undefined);
      setName("");
      setOpened(false);
    } catch (e) {
      setError(e);
    } finally {
      onBusy(false);
    }
  }
  return (
    <div className="rounded-xl border bg-muted/20 p-3 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <UsersRound className="size-4 text-primary" aria-hidden />
        <span className="font-medium">{s("peopleTemplate")}</span>
        <div className="min-w-40 flex-1">
          <MonthlySelect
            aria-label={s("applyPeople")}
            value={current}
            onChange={(e) => {
              const copy = audienceCopy(list.find((t) => t.id === e.target.value));
              if (copy) {
                setApplied({ id: e.target.value, scope: JSON.stringify(copy) });
                onApply(copy);
                setSaved("");
                setError(null);
              }
            }}
          >
            <option value="">{s(list.length ? "applyPeople" : "noPeople")}</option>
            {list.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </MonthlySelect>
        </div>
        <Button size="sm" type="button" variant="outline" aria-expanded={opened} onClick={toggle}>
          <BookmarkPlus />
          {s("keepPeople")}
        </Button>
      </div>
      {opened && (
        <>
          <div className="flex flex-wrap gap-2">
            <Input
              className="flex-1 min-w-36"
              aria-label={s("peopleName")}
              placeholder={s("peopleName")}
              value={name}
              maxLength={80}
              onChange={(e) => setName(e.target.value)}
            />
            <Button type="button" disabled={!name.trim() || invalid || !count} onClick={save}>
              {existing ? s("revisePeople", { n: existing.version + 1 }) : s("savePeople")}
            </Button>
          </div>
          <p className={hint}>{s(scope.user_ids.length ? "fixedPeople" : "dynamicPeople", { n: count })}</p>
        </>
      )}
      {saved && (
        <p role="status" className="flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
          <Check className="size-4" />
          {s("peopleSaved", { name: saved })}
        </p>
      )}
      <MonthlyErrorNotice error={error} />
    </div>
  );
}

/** 计算本次明确修改的表单审批关联。切换收集用途时排除不适用的动作，保留旧版本供后台并发检查。 */
export function draftApprovals(linked: boolean, form: string, data: Workspace | undefined, choices: LinkChoice) {
  const changes: Record<string, { template: string; previous: string }> = {};
  for (const kind of linked ? ["batch", "change", "increase"] : ["archive"]) {
    const previous = data?.links.find((l) => l.scope === "form:" + form && l.trigger === kind)?.template ?? "";
    if (choices[kind] !== undefined && choices[kind] !== previous)
      changes[kind] = { template: choices[kind], previous };
  }
  return changes;
}

/** 建表时根据用途列出可关联的审批流程。展示表单级覆盖和继承来源，多个团队有不同默认流程时不猜测唯一审批人。 */
export function DraftFlows({
  data,
  form,
  linked,
  choices,
  onChange,
  teams,
}: {
  data: Workspace;
  form: string;
  linked: boolean;
  choices: LinkChoice;
  onChange: (value: LinkChoice) => void;
  teams: string[];
}) {
  const { s } = useStudioText(),
    flows = latestTemplates(data.templates, "flow");
  return (
    <div className="space-y-3 rounded-xl border p-4">
      <h4 className="font-semibold">{s("formApprovals")}</h4>
      <p className={hint}>{s(flows.length ? "approvalHelp" : "approvalEmpty")}</p>
      <div className="grid gap-3">
        {(linked ? ["batch", "change", "increase"] : ["archive"]).map((kind) => {
          const rules = data.links.filter((l) => l.trigger === kind);
          const prior = rules.find((l) => l.scope === "form:" + form)?.template ?? "";
          const exceptions = rules.filter(
            (l) => l.scope.startsWith("team:") && (!teams.length || teams.includes(l.scope.slice(5))),
          );
          const fromTeam = teams.length === 1 && exceptions.length === 1 ? exceptions[0] : undefined;
          const inherited = flows.find((t) => t.id === (fromTeam ?? rules.find((l) => l.scope === "org"))?.template);
          let inheritLabel = s(["archive", "batch"].includes(kind) ? "noRule" : "noRequest");
          if (exceptions.length && !fromTeam) inheritLabel = s("multipleRules");
          else if (inherited) inheritLabel = s("useInherited", { name: inherited.name, version: inherited.version });
          return (
            <label className="grid items-center gap-2 text-sm sm:grid-cols-[9rem_minmax(0,1fr)]" key={kind}>
              <span className="font-medium">{s(kind)}</span>
              <MonthlySelect
                aria-label={s(kind)}
                value={choices[kind] ?? prior}
                onChange={(e) => onChange({ ...choices, [kind]: e.target.value })}
              >
                <option value="">{inheritLabel}</option>
                {flows.map((t) => (
                  <option value={t.id} key={t.id}>
                    {s("versionLabel", { name: t.name, version: t.version })}
                  </option>
                ))}
              </MonthlySelect>
            </label>
          );
        })}
      </div>
    </div>
  );
}

/** 将可复用方案拷贝为编辑器输入。只复制问题、选项、人员和填报时间，排期和审批引用另行校验，绝不复制表单 ID 或员工答卷。 */
export function copyBundle(preset: NonNullable<Template["spec"]["bundle"]>) {
  return {
    title: preset.title,
    description: preset.description,
    team_ids: [...(preset.team_ids ?? [])],
    user_ids: [...(preset.user_ids ?? [])],
    options: preset.options.map((o) => ({ ...o })),
    default_option_id: preset.default_option_id,
    opens_at: wallInput(preset.opens_at, "Asia/Shanghai"),
    closes_at: wallInput(preset.closes_at, "Asia/Shanghai"),
  };
}
