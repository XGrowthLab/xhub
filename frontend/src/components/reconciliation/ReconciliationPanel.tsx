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
import ReconciliationPeriod from "./ReconciliationPeriod";
import ReconciliationJobs from "./ReconciliationJobs";
import { reconciliationError as errorKey } from "./reconciliationError";
import PricingCoveragePanel from "./PricingCoveragePanel";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import {
  ChevronDown,
  Plus,
  RefreshCw,
  Settings2,
  Cable,
  Pencil,
  Trash2,
  ListChecks,
  CalendarClock,
  BookOpen,
  Upload,
  Database,
} from "lucide-react";
import { ReconciliationSelect } from "./ReconciliationControls";
import ReconciliationHistory from "./ReconciliationHistory";

const api = createApiClient({ getBaseUrl: getProxyBaseUrl, getAuthHeaderName: getGlobalLitellmHeaderName });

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
  const [view, setView] = useState("results");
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
  const [historyMode, setHistoryMode] = useState(false);
  const [collectionRevision, setCollectionRevision] = useState(0);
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
  const detailPinned = useRef(false);
  const pinnedRun = useRef<Run | null>(null);

  /** 后台采集完成后更新历史和账期读取版本；仅历史阅读模式显示此批次，不能冒充日周月快照。 */
  const collected = useCallback((run: Run) => {
    if (!detailPinned.current) setDetail(run);
    setNotice("collected");
    setRuns((previous) => [run, ...previous.filter((item) => item.id !== run.id)]);
    setHistoryBusy(true);
    setCollectionRevision((value) => value + 1);
  }, []);

  /** 自然账期采集完成后刷新历史索引；稳定回调供任务观察组件使用，不覆盖固定的历史证据。 */
  const periodCollected = useCallback(() => {
    setHistoryBusy(true);
    setCollectionRevision((value) => value + 1);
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
          setSelected((previous) => previous || a.data[0]?.id || "");
          setHistoryBusy(a.data.length > 0);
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
        .then(async (result) => {
          if (generation.current !== version) return;
          // 刷新首屏后从新游标继续翻页；保留用户固定阅读的旧项，避免第2页选择从下拉列表中消失。
          const pinned = pinnedRun.current;
          const keepPinned =
            detailPinned.current &&
            pinned?.source_id === selected &&
            !result.data.some((item) => item.id === pinned.id);
          setRuns(keepPinned ? [...result.data, pinned!] : result.data);
          setNextCursor(result.next_cursor || "");
          // 历史入口预读最新证据，但不会用它替代完整自然账期；固定的历史选择不受后台刷新覆盖。
          if (result.data[0] && !detailPinned.current) {
            const latest = await api.get<Run>(`/reconciliation/runs/${encodeURIComponent(result.data[0].id)}`, {
              accessToken,
            });
            if (generation.current === version && !detailPinned.current) setDetail(latest);
          }
        })
        .catch((cause) => {
          if (generation.current === version) setError(errorKey(cause));
        })
        .finally(() => {
          if (generation.current === version) setHistoryBusy(false);
        });
  }, [selected, accessToken, activeSource?.updated_at, collectionRevision]);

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
    if (id === selected) return;
    ++generation.current;
    detailPinned.current = false;
    pinnedRun.current = null;
    setSelected(id);
    setRuns([]);
    setNextCursor("");
    setHistoryBusy(Boolean(id));
    setDetail(null);
    setHistoryMode(false);
    setCapability(null);
    setRecords(null);
    setFilename("");
    setNotice("");
    setError("");
    setQuotaUnit("");
  }
  /** 自定义窗口采集由管理员显式启动，允许跟随完成批次；自然账期选择仍由独立工作台保持。 */
  function startCustomCollection() {
    detailPinned.current = false;
    pinnedRun.current = null;
    setHistoryMode(true);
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
    setHistoryBusy(true);
    await refresh();
    setCollectionRevision((value) => value + 1);
    selectSource(source.id);
    setForm(emptyForm);
    setShowForm(false);
    setNotice("saved");
  }

  /** 对选定来源执行文件导入或自定义同步；成功进入历史窗口阅读，不将文件覆盖或片段视为整期采集。 */
  async function collect(importing: boolean) {
    const run = await api.post<Run>(`/reconciliation/sources/${encodeURIComponent(selected)}/runs`, {
      accessToken,
      body: { from, to, ...(importing ? { records } : {}), ...(quotaUnit ? { quota_per_unit: quotaUnit } : {}) },
    });
    setDetail(run);
    detailPinned.current = true;
    pinnedRun.current = run;
    setHistoryMode(true);
    setRuns((previous) => [run, ...previous.filter((item) => item.id !== run.id)]);
    setNotice("collected");
    setView("results");
  }

  /** 从持久化接口导出证据；创建临时下载链接后释放 URL，无自动改账副作用。 */
  async function exportEvidence(run: Run | null = detail) {
    if (!run) return;
    const evidence = await api.get<unknown>(`/reconciliation/runs/${encodeURIComponent(run.id)}/export`, {
      accessToken,
    });
    const url = URL.createObjectURL(new Blob([JSON.stringify(evidence, null, 2)], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `reconciliation-${run.id}.json`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  /** 显式选择历史批次并固定阅读位置；切源按钮在请求期间禁用，失败保留旧证据且可重试。 */
  function selectRun(id: string) {
    detailPinned.current = true;
    setHistoryMode(true);
    void perform(async () => {
      const run = await api.get<Run>(`/reconciliation/runs/${encodeURIComponent(id)}`, { accessToken });
      pinnedRun.current = run;
      setDetail(run);
    });
  }

  return (
    <div className="mx-auto w-full min-w-0 max-w-screen-2xl space-y-4">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">{t("reconciliation.title")}</h1>
          <p className="mt-1 text-sm text-muted-foreground">{t("reconciliation.workspace.subtitle")}</p>
        </div>
        <Button onClick={startCreate} disabled={busy}>
          <Plus aria-hidden />
          {t("reconciliation.addSource")}
        </Button>
      </header>
      {error && !showForm && (
        <p
          role="alert"
          className="rounded-lg border border-destructive/20 bg-destructive/5 p-3 text-sm text-destructive"
        >
          {t(`reconciliation.errors.${error}`)}
        </p>
      )}
      {notice && (
        <p role="status" className="text-sm text-muted-foreground">
          {t(`reconciliation.${notice}`)}
        </p>
      )}
      <div className="flex flex-wrap items-end gap-3 rounded-xl border bg-card p-4">
        <label className="block w-full min-w-0 space-y-1.5 text-xs font-medium text-muted-foreground sm:min-w-64 sm:max-w-md sm:flex-1">
          {t("reconciliation.source")}
          <ReconciliationSelect
            aria-label={t("reconciliation.source")}
            value={selected}
            disabled={busy}
            onChange={(e) => selectSource(e.target.value)}
          >
            <option value="">{t("reconciliation.chooseSource")}</option>
            {sources.map((source) => (
              <option key={source.id} value={source.id}>
                {source.name}
              </option>
            ))}
          </ReconciliationSelect>
        </label>
        {activeSource && (
          <p className="pb-2 text-xs text-muted-foreground">
            {activeSource.platform === "newapi" ? "NewAPI" : "Sub2API"} · {t("reconciliation.timezone")} ·{" "}
            {activeSource.timezone}
          </p>
        )}
      </div>
      <Tabs value={view} onValueChange={(value) => setView(String(value))} className="gap-5">
        <TabsList
          variant="line"
          className="max-w-full flex-wrap justify-start gap-y-2 group-data-horizontal/tabs:h-auto [&_[data-slot=tabs-trigger]]:h-9 [&_[data-slot=tabs-trigger]]:flex-none"
        >
          <TabsTrigger value="results">
            <ListChecks aria-hidden />
            {t("reconciliation.results")}
          </TabsTrigger>
          <TabsTrigger value="collection">
            <CalendarClock aria-hidden />
            {t("reconciliation.workspace.collectTab")}
          </TabsTrigger>
          <TabsTrigger value="sources">
            <Settings2 aria-hidden />
            {t("reconciliation.source")}
          </TabsTrigger>
          <TabsTrigger value="pricing">
            <BookOpen aria-hidden />
            {t("reconciliation.workspace.pricingTab")}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="results" className="space-y-4">
          {selected ? (
            <>
              {activeSource && (
                <div hidden={historyMode}>
                  <ReconciliationPeriod
                    key={activeSource.id + ":" + activeSource.updated_at}
                    source={activeSource}
                    accessToken={accessToken}
                    refreshVersion={collectionRevision}
                    busy={busy}
                    onChanged={periodCollected}
                    onExport={(run) => void perform(() => exportEvidence(run))}
                  />
                </div>
              )}
              {historyMode && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border bg-card p-4 text-sm">
                  <span>{t("reconciliation.period.historyReading")}</span>
                  <Button variant="outline" size="sm" onClick={() => setHistoryMode(false)}>
                    {t("reconciliation.period.returnToPeriod")}
                  </Button>
                </div>
              )}
              <ReconciliationHistory
                runs={runs}
                detail={detail}
                historyMode={historyMode}
                historyBusy={historyBusy}
                busy={busy}
                nextCursor={nextCursor}
                timezone={activeSource?.timezone}
                onSelect={selectRun}
                onMore={() => void loadMoreRuns()}
              />
              {historyMode && historyBusy && (
                <p role="status" className="text-sm text-muted-foreground">
                  {t("reconciliation.loadingRuns")}
                </p>
              )}
              {historyMode && detail && (
                <ReconciliationResults
                  key={detail.id}
                  detail={detail}
                  accessToken={accessToken}
                  busy={busy}
                  onExport={() => void perform(exportEvidence)}
                />
              )}
              {historyMode && !detail && !historyBusy && (
                <div className="rounded-xl border border-dashed p-10 text-center">
                  <Database aria-hidden className="mx-auto mb-3 size-8 text-muted-foreground" />
                  <p className="mb-4 text-sm text-muted-foreground">{t("reconciliation.noRuns")}</p>
                  <Button onClick={() => setView("collection")}>
                    <RefreshCw aria-hidden />
                    {t("reconciliation.collection")}
                  </Button>
                </div>
              )}
            </>
          ) : (
            <div className="rounded-xl border border-dashed p-12 text-center text-muted-foreground">
              <Database aria-hidden className="mx-auto mb-3 size-8" />
              <p>{t("reconciliation.workspace.emptySource")}</p>
            </div>
          )}
        </TabsContent>
        <TabsContent value="collection" keepMounted>
          {activeSource && (
            <section
              aria-label={t("reconciliation.collection")}
              className="space-y-5 rounded-xl border bg-card p-5 text-sm [&_label]:space-y-1.5"
            >
              <h2 className="text-lg font-semibold">{t("reconciliation.collection")}</h2>
              <p>{t("reconciliation.periodHelp", { timezone: activeSource.timezone })}</p>

              <div className="flex flex-wrap gap-4">
                <label className="w-full min-w-0 sm:w-auto">
                  {t("reconciliation.from")}
                  <Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
                </label>
                <label className="w-full min-w-0 sm:w-auto">
                  {t("reconciliation.to")}
                  <Input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} />
                </label>
              </div>
              <ReconciliationJobs
                key={activeSource.id + ":" + activeSource.updated_at}
                source={activeSource}
                from={from}
                to={to}
                accessToken={accessToken}
                onRun={collected}
                onStart={startCustomCollection}
              />
              {!activeSource.has_credential && (
                <p className="text-sm text-muted-foreground">{t("reconciliation.importOnly")}</p>
              )}
              <details className="group rounded-lg border p-4">
                <summary className="flex cursor-pointer items-center gap-2 font-medium">
                  <Upload aria-hidden className="size-4" />
                  {t("reconciliation.workspace.fileImport")}
                  <ChevronDown
                    aria-hidden
                    className="ml-auto size-4 shrink-0 transition-transform group-open:rotate-180"
                  />
                </summary>
                <div className="mt-4 space-y-3">
                  {activeSource.platform === "newapi" && (
                    <label>
                      {t("reconciliation.quotaUnit")}
                      <Input inputMode="decimal" value={quotaUnit} onChange={(e) => setQuotaUnit(e.target.value)} />
                    </label>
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
                </div>
              </details>
            </section>
          )}

          {!activeSource && <p className="p-6 text-muted-foreground">{t("reconciliation.chooseSource")}</p>}
        </TabsContent>
        <TabsContent value="sources" className="space-y-4">
          {activeSource ? (
            <section
              aria-label={t("reconciliation.sources")}
              className="space-y-5 rounded-xl border bg-card p-5 text-sm"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="font-semibold">{activeSource.name}</h2>
                <div className="flex flex-wrap gap-2">
                  {activeSource && (
                    <>
                      <Button variant="outline" disabled={busy} onClick={startEdit}>
                        <Pencil aria-hidden />
                        {t("reconciliation.edit")}
                      </Button>
                      <Button
                        variant="outline"
                        disabled={busy}
                        onClick={() =>
                          void perform(async () => {
                            setCapability(
                              await api.post<Capability>(
                                `/reconciliation/sources/${encodeURIComponent(selected)}/verify`,
                                {
                                  accessToken,
                                },
                              ),
                            );
                          })
                        }
                      >
                        <Cable aria-hidden />
                        {t("reconciliation.verify")}
                      </Button>
                      <Button
                        variant="outline"
                        disabled={busy}
                        onClick={() => {
                          if (window.confirm(t("reconciliation.deleteConfirm")))
                            void perform(async () => {
                              await api.delete(`/reconciliation/sources/${encodeURIComponent(selected)}`, {
                                accessToken,
                              });
                              selectSource("");
                              await refresh();
                            });
                        }}
                      >
                        <Trash2 aria-hidden />
                        {t("reconciliation.delete")}
                      </Button>
                    </>
                  )}
                </div>
              </div>
              <dl className="grid gap-4 sm:grid-cols-2">
                {(
                  [
                    ["baseUrl", activeSource.base_url],
                    ["account", activeSource.account_id],
                    ["suppliers", (activeSource.supplier_names ?? activeSource.supplier_ids).join(", ")],
                    ["timezone", activeSource.timezone],
                  ] as const
                ).map(([key, value]) => (
                  <div key={key}>
                    <dt className="mb-1 text-muted-foreground">{t(`reconciliation.${key}`)}</dt>
                    <dd className="break-all">{value || t("reconciliation.unknown")}</dd>
                  </div>
                ))}
              </dl>
              <div className="rounded-lg bg-muted/40 p-3">
                <ReconciliationAuthorization source={activeSource} />
              </div>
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
          ) : (
            <p className="p-6 text-muted-foreground">{t("reconciliation.workspace.emptySource")}</p>
          )}
        </TabsContent>
        <TabsContent value="pricing">
          <PricingCoveragePanel accessToken={accessToken} />
        </TabsContent>
      </Tabs>
      <Dialog
        open={showForm}
        onOpenChange={(open) => {
          if (!busy) {
            setShowForm(open);
            if (!open) setForm(emptyForm);
          }
        }}
      >
        <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t(editing ? "reconciliation.workspace.editSource" : "reconciliation.addSource")}</DialogTitle>
            <DialogDescription>{t("reconciliation.scopeHelp")}</DialogDescription>
          </DialogHeader>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {t(`reconciliation.errors.${error}`)}
            </p>
          )}
          <form
            className="grid gap-4 text-sm [&_label]:space-y-1.5 md:grid-cols-2"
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
              <ReconciliationSelect
                aria-label={t("reconciliation.platform")}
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
              </ReconciliationSelect>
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
              <ReconciliationSelect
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
              </ReconciliationSelect>
              <span className="text-sm text-muted-foreground">{t("reconciliation.contractHelp")}</span>
            </label>
            <fieldset className="md:col-span-2">
              <legend>{t("reconciliation.suppliers")}</legend>
              <p className="text-sm text-muted-foreground">{t("reconciliation.scopeHelp")}</p>
              {suppliers.map((supplier) => (
                <label key={supplier.id} className="mr-4 inline-flex items-center gap-2 py-1">
                  <input
                    type="checkbox"
                    className="size-4 rounded border-input accent-primary"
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
                disabled={busy}
                onClick={() => {
                  setShowForm(false);
                  setForm(emptyForm);
                }}
              >
                {t("reconciliation.cancel")}
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </div>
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
