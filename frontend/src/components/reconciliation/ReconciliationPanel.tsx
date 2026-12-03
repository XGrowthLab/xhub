"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/i18n";
import { getProxyBaseUrl, getGlobalLitellmHeaderName } from "@/components/networking";
import { createApiClient } from "@/lib/http/client";
import { Button } from "@/components/ui/button";
import { parseRecords, splitScope } from "./importRecords";
import type { Capability, Run, Source } from "./types";
import ReconciliationResults from "./ReconciliationResults";
import ReconciliationPeriod from "./ReconciliationPeriod";
import { reconciliationError as errorKey } from "./reconciliationError";
import PricingCoveragePanel from "./PricingCoveragePanel";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Plus, RefreshCw, Settings2, Scale, CalendarClock, BookOpen, Database } from "lucide-react";
import { ReconciliationSelect } from "./ReconciliationControls";
import ReconciliationHistory from "./ReconciliationHistory";
import ReconciliationSourceEditor from "./ReconciliationSourceEditor";
import ReconciliationSourceDetails from "./ReconciliationSourceDetails";
import ReconciliationCollection from "./ReconciliationCollection";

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
        .then((result) => {
          if (generation.current !== version) return;
          // 刷新首屏后从新游标继续翻页；保留用户固定阅读的旧项，避免第2页选择从下拉列表中消失。
          const pinned = pinnedRun.current;
          const keepPinned =
            detailPinned.current &&
            pinned?.source_id === selected &&
            !result.data.some((item) => item.id === pinned.id);
          setRuns(keepPinned ? [...result.data, pinned!] : result.data);
          setNextCursor(result.next_cursor || "");
          // 历史列表只保留摘要；完整证据等管理员主动打开时读取，避免重复加载整份账单。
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
    // 写入已生效即废弃旧验证；后续刷新列表失败也不能保留旧配置的成功状态。
    setCapability(null);
    setHistoryBusy(true);
    await refresh();
    setCollectionRevision((value) => value + 1);
    selectSource(source.id);
    setForm(emptyForm);
    setShowForm(false);
    setView("sources");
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
        {selected && (
          <ReconciliationHistory
            key={selected}
            error={error}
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
        )}
      </div>
      <Tabs value={view} onValueChange={(value) => setView(String(value))} className="gap-5">
        <TabsList
          variant="line"
          className="max-w-full flex-wrap justify-start gap-y-2 group-data-horizontal/tabs:h-auto [&_[data-slot=tabs-trigger]]:h-9 [&_[data-slot=tabs-trigger]]:flex-none"
        >
          <TabsTrigger value="results">
            <Scale aria-hidden />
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
        {/* 保留账期组件状态，避免查看配置后返回时日期和粒度跳回默认值；切换来源仍由来源 key 重置。 */}
        <TabsContent value="results" className="space-y-4" keepMounted>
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
            <ReconciliationCollection
              source={activeSource}
              accessToken={accessToken}
              busy={busy}
              from={from}
              to={to}
              setFrom={setFrom}
              setTo={setTo}
              quotaUnit={quotaUnit}
              setQuotaUnit={setQuotaUnit}
              records={records}
              filename={filename}
              onChooseFile={chooseFile}
              onImport={() => void perform(() => collect(true))}
              onRun={collected}
              onStart={startCustomCollection}
            />
          )}

          {!activeSource && <p className="p-6 text-muted-foreground">{t("reconciliation.chooseSource")}</p>}
        </TabsContent>
        <TabsContent value="sources" className="space-y-4">
          {activeSource ? (
            <ReconciliationSourceDetails
              source={activeSource}
              capability={capability}
              busy={busy}
              onEdit={startEdit}
              onVerify={() =>
                void perform(async () => {
                  setCapability(null);
                  setCapability(
                    await api.post<Capability>(`/reconciliation/sources/${encodeURIComponent(selected)}/verify`, {
                      accessToken,
                    }),
                  );
                })
              }
              onDelete={() => {
                if (window.confirm(t("reconciliation.deleteConfirm")))
                  void perform(async () => {
                    await api.delete(`/reconciliation/sources/${encodeURIComponent(selected)}`, { accessToken });
                    selectSource("");
                    await refresh();
                  });
              }}
            />
          ) : (
            <p className="p-6 text-muted-foreground">{t("reconciliation.workspace.emptySource")}</p>
          )}
        </TabsContent>
        <TabsContent value="pricing">
          <PricingCoveragePanel accessToken={accessToken} />
        </TabsContent>
      </Tabs>
      <ReconciliationSourceEditor
        open={showForm}
        editing={editing}
        source={editing ? activeSource : undefined}
        busy={busy}
        error={error}
        form={form}
        setForm={setForm}
        suppliers={suppliers}
        onSave={() => void perform(save)}
        onClose={() => {
          setShowForm(false);
          setForm(emptyForm);
        }}
      />
    </div>
  );
}
