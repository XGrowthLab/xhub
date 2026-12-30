"use client";

import { wallInput, wallISO } from "./zone";
import { Fragment, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, Copy, Plus, Search, ShieldCheck, Users } from "lucide-react";
import { useMonthlyPage } from "./MonthlyPager";
import { MonthlyEmptyState } from "./MonthlyLayout";
import { useT } from "@/i18n";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { MonthlyErrorNotice } from "./MonthlyControls";
import { monthlyActions, type MonthlyRole, type MonthlyOrganization, type MonthlyAction } from "./types";

/** 角色卡将范围完全相同的操作合并为一栏。入参为角色授权，返回按首次出现顺序排列的范围与动作。
 * 团队顺序不同视作相同范围；全组织始终独立，不合并部分重叠团队，也不改写编辑器原始数据。 */
export function groupRoleGrants(grants: MonthlyRole["grants"]) {
  const scopes = new Map<string, { key: string; teams: string[]; actions: MonthlyAction[] }>();
  for (const grant of grants) {
    const key = JSON.stringify([...grant.team_ids].sort());
    const group = scopes.get(key) ?? { key, teams: grant.team_ids, actions: [] as MonthlyAction[] };
    group.actions.push(grant.action);
    scopes.set(key, group);
  }
  return [...scopes.values()];
}

/** 按动作编辑团队范围；接收组织、动作及已有范围，返回选择器，通过 onChange 返回完整范围。
 * 空数组代表整个组织；选中指定范围但未选团队时使用本地哨兵，保存前拒绝，防止误扩大权限。 */
function GrantScope({
  organization,
  action,
  teamIDs,
  onChange,
}: {
  organization: MonthlyOrganization;
  action: MonthlyAction;
  teamIDs: string[];
  onChange: (ids: string[]) => void;
}) {
  const t = useT();
  const specific = teamIDs.length > 0;
  return (
    <fieldset className="monthly-enter mt-2 flex min-w-0 flex-wrap gap-x-4 gap-y-2 rounded-lg bg-background/70 p-2 sm:ml-5">
      <legend className="sr-only">
        {t("monthlyForms.roleScope", { action: t(`monthlyForms.permission.${action.replace(".", "_")}`) })}
      </legend>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="radio"
          name={`scope-${action}`}
          checked={!specific}
          onChange={() => onChange([])}
          className="accent-primary"
        />
        {t("monthlyForms.allTeams")}
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="radio"
          name={`scope-${action}`}
          checked={specific}
          onChange={() => onChange(["__select_team__"])}
          className="accent-primary"
        />
        {t("monthlyForms.specificTeams")}
      </label>
      {specific && (
        <div className="monthly-enter grid max-h-36 w-full gap-1.5 overflow-y-auto border-t pt-2 [grid-template-columns:repeat(auto-fit,minmax(min(100%,9rem),1fr))]">
          {organization.teams.map((team) => (
            <label
              className="flex min-w-0 cursor-pointer items-center gap-2 break-words rounded-md px-1.5 py-1 text-sm hover:bg-muted"
              key={team.id}
            >
              <input
                type="checkbox"
                checked={teamIDs.includes(team.id)}
                className="accent-primary"
                onChange={(event) => {
                  const next = event.target.checked
                    ? [...teamIDs.filter((id) => id !== "__select_team__"), team.id]
                    : teamIDs.filter((id) => id !== team.id);
                  onChange(next.length ? next : ["__select_team__"]);
                }}
              />
              {team.name}
            </label>
          ))}
        </div>
      )}
    </fieldset>
  );
}

/** 月度业务角色管理，仅在已启用月度额度的组织提示负责人自带的两类审批权。参数为已授权组织及会话，返回角色列表、动作范围编辑与成员授权。
 * 仅组织/平台管理员挂载，后台仍逐次鉴权；角色、成员保存分别提交修订号，失败不伪装为成功。卡片根据实际可用宽度排列，长名称分行显示。 */
export default function MonthlyRoles({
  organization,
  accessToken,
}: {
  organization: MonthlyOrganization;
  accessToken: string;
}) {
  const t = useT();
  const roles = useQuery({
    queryKey: ["monthly-roles", accessToken, organization.id],
    queryFn: () => monthlyAPI.roles(accessToken, organization.id),
    retry: false,
  });
  const [editor, setEditor] = useState<MonthlyRole | null>(null);
  const [members, setMembers] = useState<MonthlyRole | null>(null);
  const [deleting, setDeleting] = useState<MonthlyRole | null>(null);
  const [search, setSearch] = useState("");
  const [keyword, findRole] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [invalid, setInvalid] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [notice, setNotice] = useState("");

  /** 打开角色草稿；参数为可选角色和是否复制，复制保留动作范围但不继承成员，避免意外授予权限。 */
  const edit = (role?: MonthlyRole, copy = false) => {
    setError(null);
    setInvalid("");
    setEditor(
      role
        ? {
            ...role,
            id: copy ? "" : role.id,
            revision: copy ? 0 : role.revision,
            name: copy ? t("monthlyForms.copyName", { name: role.name }) : role.name,
            grants: role.grants.map((grant) => ({ ...grant, team_ids: [...grant.team_ids] })),
            user_ids: copy ? [] : [...role.user_ids],
          }
        : { id: "", organization_id: organization.id, name: "", grants: [], user_ids: [], revision: 0 },
    );
  };

  /** 保存角色定义；参数无，成功刷新列表并关闭编辑器，失败保留草稿。只发送本期允许动作。 */
  const saveRole = async () => {
    if (!editor) return;
    let problem = "";
    if (editor.grants.some((grant) => grant.team_ids.includes("__select_team__"))) problem = "teams";
    if (!editor.name.trim() || !editor.grants.length) problem = "role";
    setInvalid(problem);
    if (problem) return;
    setBusy(true);
    setError(null);
    try {
      await monthlyAPI.saveRole(accessToken, { ...editor, id: editor.id || undefined });
      setEditor(null);
      setNotice("roleSaved");
      await roles.refetch();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  /** 保存成员授权或删除角色；参数指定操作，成功更新列表，失败保持对话框与修订号以提示冲突。 */
  const mutateRole = async (operation: "members" | "delete") => {
    const role = operation === "members" ? members : deleting;
    if (!role) return;
    setBusy(true);
    setError(null);
    try {
      if (operation === "members")
        await monthlyAPI.roleMembers(accessToken, role.id, {
          user_ids: role.user_ids,
          ...(role.member_expiry
            ? {
                member_expiry: Object.fromEntries(
                  Object.entries(role.member_expiry).filter(([id]) => role.user_ids.includes(id)),
                ),
              }
            : {}),
          revision: role.revision,
          organization_id: organization.id,
        });
      else await monthlyAPI.deleteRole(accessToken, role.id, organization.id, role.revision);
      setMembers(null);
      setDeleting(null);
      setNotice(operation === "members" ? "membersSaved" : "roleDeleted");
      await roles.refetch();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  const current = roles.data?.roles.find((r) => r.id === members?.id);
  const delta =
    members && current
      ? (organization.members ?? []).flatMap((m) => {
          const before = current.user_ids.includes(m.id),
            after = members.user_ids.includes(m.id);
          let type = "";
          if (before !== after) type = after ? "addedGrant" : "lostGrant";
          else if (after && (members.member_expiry?.[m.id] ?? null) !== (current.member_expiry?.[m.id] ?? null))
            type = "changedGrant";
          return type ? [{ ...m, type }] : [];
        })
      : [];
  const teamNames = new Map(organization.teams.map((t) => [t.id, t.name]));
  const memberNames = new Map(organization.members?.map((m) => [m.id, m.name || m.email]));
  // 搜索仅在当前已授权的角色、成员名及团队内进行，不从服务端补取其他组织的目录。
  const term = keyword.trim().toLocaleLowerCase();
  const entries =
    roles.data?.roles.filter(
      (role) =>
        !term ||
        [
          role.name,
          ...role.user_ids.map((id) => memberNames.get(id)),
          ...role.grants.flatMap((g) => [
            t(`monthlyForms.permission.${g.action.replaceAll(".", "_")}`),
            ...(g.team_ids.length ? g.team_ids.map((id) => teamNames.get(id)) : [t("monthlyForms.allScope")]),
          ]),
        ].some((v) => v?.toLocaleLowerCase().includes(term)),
    ) ?? [];
  // 只合并展示单团队的纯审批角色。通用审批可能还承担团队提额，不能据此认定冗余或撤销授权。
  // 搜索时直接显示所有命中项，跨团队、全组织和复合角色始终独立显示。
  const reviews =
    organization.monthly_credits && !term
      ? entries.filter(
          ({ grants }) => grants.length === 1 && grants[0].action === "quota.review" && grants[0].team_ids.length === 1,
        )
      : [];
  const grouped = new Set(reviews);
  const standalone = reviews.length > 1 ? entries.filter((role) => !grouped.has(role)) : entries;
  const { items, pager } = useMonthlyPage(reviews, 6, JSON.stringify([organization.id, expanded, term]));
  const visibleMembers = (organization.members ?? []).filter((member) =>
    `${member.name} ${member.email} ${member.id} ${teamNames.get(member.team_id ?? "") ?? ""}`
      .toLocaleLowerCase()
      .includes(search.toLocaleLowerCase()),
  );

  /** 打开独立成员授权窗口；参数为已读角色，复制成员列表并清理筛选和错误，不直接修改后台授权。 */
  const editMembers = (role: MonthlyRole) => {
    setMembers({ ...role, user_ids: [...role.user_ids] });
    setSearch("");
    setError(null);
  };
  /** 将已筛选或已分页的授权条目渲染为角色卡。两组共用原角色编号、成员和编辑回调，
   * 空列表不生成容器，翻页和收起不更改任何权限或正在编辑的草稿。 */
  function roleCards(rows: MonthlyRole[]) {
    if (!rows.length) return null;
    return (
      <div className="monthly-role-list grid gap-4">
        {rows.map((role) => (
          <section
            key={role.id}
            className="monthly-card flex min-w-0 flex-col gap-3 rounded-2xl border bg-card p-4 shadow-xs sm:p-5"
            aria-label={role.name}
          >
            <div className="flex items-start justify-between gap-3">
              <h3 className="flex min-w-0 flex-wrap items-center gap-2 font-semibold">
                <span className="hidden size-8 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary sm:grid">
                  <ShieldCheck aria-hidden className="size-4" />
                </span>
                <span className="min-w-0 break-words [overflow-wrap:anywhere]">{role.name}</span>
                {role.expires_at && (
                  <span className="ml-2 text-xs font-normal text-muted-foreground">
                    {t("monthlyForms.studio.expires")} · {wallInput(role.expires_at, "Asia/Shanghai").replace("T", " ")}
                  </span>
                )}
              </h3>
              <span className="shrink-0 rounded-full bg-muted px-2.5 py-1 text-xs font-medium tabular-nums">
                {t("monthlyForms.memberCount", { count: role.user_ids.length })}
              </span>
            </div>
            {role.user_ids.length > 0 && (
              <p className="text-sm text-muted-foreground [overflow-wrap:anywhere]">
                {role.user_ids
                  .map((id) => memberNames.get(id))
                  .filter(Boolean)
                  .slice(0, 5)
                  .join(" / ")}
                {role.user_ids.length > 5 && " …"}
              </p>
            )}
            <dl className="divide-y rounded-xl bg-muted/35 px-3 text-sm">
              {groupRoleGrants(role.grants).map((group) => (
                <div key={group.key} className="space-y-1.5 py-2.5 [overflow-wrap:anywhere]">
                  <dt
                    className={
                      "text-xs font-semibold " +
                      (group.teams.length ? "text-muted-foreground" : "text-sky-800 dark:text-sky-200")
                    }
                  >
                    {group.teams.length
                      ? group.teams.map((id) => teamNames.get(id) || t("budgetCycles.unknownTeam")).join(" / ")
                      : t("monthlyForms.allScope")}
                  </dt>
                  <dd className="flex flex-wrap gap-1.5">
                    {group.actions.map((action) => (
                      <span key={action} className="rounded-md border bg-card px-2 py-1 text-[13px] font-medium">
                        {t(`monthlyForms.permission.${action.replaceAll(".", "_")}`)}
                      </span>
                    ))}
                  </dd>
                </div>
              ))}
            </dl>
            <div className="mt-auto flex flex-wrap items-center gap-1 pt-1">
              <Button size="sm" variant="outline" onClick={() => edit(role)}>
                {t("monthlyForms.editRole")}
              </Button>
              <Button
                size="sm"
                variant="outline"
                className="border-primary/20 text-primary hover:bg-primary/5 hover:text-primary/80"
                onClick={() => editMembers(role)}
              >
                <Users aria-hidden className="size-4" />
                {t("monthlyForms.assignMembers")}
              </Button>
              <Button size="sm" variant="ghost" onClick={() => edit(role, true)}>
                <Copy aria-hidden className="size-4" />
                {t("monthlyForms.copyRole")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto text-muted-foreground hover:bg-destructive/5 hover:text-destructive"
                onClick={() => {
                  setDeleting(role);
                  setError(null);
                }}
              >
                {t("monthlyForms.deleteRole")}
              </Button>
            </div>
          </section>
        ))}
      </div>
    );
  }
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="relative min-w-0 flex-1 basis-48 sm:max-w-sm">
          <Search
            aria-hidden
            className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            type="search"
            aria-label={t("monthlyForms.searchRoles")}
            placeholder={t("monthlyForms.roleSearchHint")}
            value={keyword}
            onChange={(e) => findRole(e.target.value)}
            className="h-9 bg-card pl-9"
          />
        </label>
        <Button onClick={() => edit()}>
          <Plus aria-hidden className="size-4" />
          {t("monthlyForms.createRole")}
        </Button>
      </div>
      {organization.monthly_credits && (
        <p className="text-sm text-muted-foreground">{t("monthlyForms.teamReviewHint")}</p>
      )}
      <MonthlyErrorNotice error={roles.error || (!editor && !members && !deleting ? error : null)} />
      {notice && (
        <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">
          {t(`monthlyForms.${notice}`)}
        </p>
      )}
      {roles.isPending && <p role="status">{t("monthlyForms.loading")}</p>}
      {!roles.isPending && !roles.isError && !roles.data?.roles.length && (
        <MonthlyEmptyState icon={ShieldCheck} title={t("monthlyForms.noRoles")} />
      )}
      {!!roles.data?.roles.length && !entries.length && (
        <p role="status" className="rounded-xl border bg-card p-6 text-center text-sm text-muted-foreground">
          {t("monthlyForms.roleNoMatch")}
        </p>
      )}
      {reviews.length > 1 && (
        <Button
          type="button"
          variant="outline"
          className="w-full justify-start rounded-xl bg-card px-4 py-3 h-auto"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          <ShieldCheck aria-hidden className="text-primary" />
          {t("monthlyForms.teamReviewRoles", { count: reviews.length })}
          <ChevronDown
            aria-hidden
            className={`ml-auto motion-safe:transition-transform ${expanded ? "rotate-180" : ""}`}
          />
        </Button>
      )}
      {expanded && reviews.length > 1 && (
        <div className="space-y-3">
          {roleCards(items)}
          {pager}
        </div>
      )}
      {roleCards(standalone)}
      {editor && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setEditor(null);
          }}
        >
          <DialogContent className="monthly-surface max-h-[90dvh] overflow-y-auto sm:max-w-3xl">
            <DialogHeader>
              <DialogTitle>{t(editor.id ? "monthlyForms.editRole" : "monthlyForms.createRole")}</DialogTitle>
              <DialogDescription>{t("monthlyForms.roleHint")}</DialogDescription>
            </DialogHeader>
            <MonthlyErrorNotice error={error} />
            {invalid && (
              <p role="alert" className="text-sm text-destructive">
                {t(`monthlyForms.validation.${invalid}`)}
              </p>
            )}
            <fieldset disabled={busy} className="grid min-w-0 gap-4 sm:grid-cols-2">
              <label className="grid gap-2 text-sm font-medium">
                {t("monthlyForms.roleName")}
                <Input
                  value={editor.name}
                  maxLength={100}
                  onChange={(event) => setEditor({ ...editor, name: event.target.value })}
                />
              </label>
              <label className="grid gap-2 text-sm font-medium">
                {t("monthlyForms.studio.expires")}
                <Input
                  type="datetime-local"
                  value={editor.expires_at ? wallInput(editor.expires_at, "Asia/Shanghai") : ""}
                  onChange={(e) => setEditor({ ...editor, expires_at: wallISO(e.target.value, "Asia/Shanghai") })}
                />
              </label>
              <fieldset className="grid min-w-0 gap-2 sm:col-span-2 sm:grid-cols-2">
                <legend className="mb-3 text-sm font-semibold">{t("monthlyForms.permissions")}</legend>
                <p className="text-sm text-muted-foreground sm:col-span-2">{t("monthlyForms.studio.scopeWarning")}</p>
                {monthlyActions
                  .slice()
                  .sort(
                    (a, b) =>
                      Number(a.startsWith("model.")) * 2 +
                      Number(/^(quota|workflow|pool|cycle)\./.test(a)) -
                      (Number(b.startsWith("model.")) * 2 + Number(/^(quota|workflow|pool|cycle)\./.test(b))),
                  )
                  .map((action) => {
                    const grant = editor.grants.find((item) => item.action === action);
                    return (
                      <Fragment key={action}>
                        {["form.read", "cycle.confirm", "model.read"].includes(action) && (
                          <p className="pt-3 text-sm font-semibold sm:col-span-2">
                            {t(
                              "monthlyForms.studio." +
                                (
                                  {
                                    "form.read": "accessForm",
                                    "model.read": "accessModel",
                                    "cycle.confirm": "accessCycle",
                                  } as Record<string, string>
                                )[action],
                            )}
                          </p>
                        )}
                        <div className="monthly-grant min-w-0 self-start rounded-xl border p-3 has-[:checked]:border-primary/30 has-[:checked]:bg-primary/[.04]">
                          <label className="flex cursor-pointer items-center gap-2 text-sm font-medium">
                            <input
                              type="checkbox"
                              className="accent-primary"
                              checked={Boolean(grant)}
                              onChange={(event) =>
                                setEditor({
                                  ...editor,
                                  grants: event.target.checked
                                    ? [
                                        ...editor.grants,
                                        { action, team_ids: action === "workflow.manage" ? [] : ["__select_team__"] },
                                      ]
                                    : editor.grants.filter((item) => item.action !== action),
                                })
                              }
                            />
                            {t(`monthlyForms.permission.${action.replace(".", "_")}`)}
                          </label>
                          {grant && action === "workflow.manage" && (
                            <p className="mt-2 text-xs text-muted-foreground">{t("monthlyForms.studio.org")}</p>
                          )}
                          {grant && action === "entry.supplement" && (
                            <p className="ml-6 text-sm text-muted-foreground">
                              {t("monthlyForms.studio.requiresRead")}
                            </p>
                          )}
                          {grant && action === "cycle.confirm" && (
                            <p className="ml-6 text-sm text-muted-foreground">{t("monthlyForms.studio.grantHint")}</p>
                          )}
                          {grant && action !== "workflow.manage" && (
                            <GrantScope
                              organization={organization}
                              action={action}
                              teamIDs={grant.team_ids}
                              onChange={(team_ids) =>
                                setEditor({
                                  ...editor,
                                  grants: editor.grants.map((item) =>
                                    item.action === action ? { ...item, team_ids } : item,
                                  ),
                                })
                              }
                            />
                          )}
                        </div>
                      </Fragment>
                    );
                  })}
              </fieldset>
            </fieldset>
            <DialogFooter className="sticky -bottom-6 z-sticky -mx-6 flex-row justify-end border-t bg-background px-6 py-3">
              <Button variant="outline" disabled={busy} onClick={() => setEditor(null)}>
                {t("monthlyForms.cancel")}
              </Button>
              <Button disabled={busy} onClick={saveRole}>
                {t(busy ? "monthlyForms.pending" : "monthlyForms.saveRole")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {members && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setMembers(null);
          }}
        >
          <DialogContent className="monthly-surface max-h-[90dvh] overflow-y-auto sm:max-w-xl">
            <DialogHeader>
              <DialogTitle>{t("monthlyForms.assignMembers")}</DialogTitle>
              <DialogDescription>{members.name}</DialogDescription>
            </DialogHeader>
            <MonthlyErrorNotice error={error} />
            <Input
              aria-label={t("monthlyForms.memberSearch")}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <fieldset disabled={busy} className="max-h-80 space-y-2 overflow-y-auto">
              <legend className="sr-only">{t("monthlyForms.members")}</legend>
              {visibleMembers.map((member) => (
                <div
                  key={member.id}
                  className="monthly-grant space-y-2 rounded-xl border p-3 text-sm has-[:checked]:border-primary/30 has-[:checked]:bg-primary/[.04]"
                >
                  <label className="flex items-center gap-3">
                    <input
                      type="checkbox"
                      className="accent-primary"
                      checked={members.user_ids.includes(member.id)}
                      onChange={(event) =>
                        setMembers({
                          ...members,
                          user_ids: event.target.checked
                            ? [...members.user_ids, member.id]
                            : members.user_ids.filter((id) => id !== member.id),
                        })
                      }
                    />
                    <span className="min-w-0">
                      <span className="block font-medium">
                        {member.name || member.email} ·{" "}
                        {teamNames.get(member.team_id ?? "") || t("budgetCycles.unknownTeam")}
                      </span>
                      <span className="block break-all text-xs text-muted-foreground">{member.email}</span>
                    </span>
                  </label>
                  {members.user_ids.includes(member.id) && (
                    <label className="grid gap-1 text-xs text-muted-foreground">
                      {t("monthlyForms.studio.grantEnd")}
                      <Input
                        type="datetime-local"
                        value={wallInput(members.member_expiry?.[member.id] || "", "Asia/Shanghai")}
                        onChange={(e) =>
                          setMembers({
                            ...members,
                            member_expiry: {
                              ...members.member_expiry,
                              [member.id]: wallISO(e.target.value, "Asia/Shanghai"),
                            },
                          })
                        }
                      />
                    </label>
                  )}
                </div>
              ))}
              {!visibleMembers.length && <p className="text-sm text-muted-foreground">{t("monthlyForms.noMembers")}</p>}
            </fieldset>
            <div className="max-h-40 space-y-2 overflow-auto rounded-xl bg-muted/50 p-3 text-sm">
              <b>{t("monthlyForms.studio.reviewGrant")}</b>
              <p className="text-xs text-muted-foreground">{t("monthlyForms.studio.accessNote")}</p>
              {members.grants.map((g) => (
                <p key={g.action} className="flex flex-wrap justify-between gap-x-3 gap-y-1 text-sm">
                  <span className="font-medium">{t("monthlyForms.permission." + g.action.replace(".", "_"))}</span>
                  {g.team_ids.length
                    ? organization.teams
                        .filter((t) => g.team_ids.includes(t.id))
                        .map((t) => t.name)
                        .join(" / ")
                    : t("monthlyForms.allTeams")}
                </p>
              ))}
              {delta.length ? (
                delta.map((d) => (
                  <p key={d.id} className="text-xs font-medium">
                    <span className="mr-2 rounded-md bg-muted px-2 py-1">{t("monthlyForms.studio." + d.type)}</span>
                    <strong>{d.name || d.email}</strong>
                  </p>
                ))
              ) : (
                <p>{t("monthlyForms.studio.unchangedGrant")}</p>
              )}
            </div>
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setMembers(null)}>
                {t("monthlyForms.cancel")}
              </Button>
              <Button disabled={busy} onClick={() => mutateRole("members")}>
                {t(busy ? "monthlyForms.pending" : "monthlyForms.saveMembers")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      {deleting && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setDeleting(null);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t("monthlyForms.deleteRole")}</DialogTitle>
              <DialogDescription>{t("monthlyForms.deleteRoleHint")}</DialogDescription>
            </DialogHeader>
            <p className="font-medium">{deleting.name}</p>
            <MonthlyErrorNotice error={error} />
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setDeleting(null)}>
                {t("monthlyForms.cancel")}
              </Button>
              <Button variant="destructive" disabled={busy} onClick={() => mutateRole("delete")}>
                {t("monthlyForms.deleteRole")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
