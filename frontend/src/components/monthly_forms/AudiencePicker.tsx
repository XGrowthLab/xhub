"use client";
import { useId } from "react";
import { useT } from "@/i18n";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { formWriteScope } from "./formState";
import { useStudioText } from "./studio";
import type { MonthlyOrganization } from "./types";

type ScopeInput = { team_ids: string[]; user_ids?: string[] };

/** 依据组织授权、团队选择和人员模式返回能参与的成员、失效勾选和筛选结果。
 * 供新建方案与维护名单共用。搜索只影响候选项，不影响保存内容。指定人员为空不能扩大为全队。 */
export function audienceSelection(
  organization: MonthlyOrganization,
  draft: ScopeInput,
  { specificTeams, individuals, search }: { specificTeams: boolean; individuals: boolean; search: string },
) {
  const scope = formWriteScope(organization);
  const teamsByID = new Map(organization.teams.map((team) => [team.id, team.name]));
  // 经办人可能一次筛选上千名成员。各团队集合只计算一次，避免对每个人重复扫描授权和所选范围。
  const authorized = new Set(scope.teams.map((team) => team.id));
  const selectedTeams = new Set(draft.team_ids);
  const participants = (organization.members ?? []).filter((person) => {
    const team = person.team_id ?? "";
    if (!scope.all && !authorized.has(team)) return false;
    return !specificTeams || selectedTeams.has(team);
  });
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

  const missingScope = specificTeams ? !selectedTeams.size : !scope.all;
  const unauthorized = specificTeams && draft.team_ids.some((id) => !authorized.has(id));
  const invalidScope = missingScope || unauthorized;
  const invalid = missingPeople || stale.length > 0 || invalidScope;
  return {
    teamsByID,
    scope,
    draft,
    individuals,
    specificTeams,
    participants,
    inTeam,
    recipients,
    stale,
    matches,
    missingPeople,
    invalid,
    search,
  };
}

/** 以受控方式编辑范围。selection 由当前组织和草稿计算，回调只改动当前副本。
 * 非工作台旧问卷可关闭指定人员区。已超出范围的成员须由用户显式移除，禁止静默更改。 */
export function AudiencePicker({
  selection,
  setSpecificTeams,
  chooseIndividuals,
  change,
  setSearch,
  allowIndividuals = true,
}: {
  selection: ReturnType<typeof audienceSelection>;
  setSpecificTeams: (v: boolean) => void;
  chooseIndividuals: (v: boolean) => void;
  change: (key: keyof ScopeInput, ids: string[]) => void;
  setSearch: (v: string) => void;
  allowIndividuals?: boolean;
}) {
  const t = useT(),
    { s } = useStudioText(),
    group = useId();
  const {
    teamsByID,
    scope,
    draft,
    individuals,
    specificTeams,
    participants,
    inTeam,
    recipients,
    stale,
    matches,
    missingPeople,
    search,
  } = selection;
  return (
    <>
      {!scope.all && <p className="text-xs text-muted-foreground">{t("monthlyForms.writeScopeHint")}</p>}
      <label className="inline-flex items-center gap-2 text-sm mr-5">
        <input
          type="radio"
          name={group + "-teams"}
          checked={!specificTeams}
          disabled={!scope.all}
          onChange={() => setSpecificTeams(false)}
          className="accent-primary"
        />
        {t("monthlyForms.allTeams")}
      </label>
      <label className="inline-flex items-center gap-2 text-sm mr-5">
        <input
          type="radio"
          name={group + "-teams"}
          checked={specificTeams}
          onChange={() => setSpecificTeams(true)}
          className="accent-primary"
        />
        {t("monthlyForms.specificTeams")}
      </label>
      {specificTeams && (
        <div className="grid max-h-40 gap-2 overflow-y-auto rounded-lg border p-3 sm:grid-cols-2">
          {scope.teams.map((team) => (
            <label key={team.id} className="inline-flex items-center gap-2 text-sm mr-5">
              <input
                type="checkbox"
                className="accent-primary"
                checked={draft.team_ids.includes(team.id)}
                onChange={(event) =>
                  change(
                    "team_ids",
                    event.target.checked ? [...draft.team_ids, team.id] : draft.team_ids.filter((id) => id !== team.id),
                  )
                }
              />
              {team.name}
            </label>
          ))}
        </div>
      )}

      {allowIndividuals && stale.length > 0 && (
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
      {allowIndividuals && participants.length > 0 && (
        <div className="rounded-lg border p-3 text-sm">
          <div className="flex flex-wrap items-center gap-2 font-medium">
            {t("monthlyForms.studio.credits.memberScopeLabel")}
            <span className="rounded-md bg-muted px-2 py-1 text-xs">
              {t("monthlyForms.studio.credits.teamCount", { n: new Set(recipients.map((p) => p.team_id)).size })}
            </span>
            <span className="rounded-md bg-primary/10 px-2 py-1 text-xs text-primary">
              {t("monthlyForms.studio.credits.personCount", { n: recipients.length })}
            </span>
          </div>
          <div className="my-3 flex flex-wrap gap-4">
            <label className="flex items-center gap-1.5">
              <input
                type="radio"
                name={group + "-people"}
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
                name={group + "-people"}
                checked={individuals}
                onChange={() => chooseIndividuals(true)}
              />
              {t("monthlyForms.studio.scopePeople")}
            </label>
          </div>
          <p className="mb-3 text-sm leading-6 text-muted-foreground">
            {s(individuals ? "fixedRosterHelp" : "teamRosterHelp")}
          </p>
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
        </div>
      )}
    </>
  );
}
