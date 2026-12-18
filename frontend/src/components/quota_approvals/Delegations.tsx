"use client";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useI18n } from "@/i18n";
import { quotaApprovalAPI } from "@/lib/http/quotaApprovals";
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
import { QuotaError, QuotaPersonSelect, quotaTime } from "./Shared";
import { wallInput, wallISO } from "../monthly_forms/zone";
import { quotaDelegationStatus, validQuotaDelegation } from "./state";
import type { QuotaContext, QuotaDelegation, QuotaDelegationInput } from "./types";

/** 有效期代理管理；接收实时授权候选范围，提供新增/编辑/撤销，不支持代理链或隐式扩大团队范围。 */
export default function QuotaDelegations({
  context,
  accessToken,
  organizationID,
}: {
  context: QuotaContext;
  accessToken: string;
  organizationID: string;
}) {
  const { t, locale } = useI18n();
  const rows = useQuery({
    queryKey: ["quota-delegations", accessToken, organizationID],
    queryFn: () => quotaApprovalAPI.delegations(accessToken, organizationID),
    retry: false,
  });
  const [editor, setEditor] = useState<(QuotaDelegationInput & { id?: string }) | null>(null);
  const [busy, setBusy] = useState(false),
    [invalid, setInvalid] = useState(false),
    [notice, setNotice] = useState("");
  const [error, setError] = useState<unknown>(null);
  const allAllowed = context.permissions.some((g) => g.action === "quota.delegate" && g.team_ids.length === 0);
  /** 编辑已有代理或初始化新代理；复制范围防止改动服务器缓存，局部授权默认要求显式选择团队。 */
  const edit = (value?: QuotaDelegation) => {
    setError(null);
    setInvalid(false);
    setNotice("");
    setEditor(
      value
        ? { ...value, team_ids: [...value.team_ids] }
        : {
            principal_id: "",
            delegate_id: "",
            team_ids: allAllowed ? [] : ["__select_team__"],
            starts_at: "",
            ends_at: "",
            enabled: true,
            revision: 0,
          },
    );
  };
  /** 保存代理的绝对时间和范围；验证失败不发送，接口失败保留编辑内容，成功只刷新代理列表。 */
  const save = async () => {
    if (!editor) return;
    setInvalid(!validQuotaDelegation(editor));
    if (!validQuotaDelegation(editor)) return;
    setBusy(true);
    setError(null);
    try {
      await quotaApprovalAPI.saveDelegation(accessToken, organizationID, editor.id ?? null, editor);
      setEditor(null);
      setNotice(editor.enabled ? "delegationSaved" : "delegationRevoked");
      await rows.refetch();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-3xl text-sm leading-6 text-muted-foreground">{t("quotaApprovals.delegationHint")}</p>
        <Button onClick={() => edit()}>{t("quotaApprovals.addDelegation")}</Button>
      </div>
      <QuotaError error={rows.error || (!editor ? error : null)} />
      {notice && (
        <p role="status" className="text-sm text-emerald-700">
          {t(`quotaApprovals.${notice}`)}
        </p>
      )}
      {rows.isPending && <p role="status">{t("quotaApprovals.loading")}</p>}
      {rows.isError && (
        <Button variant="outline" onClick={() => void rows.refetch()}>
          {t("quotaApprovals.refresh")}
        </Button>
      )}
      {rows.data?.delegations.length === 0 && (
        <p className="rounded-xl border border-dashed p-8 text-center text-sm text-muted-foreground">
          {t("quotaApprovals.noDelegations")}
        </p>
      )}
      <div className="grid gap-4 lg:grid-cols-2">
        {(!rows.isError ? rows.data?.delegations : [])?.map((row) => (
          <article key={row.id} className="space-y-3 rounded-xl border bg-card p-5">
            <div className="flex justify-between gap-3">
              <div className="min-w-0">
                <p className="break-words font-medium">
                  {row.principal_name || row.principal_email || t("quotaApprovals.unknownPerson")} →{" "}
                  {row.delegate_name || row.delegate_email || t("quotaApprovals.unknownPerson")}
                </p>
                <p className="mt-1 break-words text-xs text-muted-foreground">
                  {row.principal_email} · {row.delegate_email}
                </p>
              </div>
              <span className="shrink-0 text-xs text-muted-foreground">
                {t(`quotaApprovals.${quotaDelegationStatus(row, rows.dataUpdatedAt)}`)}
              </span>
            </div>
            <p className="text-sm text-muted-foreground">
              {quotaTime(row.starts_at, locale, t("quotaApprovals.unknownTime"))} –{" "}
              {quotaTime(row.ends_at, locale, t("quotaApprovals.unknownTime"))}
            </p>
            <p className="text-sm">
              {row.team_ids.length
                ? row.team_ids
                    .map((id) => context.teams.find((team) => team.id === id)?.name ?? t("quotaApprovals.unknownTeam"))
                    .join(" · ")
                : t("quotaApprovals.allTeams")}
            </p>
            <Button variant="outline" size="sm" onClick={() => edit(row)}>
              {t("quotaApprovals.editDelegation")}
            </Button>
          </article>
        ))}
      </div>
      {editor && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setEditor(null);
          }}
        >
          <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-xl">
            <DialogHeader>
              <DialogTitle>{t("quotaApprovals.delegationTitle")}</DialogTitle>
              <DialogDescription>{t("quotaApprovals.delegationHint")}</DialogDescription>
            </DialogHeader>
            <fieldset disabled={busy} className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-2">
                <QuotaPersonSelect
                  label={t("quotaApprovals.principal")}
                  value={editor.principal_id}
                  members={context.members}
                  onChange={(principal_id) => setEditor({ ...editor, principal_id })}
                />
                <QuotaPersonSelect
                  label={t("quotaApprovals.delegate")}
                  value={editor.delegate_id}
                  members={context.members}
                  exclude={editor.principal_id}
                  onChange={(delegate_id) => setEditor({ ...editor, delegate_id })}
                />
                <label className="grid gap-2 text-sm font-medium">
                  {t("quotaApprovals.startsAt")}
                  <Input
                    type="datetime-local"
                    value={wallInput(editor.starts_at, "Asia/Shanghai").slice(0, 16)}
                    onChange={(e) =>
                      setEditor({ ...editor, starts_at: wallISO(e.target.value, "Asia/Shanghai") ?? "" })
                    }
                  />
                </label>
                <label className="grid gap-2 text-sm font-medium">
                  {t("quotaApprovals.endsAt")}
                  <Input
                    type="datetime-local"
                    value={wallInput(editor.ends_at, "Asia/Shanghai").slice(0, 16)}
                    onChange={(e) => setEditor({ ...editor, ends_at: wallISO(e.target.value, "Asia/Shanghai") ?? "" })}
                  />
                </label>
              </div>
              <fieldset className="space-y-3 rounded-lg bg-muted/40 p-4">
                <legend className="text-sm font-medium">{t("quotaApprovals.scope")}</legend>
                {allAllowed && (
                  <label className="flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      checked={editor.team_ids.length === 0}
                      onChange={(e) => setEditor({ ...editor, team_ids: e.target.checked ? [] : ["__select_team__"] })}
                    />
                    {t("quotaApprovals.allTeams")}
                  </label>
                )}
                {editor.team_ids.length > 0 &&
                  context.teams.map((team) => (
                    <label className="flex items-center gap-2 text-sm" key={team.id}>
                      <input
                        type="checkbox"
                        checked={editor.team_ids.includes(team.id)}
                        onChange={(e) => {
                          const ids = e.target.checked
                            ? [...editor.team_ids.filter((id) => id !== "__select_team__"), team.id]
                            : editor.team_ids.filter((id) => id !== team.id);
                          setEditor({ ...editor, team_ids: ids.length ? ids : ["__select_team__"] });
                        }}
                      />
                      {team.name}
                    </label>
                  ))}
              </fieldset>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={editor.enabled}
                  onChange={(e) => setEditor({ ...editor, enabled: e.target.checked })}
                />
                {t("quotaApprovals.delegationEnabled")}
              </label>
            </fieldset>
            {invalid && (
              <p role="alert" className="text-sm text-destructive">
                {t("quotaApprovals.invalidDelegation")}
              </p>
            )}
            <QuotaError error={error} />
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setEditor(null)}>
                {t("quotaApprovals.cancel")}
              </Button>
              <Button disabled={busy} onClick={() => void save()}>
                {t("quotaApprovals.saveDelegation")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
