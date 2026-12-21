"use client";

import { wallInput, wallISO } from "./zone";
import { Fragment, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Copy, Plus, ShieldCheck, Users } from "lucide-react";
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
    <fieldset className="ml-6 mt-3 space-y-2 rounded-lg bg-muted/30 p-3">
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
        <div className="grid max-h-36 gap-2 overflow-y-auto pt-1 sm:grid-cols-2">
          {organization.teams.map((team) => (
            <label className="flex items-center gap-2 text-sm" key={team.id}>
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

/** 月度业务角色管理；参数为已授权组织及会话，返回角色列表、动作范围编辑与成员授权。
 * 仅组织/平台管理员挂载，后台仍逐次鉴权；角色、成员保存分别提交修订号，失败不伪装为成功。 */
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
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-2xl flex-1 basis-64 text-sm leading-6 text-muted-foreground">
          {t("monthlyForms.roleHint")}
        </p>
        <Button onClick={() => edit()}>
          <Plus aria-hidden className="size-4" />
          {t("monthlyForms.createRole")}
        </Button>
      </div>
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
      {!roles.isPending && Boolean(roles.data?.roles.length) && (
        <div className="grid gap-4 lg:grid-cols-2">
          {roles.data!.roles.map((role) => (
            <section key={role.id} className="space-y-4 rounded-xl border bg-card p-5" aria-label={role.name}>
              <div className="flex items-start justify-between gap-3">
                <h3 className="flex items-center gap-2 font-semibold">
                  <ShieldCheck aria-hidden className="size-4 text-primary" />
                  {role.name}
                  {role.expires_at && (
                    <span className="ml-2 text-xs font-normal text-muted-foreground">
                      {t("monthlyForms.studio.expires")} ·{" "}
                      {wallInput(role.expires_at, "Asia/Shanghai").replace("T", " ")}
                    </span>
                  )}
                </h3>
                <span className="text-xs text-muted-foreground">
                  {t("monthlyForms.memberCount", { count: role.user_ids.length })}
                </span>
              </div>
              {role.user_ids.length > 0 && (
                <p className="text-xs text-muted-foreground">
                  {role.user_ids
                    .map((id) => memberNames.get(id))
                    .filter(Boolean)
                    .slice(0, 5)
                    .join(" / ")}
                  {role.user_ids.length > 5 && " …"}
                </p>
              )}
              <ul className="space-y-2 text-sm">
                {role.grants.map((grant) => (
                  <li key={grant.action} className="flex justify-between gap-3">
                    <span>{t(`monthlyForms.permission.${grant.action.replace(".", "_")}`)}</span>
                    <span className="text-muted-foreground">
                      {grant.team_ids.length
                        ? grant.team_ids.map((id) => teamNames.get(id) || t("budgetCycles.unknownTeam")).join(" / ")
                        : t("monthlyForms.allScope")}
                    </span>
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap gap-2 border-t pt-3">
                <Button size="sm" variant="outline" onClick={() => edit(role)}>
                  {t("monthlyForms.editRole")}
                </Button>
                <Button size="sm" variant="outline" onClick={() => editMembers(role)}>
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
      )}
      {editor && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setEditor(null);
          }}
        >
          <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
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
            <fieldset disabled={busy} className="space-y-5">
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
              <fieldset className="space-y-3">
                <legend className="mb-3 text-sm font-semibold">{t("monthlyForms.permissions")}</legend>
                <p className="text-xs text-muted-foreground">{t("monthlyForms.studio.scopeWarning")}</p>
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
                          <p className="pt-2 text-xs font-semibold text-muted-foreground">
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
                        <div className="rounded-lg border p-3">
                          <label className="flex items-center gap-2 text-sm font-medium">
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
            <DialogFooter>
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
          <DialogContent>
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
                <div key={member.id} className="space-y-2 rounded-lg border p-3 text-sm">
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
