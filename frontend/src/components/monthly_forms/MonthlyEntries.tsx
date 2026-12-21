"use client";

import CollectionRoster from "./CollectionRoster";
import { type Operations, useStudioText } from "./studio";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { useI18n } from "@/i18n";
import { monthlyAPI, fetchMonthlyReport } from "@/lib/http/monthlyForms";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { MonthlyErrorNotice, MonthlySelect, saveMonthlyDownload } from "./MonthlyControls";
import { formatMonthlyDate } from "./formState";
import type { MonthlyAction, MonthlyEntry, MonthlyForm } from "./types";

/** 授权范围内的名册、补录与报表；接收已发布表单和当前资源权限，接口逐次验证范围。
 * 补录携带修订号与原因，导出只在后台成功后下载；不从浏览器行数推断导出人数。 */
export default function MonthlyEntries({
  form,
  permissions,
  accessToken,
  ops,
  closed = false,
  go,
}: {
  form: MonthlyForm;
  permissions: MonthlyAction[];
  accessToken: string;
  ops?: Operations;
  closed?: boolean;
  go?: (team: string) => void;
}) {
  const { t, locale } = useI18n();
  const { s, money } = useStudioText();
  const queryClient = useQueryClient();
  const readable = permissions.includes("entry.read");
  const entries = useQuery({
    queryKey: ["monthly-entries", accessToken, form.id, closed],
    refetchInterval: ops ? 30000 : false,
    queryFn: () => monthlyAPI.entries(accessToken, form.id),
    enabled: readable,
    retry: false,
  });
  const [editing, setEditing] = useState<MonthlyEntry | null>(null);
  const [option, setOption] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [invalid, setInvalid] = useState("");
  const [notice, setNotice] = useState("");
  const [page, setPage] = useState(0);
  const rows = entries.data?.entries ?? [];
  const canExport = permissions.includes("entry.export") || permissions.includes("usage.export");
  const canEdit = permissions.includes("entry.supplement") && rows.some((row) => row.can_supplement);
  const legacyColumns = [
    "employee",
    "team",
    "choice",
    "submissionStatus",
    "lastUpdated",
    ...(canEdit ? ["actions"] : []),
  ];
  const pages = Math.max(1, Math.ceil(rows.length / 25));
  const pageIndex = Math.min(page, pages - 1);

  /** 提交一条补录；无参数，空原因不发请求，保存成功刷新名册，冲突保留输入与旧修订号供排查。 */
  const save = async () => {
    let problem = "";
    if (!reason.trim()) problem = "reason";
    if (!option) problem = "choice";
    setInvalid(problem);
    if (!editing || !option || !reason.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await monthlyAPI.supplement(accessToken, form.id, editing.user_id, {
        option_id: option,
        revision: editing.revision,
        reason: reason.trim(),
      });
      setEditing(null);
      setNotice("corrected");
      await entries.refetch();
      if (form.studio) await queryClient.invalidateQueries({ queryKey: ["cycle-studio", accessToken] });
      if (form.linked) await queryClient.invalidateQueries({ queryKey: ["benefits", accessToken, form.id] });
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  /** 导出指定报表；参数为选择/用量类型，成功保存后给出提示，失败展示错误且不产生下载。 */
  const exportReport = async (kind: "choices" | "usage", members?: string[]) => {
    setBusy(true);
    setError(null);
    setNotice("");
    try {
      saveMonthlyDownload(await fetchMonthlyReport(accessToken, form.id, kind, members ? { locale, members } : locale));
      setNotice("exported");
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(false);
    }
  };

  /** 打开目标成员补录草稿；参数为服务端答卷，返回无值，清除上次错误但保留后台版本信息。 */
  const editEntry = (entry: MonthlyEntry) => {
    setEditing(entry);
    setOption(entry.effective_option_id);
    setReason("");
    setError(null);
    setInvalid("");
  };

  const legacyHint = form.linked ? "verifyAgain" : "correctArchive";
  const closedHint = form.automatic ? "autoCorrection" : legacyHint;
  const correctionHint = closed ? closedHint : "whileOpen";
  const correcting = ops && editing && editing.source !== "unfilled";
  const unchanged = !!correcting && option === editing?.option_id;
  return (
    <section className="space-y-4" aria-label={ops ? undefined : t("monthlyForms.entries")}>
      {!ops && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="font-semibold">{t("monthlyForms.entries")}</h3>
            <div className="flex flex-wrap gap-2">
              {permissions.includes("entry.export") && (
                <Button variant="outline" disabled={busy} onClick={() => exportReport("choices")}>
                  <Download aria-hidden className="size-4" />
                  {t("monthlyForms.exportChoices")}
                </Button>
              )}
              {permissions.includes("usage.export") && (
                <Button variant="outline" disabled={busy} onClick={() => exportReport("usage")}>
                  <Download aria-hidden className="size-4" />
                  {t("monthlyForms.exportUsage")}
                </Button>
              )}
            </div>
          </div>
          {canExport && (
            <p className="text-xs text-muted-foreground">
              {t(readable ? "monthlyForms.exportHint" : "monthlyForms.exportOnly")}
            </p>
          )}
        </>
      )}
      <MonthlyErrorNotice error={entries.error || (!editing ? error : null)} />
      {notice && (
        <p role="status" className="text-sm text-emerald-700 dark:text-emerald-400">
          {t(`monthlyForms.${notice}`)}
        </p>
      )}
      {ops && (
        <fieldset disabled={busy} className="min-w-0">
          {readable && entries.isPending && <p role="status">{t("monthlyForms.loading")}</p>}
          {entries.isError && (
            <Button variant="outline" onClick={() => entries.refetch()}>
              {t("monthlyForms.retry")}
            </Button>
          )}
          {!entries.isError && (!readable || !entries.isPending) && (
            <CollectionRoster
              ops={ops}
              form={form}
              entries={readable ? rows : []}
              closed={closed}
              permissions={permissions}
              edit={editEntry}
              download={exportReport}
              go={go}
              reload={() => {
                if (readable) void entries.refetch();
                void ops.refresh();
              }}
            />
          )}
        </fieldset>
      )}
      {!ops &&
        readable &&
        !entries.isError &&
        (entries.isPending ? (
          <p role="status">{t("monthlyForms.loading")}</p>
        ) : (
          <div className="rounded-xl border">
            <Table className="min-w-[640px] table-fixed [&_td]:whitespace-normal [&_td]:break-words [&_th]:whitespace-normal">
              <TableHeader>
                <TableRow>
                  {legacyColumns.map((key) => (
                    <TableHead
                      key={key}
                      className={({ employee: "w-[22%]", actions: "w-[14%]" } as Record<string, string>)[key]}
                    >
                      {t(`monthlyForms.${key}`)}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.slice(pageIndex * 25, pageIndex * 25 + 25).map((entry) => (
                  <TableRow key={entry.user_id}>
                    <TableCell>
                      <span className="block font-medium">{entry.name || entry.email}</span>
                      <span className="block break-all text-xs text-muted-foreground">{entry.email}</span>
                    </TableCell>
                    <TableCell>{entry.team_name || "—"}</TableCell>
                    <TableCell>
                      {form.options.find((item) => item.id === entry.effective_option_id)?.label || "—"}
                    </TableCell>
                    <TableCell>
                      <span
                        className={
                          entry.source === "unfilled"
                            ? "text-amber-700 dark:text-amber-400"
                            : "text-emerald-700 dark:text-emerald-400"
                        }
                      >
                        {t(
                          form.studio && entry.source === "unfilled" && !form.default_option_id
                            ? "monthlyForms.studio.noDef"
                            : `monthlyForms.source.${entry.source}`,
                        )}
                      </span>
                      {entry.reason && (
                        <p className="mt-1 max-w-xs whitespace-pre-wrap text-xs text-muted-foreground">
                          {entry.reason}
                        </p>
                      )}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {formatMonthlyDate(entry.updated_at, locale, "Asia/Shanghai")}
                    </TableCell>
                    {canEdit && (
                      <TableCell>
                        {entry.can_supplement && permissions.includes("entry.supplement") && (
                          <Button size="sm" variant="outline" onClick={() => editEntry(entry)}>
                            {t("monthlyForms.supplement")}
                          </Button>
                        )}
                      </TableCell>
                    )}
                  </TableRow>
                ))}
                {!rows.length && (
                  <TableRow>
                    <TableCell colSpan={canEdit ? 6 : 5} className="py-8 text-center text-muted-foreground">
                      {t("monthlyForms.noEntries")}
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
            {pages > 1 && (
              <div className="flex items-center justify-end gap-3 border-t p-3 text-sm">
                <span>
                  {pageIndex + 1} / {pages}
                </span>
                <Button size="sm" variant="outline" disabled={pageIndex === 0} onClick={() => setPage(pageIndex - 1)}>
                  {t("monthlyForms.previous")}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={pageIndex + 1 >= pages}
                  onClick={() => setPage(pageIndex + 1)}
                >
                  {t("monthlyForms.next")}
                </Button>
              </div>
            )}
          </div>
        ))}
      {editing && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !busy) setEditing(null);
          }}
        >
          <DialogContent>
            <DialogHeader>
              <DialogTitle>
                {correcting
                  ? s("editTitle", { name: editing.name || editing.email })
                  : t("monthlyForms.supplementTitle", { name: editing.name || editing.email })}
              </DialogTitle>
              <DialogDescription>
                {t("monthlyForms.reasonHint")}
                {form.studio ? s(correctionHint) : form.linked && t("monthlyForms.benefits.correction")}
              </DialogDescription>
            </DialogHeader>
            <MonthlyErrorNotice error={error} />
            {invalid && (
              <p role="alert" className="text-sm text-destructive">
                {t(`monthlyForms.validation.${invalid}`)}
              </p>
            )}
            <fieldset disabled={busy} className="space-y-4">
              {ops && (
                <div className="rounded-lg bg-muted/40 p-3 text-sm">
                  <p>
                    {editing.team_name} · {editing.email}
                  </p>
                  <p>
                    {s("beforeChoice")} ·{" "}
                    {editing.source === "unfilled"
                      ? s("unanswered")
                      : form.options.find((o) => o.id === editing.option_id)?.label}
                  </p>
                </div>
              )}
              <label className="grid gap-2 text-sm font-medium">
                {ops ? s("afterChoice") : t("monthlyForms.choice")}
                <MonthlySelect value={option} onChange={(event) => setOption(event.target.value)}>
                  {form.options.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}
                      {ops && form.linked && item.amount_usd != null ? " · " + money(item.amount_usd) : ""}
                    </option>
                  ))}
                </MonthlySelect>
              </label>
              <label className="grid gap-2 text-sm font-medium">
                {t("monthlyForms.reason")}
                <Textarea
                  rows={3}
                  maxLength={2000}
                  value={reason}
                  onChange={(event) => setReason(event.target.value)}
                />
              </label>
            </fieldset>
            {unchanged && (
              <p role="status" className="text-sm text-muted-foreground">
                {s("keepEntry")}
              </p>
            )}
            <DialogFooter>
              <Button variant="outline" disabled={busy} onClick={() => setEditing(null)}>
                {t("monthlyForms.cancel")}
              </Button>
              <Button disabled={busy || unchanged} onClick={save}>
                {correcting && !busy
                  ? s("editEntry")
                  : t(busy ? "monthlyForms.pending" : "monthlyForms.saveCorrection")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </section>
  );
}
