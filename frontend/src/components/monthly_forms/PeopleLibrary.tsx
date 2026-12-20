"use client";

import { useState } from "react";
import { Plus, UsersRound, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { AudiencePicker, audienceSelection } from "./AudiencePicker";
import { audienceCopy } from "./DraftTemplates";
import { formWriteScope } from "./formState";
import { PlanAudience } from "./PlanPresentation";
import { PresetRemoval } from "./PresetRemoval";
import {
  box,
  column,
  hint,
  latestTemplates,
  useStudioText,
  versionFor,
  type Operations,
  type Template,
} from "./studio";

/** 组织内独立维护可复用名单。org 只含获准查看的目录，data 为最新模板快照，send 携带幂等回执。
 * 只保存整队条件或固定标识的副本。编辑时使用打开时的版本，网络失败和并发冲突均保留输入。 */
export function PeopleLibrary({ org, data, send }: Operations) {
  const { s } = useStudioText();
  const list = latestTemplates(data.templates, "audience");
  const scope = formWriteScope(org);
  const [query, searchList] = useState(""),
    [limit, setLimit] = useState(8);
  const [editing, edit] = useState(false),
    [base, pick] = useState<Template>(),
    [name, rename] = useState("");
  const [draft, setDraft] = useState<{ team_ids: string[]; user_ids: string[] }>({ team_ids: [], user_ids: [] });
  const [specific, setSpecific] = useState(true),
    [individuals, setIndividuals] = useState(false),
    [search, setSearch] = useState("");
  const selection = audienceSelection(org, draft, { specificTeams: specific, individuals, search });
  const matches = list.filter((row) => row.name.toLowerCase().includes(query.trim().toLowerCase()));
  const duplicate = versionFor(list, name, base) < 0;
  const invalid = duplicate || selection.invalid || !name.trim();
  /** 从原名单复制选人范围，新建默认指定团队以免误选全组织。关闭后再次新建不复用之前的检索条件。 */
  function begin(row?: Template) {
    const audience = audienceCopy(row) ?? { team_ids: scope.all ? [] : scope.teams.map((t) => t.id), user_ids: [] };
    pick(row);
    rename(row?.name ?? "");
    setDraft(audience);
    setSpecific(!row || !!audience.team_ids.length || !scope.all);
    setIndividuals(!!audience.user_ids.length);
    setSearch("");
    edit(true);
  }
  /** 校验范围后仅提交名单及其版本。成功时回到更新后的名单列表，不写账号、团队权限或既有方案。 */
  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (invalid) return;
    const command = {
      action: "template",
      kind: "audience",
      id: base?.id,
      version: base?.version ?? 0,
      name: name.trim(),
      spec: { team_ids: specific ? draft.team_ids : [], user_ids: individuals ? draft.user_ids : [] },
    };
    if (await send(command)) {
      edit(false);
      searchList("");
    }
  }
  return (
    <section className={box}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="flex items-center gap-2 text-base font-semibold">
          <UsersRound className="size-5 text-primary" />
          {s("peopleList")}
          <span className="text-xs text-muted-foreground">{list.length}</span>
        </h3>
        {!editing && (
          <Button size="sm" type="button" onClick={() => begin()}>
            <Plus />
            {s("createPeople")}
          </Button>
        )}
      </div>
      {editing ? (
        <form className="space-y-4" onSubmit={save}>
          <label className={column}>
            {s("peopleName")}
            <Input required maxLength={80} value={name} onChange={(e) => rename(e.target.value)} />
          </label>
          {duplicate && (
            <p className="text-sm text-destructive" role="alert">
              {s("duplicate")}
            </p>
          )}
          <AudiencePicker
            selection={selection}
            setSpecificTeams={setSpecific}
            chooseIndividuals={setIndividuals}
            change={(key, ids) => setDraft((d) => ({ ...d, [key]: ids }))}
            setSearch={setSearch}
          />
          <div className="flex flex-wrap items-center gap-2 border-t pt-3">
            <p className={hint + " mr-auto"}>{s("currentPeople", { n: selection.recipients.length })}</p>
            <Button type="button" variant="outline" onClick={() => edit(false)}>
              {s("cancel")}
            </Button>
            <Button type="submit" disabled={invalid}>
              {s("savePeople")}
            </Button>
          </div>
        </form>
      ) : (
        <>
          {!!list.length && (
            <Input
              className="max-w-md"
              type="search"
              value={query}
              aria-label={s("findPeople")}
              placeholder={s("findPeople")}
              onChange={(e) => {
                searchList(e.target.value);
                setLimit(8);
              }}
            />
          )}
          {!matches.length && <p className={hint}>{s(list.length ? "noMatch" : "noPeopleYet")}</p>}
          <div className="divide-y">
            {matches.slice(0, limit).map((row) => (
              <div key={row.id} className="flex flex-wrap items-center gap-3 py-3">
                <div className="min-w-0 flex-auto space-y-2">
                  <h4 className="font-semibold break-words">{row.name}</h4>
                  <PlanAudience org={org} form={{ ...audienceCopy(row)!, status: "draft" }} />
                </div>
                <div className="flex gap-1">
                  <Button type="button" size="sm" variant="outline" onClick={() => begin(row)}>
                    <Pencil />
                    {s("editPreset")}
                  </Button>
                  <PresetRemoval
                    name={row.name}
                    remove={() => {
                      const deletion = {
                        action: "remove_template",
                        kind: "audience",
                        version: row.version,
                        id: row.id,
                      };
                      void send(deletion);
                    }}
                  />
                </div>
              </div>
            ))}
          </div>
          {matches.length > limit && (
            <Button type="button" variant="outline" onClick={() => setLimit((n) => n + 8)}>
              {s("morePeople")}
            </Button>
          )}
        </>
      )}
    </section>
  );
}
