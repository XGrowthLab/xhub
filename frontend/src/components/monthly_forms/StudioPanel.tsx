"use client";
import { useState, useRef, useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { monthlyAPI } from "@/lib/http/monthlyForms";
import { MonthlyErrorNotice } from "./MonthlyControls";
import { Button } from "@/components/ui/button";
import { useStudioText, box, hint, covers, type Operations } from "./studio";
import type { MonthlyForm, MonthlyOrganization } from "./types";
import { Binding, TemplateLibrary } from "./TemplateLibrary";
import { DispatchBoard } from "./DispatchBoard";
import { MyPlan, Inbox, PoolCards } from "./StudioInbox";
import { LoaderCircle, CheckCircle2 } from "lucide-react";

/** 单组织工作区。表单、批次与审批共享同一份即时快照；刷新失败时收起写入口。回执与参数绑定，防止网络重试重复扣发。 */
export default function StudioPanel({
  org,
  accessToken,
  mode,
  form,
  forms = [],
  user,
}: {
  org: MonthlyOrganization;
  accessToken: string;
  mode: "mine" | "collection" | "cycles" | "approvals" | "flow" | "catalog";
  form?: MonthlyForm;
  forms?: MonthlyForm[];
  user?: string;
}) {
  const { s } = useStudioText(),
    cache = useQueryClient();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<unknown>(null),
    [done, setDone] = useState("");
  useEffect(() => {
    if (done) {
      const timeout = setTimeout(() => setDone(""), 4500);
      return () => clearTimeout(timeout);
    }
  }, [done]);
  const preflight = useRef("");
  const receipt = useRef({ body: "", id: "" });
  const workspace = useQuery({
    queryKey: ["cycle-studio", accessToken, org.id],
    queryFn: () => monthlyAPI.studio(accessToken, org.id),
    retry: false,
    refetchInterval: 30000,
    refetchOnMount: "always",
  });
  /** 每次明确预检均强制重读，缓存过期只影响展示，后端再次校验行版本。 */
  async function refresh() {
    await workspace.refetch();
  }
  /** 写入后刷新相关查询。业务失败保留用户输入，收到持久化回执才清空表单。 */
  async function send(body: Record<string, unknown>) {
    if (busy) return false;
    setBusy(true);
    setError(null);
    setDone("");
    const key = JSON.stringify(body);
    if (receipt.current.body !== key) receipt.current = { body: key, id: crypto.randomUUID() };
    try {
      const result = await monthlyAPI.operate(accessToken, {
        organization_id: org.id,
        ...body,
        ...(body.action === "confirm" ? { previous: preflight.current } : {}),
        receipt: receipt.current.id,
      });
      if (body.action === "preflight") preflight.current = result.id;
      receipt.current.body = "";
      const message = result.count ? s("batchDone", { n: result.count, id: result.id.slice(0, 8) }) : s("saved");
      setDone(body.action === "preflight" ? "" : message);
      await cache.invalidateQueries({
        predicate: (q) =>
          ["monthly-forms", "monthly-detail", "cycle-studio"].includes(String(q.queryKey[0])) ||
          String(q.queryKey[0]).startsWith("budget-cycle"),
      });
      return true;
    } catch (err) {
      setError(err);
      await refresh();
      return false;
    } finally {
      setBusy(false);
    }
  }
  if (workspace.isError)
    return (
      <div className={box}>
        <MonthlyErrorNotice error={workspace.error} />
        <Button variant="outline" onClick={refresh}>
          {s("refresh")}
        </Button>
      </div>
    );
  if (!workspace.data)
    return (
      <p className={hint} role="status">
        {s("loading")}
      </p>
    );
  const data = { ...workspace.data, observedAt: workspace.dataUpdatedAt },
    ops: Operations = { accessToken, org, forms, send, refresh, data };
  const canPlan = covers(org, "cycle.confirm");
  return (
    <fieldset className="min-w-0 space-y-4" disabled={busy} aria-busy={busy}>
      {(error != null || done || busy) && (
        <div className="sticky top-2 z-sticky rounded-xl border bg-card p-3 shadow-sm">
          <MonthlyErrorNotice error={error} />
          {busy ? (
            <LoaderCircle className="animate-spin" aria-label={s("loading")} />
          ) : (
            done && (
              <p role="status" className="flex items-center gap-2 text-sm text-emerald-700 dark:text-emerald-400">
                <CheckCircle2 size={16} />
                {done}
              </p>
            )
          )}
        </div>
      )}
      {mode === "catalog" && (
        <section className={box}>
          <h3 className="text-base font-semibold">{s("catalog")}</h3>
          <p className={hint}>{s("catalogHint")}</p>
          {data.resources?.map((r) => (
            <div key={r.team} className="grid gap-2 border-t pt-3 sm:grid-cols-[12rem_1fr]">
              <b>{r.name}</b>
              <span className="break-all">{r.models.join(" · ") || s("noModel")}</span>
            </div>
          ))}
        </section>
      )}
      {mode === "flow" && <TemplateLibrary {...ops} kind="flow" />}
      {mode === "cycles" && (
        <>
          {canPlan && <TemplateLibrary {...ops} kind="plan" />}
          {org.permissions.includes("cycle.confirm") && <Binding {...ops} />}
          {org.permissions.some((p) => p === "entry.verify" || p === "cycle.confirm") && <DispatchBoard {...ops} />}
          <PoolCards {...ops} />
        </>
      )}
      {mode === "collection" && form?.studio && (
        <>
          {form.status === "draft" && form.permissions?.includes("cycle.confirm") && <Binding {...ops} form={form} />}
          {form.status === "published" && !form.voided && org.permissions.includes("entry.verify") && (
            <DispatchBoard {...ops} form={form} />
          )}
        </>
      )}
      {mode === "mine" && form && <MyPlan {...ops} form={form} user={user} />}
      {mode === "approvals" && <Inbox {...ops} />}
    </fieldset>
  );
}
