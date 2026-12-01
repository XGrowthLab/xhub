"use client";

import { useCallback, useEffect, useState } from "react";
import { useT } from "@/i18n";
import { ApiError, createApiClient } from "@/lib/http/client";
import { getProxyBaseUrl, getGlobalLitellmHeaderName } from "@/components/networking";
import { Button } from "@/components/ui/button";

const api = createApiClient({ getBaseUrl: getProxyBaseUrl, getAuthHeaderName: getGlobalLitellmHeaderName });
/** 处理事件冻结操作人和时间，状态只用于人工流程，不改变机器比较的金额或完整性。 */
export interface ResolutionEvent {
  id: string;
  run_id: string;
  finding_id: string;
  revision: number;
  action: "accept_difference" | "waiting_supplier" | "reopen";
  state: "open" | "accepted" | "waiting_supplier";
  previous_state: string;
  reason: string;
  actor: { id: string; kind: string; name: string };
  created_at: string;
}
/** 有界倒序历史独立返回最新状态；翻到更早页面时不能倒退提交所需的乐观版本。 */
interface ResolutionPage {
  latest: ResolutionEvent | null;
  data: ResolutionEvent[];
  next_before_revision: number;
}

/** 从稳定错误码生成翻译键，不把上游或数据库正文展示在界面；供读取和追加失败使用。 */
function resolutionError(cause: unknown): string {
  if (cause instanceof ApiError) {
    if (cause.status === 403) return "forbidden";
    const body = cause.body as { error?: { type?: string; code?: string } };
    const code = body?.error?.type ?? body?.error?.code;
    if (code === "reconciliation_resolution_conflict") return "conflict";
    for (const key of ["invalid", "not_found", "storage"]) if (code === `reconciliation_${key}`) return key;
  }
  return "failed";
}

/** 单个差异的人工处理面板；调用方必须用 run/finding 作为 React key，切换时销毁旧请求状态。
 * accessToken 为已鉴权管理员会话，runId/findingId 为不可变证据标识；所有写入等待服务器与审计原子成功。
 * 读取使用有界分页；冲突保留用户理由并刷新当前版本，失败不回填假的成功或改写账单。 */
export default function ReconciliationResolution({
  accessToken,
  runId,
  findingId,
  onClose,
}: {
  accessToken: string;
  runId: string;
  findingId: string;
  onClose: () => void;
}) {
  const t = useT();
  const [page, setPage] = useState<ResolutionPage | null>(null);
  const [action, setAction] = useState<ResolutionEvent["action"]>("accept_difference");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const path = `/reconciliation/runs/${encodeURIComponent(runId)}/resolutions`;
  const read = useCallback(
    (before = 0) =>
      api.get<ResolutionPage>(path, {
        accessToken,
        query: { finding_id: findingId, before_revision: before, limit: 50 },
      }),
    [accessToken, path, findingId],
  );
  useEffect(() => {
    let active = true;
    void read()
      .then((value) => {
        if (active) setPage(value);
      })
      .catch((cause) => {
        if (active) setError(resolutionError(cause));
      })
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
    };
  }, [read]);

  /** 刷新或追加一页不可变历史；失败保留已有记录，禁用期间不能重复发起写入。 */
  async function reload(earlier = false) {
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      const value = await read(earlier ? page?.next_before_revision : 0);
      setPage(earlier && page ? { ...value, data: [...page.data, ...value.data] } : value);
    } catch (cause) {
      setError(resolutionError(cause));
    } finally {
      setBusy(false);
    }
  }

  /** 提交当前乐观版本和原始理由；成功追加事件，版本冲突读取最新历史但不自动重试用户决定。 */
  async function submit() {
    if (!page) return;
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      const event = await api.post<ResolutionEvent>(path, {
        accessToken,
        body: {
          finding_id: findingId,
          action,
          reason,
          expected_revision: page.latest?.revision ?? 0,
        },
      });
      setPage({ ...page, latest: event, data: [event, ...page.data] });
      setReason("");
      setSaved(true);
    } catch (cause) {
      const code = resolutionError(cause);
      setError(code);
      if (code === "conflict") {
        try {
          setPage(await read());
        } catch {
          setPage(null);
        }
      }
    } finally {
      setBusy(false);
    }
  }
  return (
    <section aria-label={t("reconciliation.resolution.title")} className="space-y-3 rounded-lg border p-4">
      <h3 className="font-semibold">{t("reconciliation.resolution.title")}</h3>
      <p>{t("reconciliation.resolution.boundary")}</p>
      <p className="break-all font-mono text-xs">{t("reconciliation.resolution.target", { id: findingId })}</p>
      {busy && <p role="status">{t("reconciliation.resolution.loading")}</p>}
      {error && <p role="alert">{t(`reconciliation.resolution.errors.${error}`)}</p>}
      {saved && <p role="status">{t("reconciliation.resolution.saved")}</p>}
      {page && (
        <>
          <p>
            {t("reconciliation.resolution.current", {
              state: t(`reconciliation.resolution.states.${page.latest?.state ?? "open"}`),
              revision: page.latest?.revision ?? 0,
            })}
          </p>
          <label className="block">
            {t("reconciliation.resolution.action")}
            <select
              aria-label={t("reconciliation.resolution.action")}
              value={action}
              disabled={busy}
              onChange={(e) => setAction(e.target.value as ResolutionEvent["action"])}
              className="block w-full rounded border bg-background p-2"
            >
              {(["accept_difference", "waiting_supplier", "reopen"] as const).map((value) => (
                <option
                  key={value}
                  value={value}
                  disabled={value === "reopen" && (!page.latest || page.latest.state === "open")}
                >
                  {t(`reconciliation.resolution.actions.${value}`)}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            {t("reconciliation.resolution.reason")}
            <textarea
              value={reason}
              disabled={busy}
              onChange={(e) => setReason(e.target.value)}
              rows={3}
              className="block w-full rounded border bg-background p-2"
            />
          </label>
          <Button disabled={busy || !reason.trim()} onClick={() => void submit()}>
            {t("reconciliation.resolution.save")}
          </Button>
          <div aria-label={t("reconciliation.resolution.history")}>
            <h4 className="font-semibold">{t("reconciliation.resolution.history")}</h4>
            {!page.data.length && <p>{t("reconciliation.resolution.empty")}</p>}
            <ol className="space-y-3">
              {page.data.map((event) => (
                <li key={event.id} className="border-t pt-2">
                  <p>{t(`reconciliation.resolution.actions.${event.action}`)}</p>
                  <p className="text-sm">
                    {t("reconciliation.resolution.actor", {
                      name: event.actor.name || event.actor.id,
                      time: event.created_at,
                      revision: event.revision,
                    })}
                  </p>
                  <p className="whitespace-pre-wrap break-words">{event.reason}</p>
                </li>
              ))}
            </ol>
            {!!page.next_before_revision && (
              <Button variant="outline" disabled={busy} onClick={() => void reload(true)}>
                {t("reconciliation.resolution.more")}
              </Button>
            )}
          </div>
        </>
      )}
      <div className="flex gap-2">
        <Button variant="outline" disabled={busy} onClick={() => void reload()}>
          {t("reconciliation.resolution.refresh")}
        </Button>
        <Button variant="outline" onClick={onClose}>
          {t("reconciliation.resolution.close")}
        </Button>
      </div>
    </section>
  );
}
