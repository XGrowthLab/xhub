"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/i18n";
import { getProxyBaseUrl, getGlobalLitellmHeaderName } from "@/components/networking";
import { createApiClient } from "@/lib/http/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { parseRecords, splitScope } from "./importRecords";
import type { Capability, Run, Source } from "./types";
import ReconciliationResults from "./ReconciliationResults";
import ReconciliationJobs from "./ReconciliationJobs";
import { reconciliationError as errorKey } from "./reconciliationError";
import PricingCoveragePanel from "./PricingCoveragePanel";

const api = createApiClient({ getBaseUrl: getProxyBaseUrl, getAuthHeaderName: getGlobalLitellmHeaderName });
const fieldClass = "w-full rounded-md border bg-background p-2";
const emptyForm = {
  name: "",
  platform: "newapi" as Source["platform"],
  base_url: "",
  account_id: "",
  keys: "",
  supplier_ids: [] as string[],
  timezone: "Asia/Shanghai",
  credential: "",
  refresh_token: "",
  usage_contract: "unknown",
};

/** 独立对账管理页；参数为平台管理员会话，返回多来源、账期、导入/同步和证据视图。
 * 操作只写对账资源，未完整验证的金额不展示为全面一致；错误按当前语言显示，凭据不回填。 */
export default function ReconciliationPanel({ accessToken }: { accessToken: string }) {
  const t = useT();
  const [sources, setSources] = useState<Source[]>([]);
  const [suppliers, setSuppliers] = useState<{ id: string; credential_name: string }[]>([]);
  const [selected, setSelected] = useState("");
  const [editing, setEditing] = useState("");
  const [form, setForm] = useState(emptyForm);
  const [showForm, setShowForm] = useState(false);
  const [runs, setRuns] = useState<Run[]>([]);
  const [nextCursor, setNextCursor] = useState("");
  const [historyBusy, setHistoryBusy] = useState(false);
  const [detail, setDetail] = useState<Run | null>(null);
  const [capability, setCapability] = useState<Capability | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [from, setFrom] = useState(new Date().toISOString().slice(0, 10));
  const [to, setTo] = useState(new Date().toISOString().slice(0, 10));
  const [records, setRecords] = useState<Record<string, unknown>[] | null>(null);
  const [filename, setFilename] = useState("");
  const [quotaUnit, setQuotaUnit] = useState("");
  const activeSource = sources.find((source) => source.id === selected);
  const generation = useRef(0);

  /** 后台采集完成后显示不可变批次并更新列表；稳定回调避免重复启动轮询。 */
  const collected = useCallback((run: Run) => {
    setDetail(run);
    setRuns((previous) => [run, ...previous.filter((item) => item.id !== run.id)]);
  }, []);

  /** 获取来源和可映射供应商；读请求失败保留现有页面并显示错误，不创建空成功批次。 */
  const loadSources = useCallback(
    () =>
      Promise.all([
        api.get<{ data: Source[] }>("/reconciliation/sources", { accessToken }),
        api.get<{ data: { id: string; credential_name: string }[] }>("/credentials", { accessToken }),
      ]),
    [accessToken],
  );

  /** 写操作成功后刷新来源列表；调用方等待完成以保持界面与持久化一致。 */
  async function refresh() {
    const [a, b] = await loadSources();
    setSources(a.data);
    setSuppliers(b.data);
  }

  useEffect(() => {
    let active = true;
    void loadSources()
      .then(([a, b]) => {
        if (active) {
          setSources(a.data);
          setSuppliers(b.data);
        }
      })
      .catch((cause) => {
        if (active) setError(errorKey(cause));
      });
    return () => {
      active = false;
    };
  }, [loadSources]);
  useEffect(() => {
    const version = ++generation.current;

    if (selected)
      void api
        .get<{ data: Run[]; next_cursor?: string }>("/reconciliation/runs", {
          accessToken,
          query: { source_id: selected },
        })
        .then((result) => {
          if (generation.current === version) {
            setRuns(result.data);
            setNextCursor(result.next_cursor || "");
          }
        })
        .catch((cause) => {
          if (generation.current === version) setError(errorKey(cause));
        })
        .finally(() => {
          if (generation.current === version) setHistoryBusy(false);
        });
  }, [selected, accessToken, activeSource?.updated_at]);

  /** 加载同一来源的下一页摘要；失败保留现有页与游标，切源后的迟到响应不得混入新范围。 */
  async function loadMoreRuns() {
    if (!nextCursor || historyBusy) return;
    const version = generation.current;
    setHistoryBusy(true);
    setError("");
    try {
      const result = await api.get<{ data: Run[]; next_cursor?: string }>("/reconciliation/runs", {
        accessToken,
        query: { source_id: selected, cursor: nextCursor },
      });
      if (generation.current === version) {
        setRuns((previous) => {
          const known = new Set(previous.map((run) => run.id));
          return [...previous, ...result.data.filter((run) => !known.has(run.id))];
        });
        setNextCursor(result.next_cursor || "");
      }
    } catch (cause) {
      if (generation.current === version) setError(errorKey(cause));
    } finally {
      if (generation.current === version) setHistoryBusy(false);
    }
  }

  /** 用户切换来源时清理上一来源结果和文件，避免把旧数据呈现为新账号账单。 */
  function selectSource(id: string) {
    ++generation.current;
    setSelected(id);
    setRuns([]);
    setNextCursor("");
    setHistoryBusy(Boolean(id));
    setDetail(null);
    setCapability(null);
    setRecords(null);
    setFilename("");
    setNotice("");
    setError("");
    setQuotaUnit("");
  }
  /** 打开新来源表单，清空之前可能存在的秘密和编辑身份；无网络写入。 */
  function startCreate() {
    setEditing("");
    setForm(emptyForm);
    setShowForm(true);
  }
  /** 编辑当前来源，读取公开字段且不回填凭据；由用户显式保存才写入。 */
  function startEdit() {
    if (!activeSource) return;
    setEditing(selected);
    const updated = {
      ...activeSource,
      keys: activeSource.upstream_key_ids.join(", "),
      credential: "",
      refresh_token: "",
      usage_contract: activeSource.usage_contract || "unknown",
    };
    setForm(updated);
    setShowForm(true);
  }
  /** 选取账单后只解析和预览，不自动导入；大小/格式失败保留可见错误。 */
  function chooseFile(file?: File) {
    setRecords(null);
    setFilename("");
    if (file)
      void perform(async () => {
        if (file.size > 10_000_000) throw new Error("importTooLarge");
        setRecords(parseRecords(await file.text(), file.name));
        setFilename(file.name);
      });
  }
  const periodInvalid = [from, to].includes("") || from > to;

  /** 统一互斥执行用户操作；成功和失败均恢复控件，错误不冒充零账单。 */
  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
    } catch (cause) {
      setError(errorKey(cause));
    } finally {
      setBusy(false);
    }
  }

  /** 保存来源及映射；新凭据仅随本次写请求发送，保存后立即清空表单。 */
  async function save() {
    const body = {
      name: form.name,
      platform: form.platform,
      base_url: form.base_url,
      account_id: form.account_id,
      upstream_key_ids: splitScope(form.keys),
      supplier_ids: form.supplier_ids,
      timezone: form.timezone,
      ...(form.credential ? { credential: form.credential } : {}),
      ...(form.refresh_token ? { refresh_token: form.refresh_token } : {}),
      usage_contract: form.usage_contract,
    };
    const source = await api.request<Source>(
      editing ? "PUT" : "POST",
      "/reconciliation/sources" + (editing ? "/" + encodeURIComponent(editing) : ""),
      { accessToken, body },
    );
    await refresh();
    selectSource(source.id);
    setForm(emptyForm);
    setShowForm(false);
    setNotice("saved");
  }

  /** 对选定来源执行导入或同步；日期由来源时区解释，成功后显示已持久化结果。 */
  async function collect(importing: boolean) {
    const run = await api.post<Run>(`/reconciliation/sources/${encodeURIComponent(selected)}/runs`, {
      accessToken,
      body: { from, to, ...(importing ? { records } : {}), ...(quotaUnit ? { quota_per_unit: quotaUnit } : {}) },
    });
    setDetail(run);
    setRuns((previous) => [run, ...previous.filter((item) => item.id !== run.id)]);
    setNotice("collected");
  }

  /** 从持久化接口导出证据；创建临时下载链接后释放 URL，无自动改账副作用。 */
  async function exportEvidence() {
    if (!detail) return;
    const evidence = await api.get<unknown>(`/reconciliation/runs/${encodeURIComponent(detail.id)}/export`, {
      accessToken,
    });
    const url = URL.createObjectURL(new Blob([JSON.stringify(evidence, null, 2)], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `reconciliation-${detail.id}.json`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <main className="space-y-6 p-6">
      <header>
        <h1 className="text-2xl font-semibold">{t("reconciliation.title")}</h1>
        <p className="mt-2 text-muted-foreground">{t("reconciliation.description")}</p>
      </header>
      {error && (
        <p role="alert" className="text-destructive">
          {t(`reconciliation.errors.${error}`)}
        </p>
      )}
      {notice && <p role="status">{t(`reconciliation.${notice}`)}</p>}
      <PricingCoveragePanel accessToken={accessToken} />
      <section aria-label={t("reconciliation.sources")} className="space-y-4 rounded-lg border p-4">
        <div className="flex flex-wrap items-end gap-3">
          <label className="min-w-64 flex-1">
            {t("reconciliation.source")}
            <select
              aria-label={t("reconciliation.source")}
              className={fieldClass}
              value={selected}
              disabled={busy}
              onChange={(e) => selectSource(e.target.value)}
            >
              <option value="">{t("reconciliation.chooseSource")}</option>
              {sources.map((source) => (
                <option key={source.id} value={source.id}>
                  {source.name} · {source.platform === "newapi" ? "NewAPI" : "Sub2API"}
                </option>
              ))}
            </select>
          </label>
          <Button disabled={busy} onClick={startCreate}>
            {t("reconciliation.addSource")}
          </Button>
          {activeSource && (
            <>
              <Button variant="outline" disabled={busy} onClick={startEdit}>
                {t("reconciliation.edit")}
              </Button>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void perform(async () => {
                    setCapability(
                      await api.post<Capability>(`/reconciliation/sources/${encodeURIComponent(selected)}/verify`, {
                        accessToken,
                      }),
                    );
                  })
                }
              >
                {t("reconciliation.verify")}
              </Button>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => {
                  if (window.confirm(t("reconciliation.deleteConfirm")))
                    void perform(async () => {
                      await api.delete(`/reconciliation/sources/${encodeURIComponent(selected)}`, { accessToken });
                      selectSource("");
                      await refresh();
                    });
                }}
              >
                {t("reconciliation.delete")}
              </Button>
            </>
          )}
        </div>
        {showForm && (
          <form
            className="grid gap-4 rounded-md bg-muted/30 p-4 md:grid-cols-2"
            onSubmit={(event) => {
              event.preventDefault();
              void perform(save);
            }}
          >
            <label>
              {t("reconciliation.name")}
              <Input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </label>
            <label>
              {t("reconciliation.platform")}
              <select
                aria-label={t("reconciliation.platform")}
                className={fieldClass}
                value={form.platform}
                onChange={(e) =>
                  setForm((previous) => ({
                    ...previous,
                    platform: e.target.value as Source["platform"],
                    usage_contract: "unknown",
                    refresh_token: "",
                  }))
                }
              >
                <option value="newapi">NewAPI</option>
                <option value="sub2api">Sub2API</option>
              </select>
            </label>
            <label>
              {t("reconciliation.baseUrl")}
              <Input
                type="url"
                value={form.base_url}
                onChange={(e) => setForm({ ...form, base_url: e.target.value })}
              />
            </label>
            <label>
              {t("reconciliation.account")}
              <Input
                required
                value={form.account_id}
                onChange={(e) => setForm({ ...form, account_id: e.target.value })}
              />
            </label>
            <label>
              {t("reconciliation.keys")}
              <Input value={form.keys} onChange={(e) => setForm({ ...form, keys: e.target.value })} />
            </label>
            <label>
              {t("reconciliation.timezone")}
              <Input required value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })} />
            </label>
            <label className="md:col-span-2">
              {t("reconciliation.credential")}
              <Input
                type="password"
                autoComplete="new-password"
                value={form.credential}
                onChange={(e) => setForm({ ...form, credential: e.target.value })}
              />
              <span className="text-sm text-muted-foreground">
                {t(form.platform === "newapi" ? "reconciliation.newapiAuth" : "reconciliation.sub2apiAuth")}
              </span>
            </label>
            {form.platform === "sub2api" && (
              <label className="md:col-span-2">
                {t("reconciliation.refreshToken")}
                <Input
                  type="password"
                  autoComplete="new-password"
                  value={form.refresh_token}
                  onChange={(event) => setForm({ ...form, refresh_token: event.target.value })}
                />
                <span className="text-sm text-muted-foreground">{t("reconciliation.refreshHelp")}</span>
              </label>
            )}
            <label className="md:col-span-2">
              {t("reconciliation.contract")}
              <select
                className={fieldClass}
                aria-label={t("reconciliation.contract")}
                value={form.usage_contract}
                onChange={(event) => setForm({ ...form, usage_contract: event.target.value })}
              >
                <option value="unknown">{t("reconciliation.contractUnknown")}</option>
                <option value={form.platform === "newapi" ? "newapi_04dfcbb7" : "sub2api_f53641e5"}>
                  {t("reconciliation.contractVerified", {
                    revision: form.platform === "newapi" ? "04dfcbb7" : "f53641e5",
                  })}
                </option>
              </select>
              <span className="text-sm text-muted-foreground">{t("reconciliation.contractHelp")}</span>
            </label>
            <fieldset className="md:col-span-2">
              <legend>{t("reconciliation.suppliers")}</legend>
              <p className="text-sm text-muted-foreground">{t("reconciliation.scopeHelp")}</p>
              {suppliers.map((supplier) => (
                <label key={supplier.id} className="mr-4 inline-flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={form.supplier_ids.includes(supplier.id)}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        supplier_ids: e.target.checked
                          ? [...form.supplier_ids, supplier.id]
                          : form.supplier_ids.filter((id) => id !== supplier.id),
                      })
                    }
                  />
                  {supplier.credential_name}
                </label>
              ))}
            </fieldset>
            <div className="flex gap-2">
              <Button type="submit" disabled={busy}>
                {t("reconciliation.save")}
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setShowForm(false);
                  setForm(emptyForm);
                }}
              >
                {t("reconciliation.cancel")}
              </Button>
            </div>
          </form>
        )}
        {capability && (
          <div role="status">
            <p>{t("reconciliation.verified", { count: capability.sample_count })}</p>
            <ul className="list-disc pl-5">
              {capability.limitations.map((reason) => (
                <li key={reason}>{t(`reconciliation.reasons.${reason}`)}</li>
              ))}
            </ul>
          </div>
        )}
      </section>
      {activeSource && (
        <section aria-label={t("reconciliation.collection")} className="space-y-4 rounded-lg border p-4">
          <h2 className="text-lg font-semibold">{t("reconciliation.collection")}</h2>
          <p>{t("reconciliation.periodHelp", { timezone: activeSource.timezone })}</p>
          <ReconciliationAuthorization source={activeSource} />
          <div className="flex flex-wrap gap-4">
            <label>
              {t("reconciliation.from")}
              <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
            </label>
            <label>
              {t("reconciliation.to")}
              <Input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} />
            </label>
            {activeSource.platform === "newapi" && (
              <label>
                {t("reconciliation.quotaUnit")}
                <Input inputMode="decimal" value={quotaUnit} onChange={(e) => setQuotaUnit(e.target.value)} />
              </label>
            )}
          </div>
          <ReconciliationJobs
            key={activeSource.id + ":" + activeSource.updated_at}
            source={activeSource}
            from={from}
            to={to}
            accessToken={accessToken}
            onRun={collected}
          />
          {!activeSource.has_credential && (
            <p className="text-sm text-muted-foreground">{t("reconciliation.importOnly")}</p>
          )}
          <label className="block">
            {t("reconciliation.file")}
            <Input
              type="file"
              accept=".json,.ndjson,.jsonl,.csv"
              disabled={busy}
              onChange={(event) => chooseFile(event.target.files?.[0])}
            />
          </label>
          <p className="text-sm text-muted-foreground">{t("reconciliation.fileHelp")}</p>
          {records && (
            <>
              <p>{t("reconciliation.preview", { filename, count: records.length })}</p>
              <details>
                <summary>{t("reconciliation.previewFields")}</summary>
                <pre className="max-h-56 overflow-auto rounded bg-muted p-3">
                  {JSON.stringify(records.slice(0, 3), null, 2)}
                </pre>
              </details>
              <Button disabled={busy || periodInvalid} onClick={() => void perform(() => collect(true))}>
                {t("reconciliation.import")}
              </Button>
            </>
          )}
        </section>
      )}
      {selected && (
        <section className="space-y-3" aria-label={t("reconciliation.runs")}>
          <h2 className="text-lg font-semibold">{t("reconciliation.runs")}</h2>
          {!runs.length && !historyBusy && <p>{t("reconciliation.noRuns")}</p>}
          {historyBusy && <p role="status">{t("reconciliation.loadingRuns")}</p>}
          <div className="flex flex-wrap gap-2">
            {runs.map((run) => (
              <Button
                key={run.id}
                variant={detail?.id === run.id ? "default" : "outline"}
                disabled={busy}
                onClick={() =>
                  void perform(async () =>
                    setDetail(
                      await api.get<Run>(`/reconciliation/runs/${encodeURIComponent(run.id)}`, { accessToken }),
                    ),
                  )
                }
              >
                {run.from} – {run.to} · {run.record_count}
              </Button>
            ))}
          </div>
          {nextCursor && (
            <Button variant="outline" disabled={historyBusy} onClick={() => void loadMoreRuns()}>
              {t("reconciliation.loadMoreRuns")}
            </Button>
          )}
        </section>
      )}
      {detail && (
        <ReconciliationResults
          key={detail.id}
          detail={detail}
          accessToken={accessToken}
          busy={busy}
          onExport={() => void perform(exportEvidence)}
        />
      )}
    </main>
  );
}

/** 显示来源公开授权状态；参数只有脱敏来源，返回双语状态文案，不读取或回显任何令牌。 */
function ReconciliationAuthorization({ source }: { source: Source }) {
  const t = useT();
  const status = source.authorization_status || (source.has_credential ? "configured" : "credential_required");
  return (
    <>
      <p>{t(`reconciliation.authorization.${status}`)}</p>
      {source.has_refresh_token && <p>{t("reconciliation.refreshConfigured")}</p>}
    </>
  );
}
