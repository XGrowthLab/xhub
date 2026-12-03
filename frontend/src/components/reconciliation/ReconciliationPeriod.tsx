"use client";
import { useEffect, useRef, useState } from "react";
import { CalendarDays, ChevronLeft, ChevronRight, Database, RefreshCw } from "lucide-react";
import { useI18n, useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ApiError, createApiClient } from "@/lib/http/client";
import { getGlobalLitellmHeaderName, getProxyBaseUrl } from "@/components/networking";
import { reconciliationError } from "./reconciliationError";
import { defaultPeriodDate, isPeriodSnapshot, shiftPeriodDate, validPeriodDate } from "./period";
import type { PeriodGranularity, PeriodSnapshot } from "./period";
import type { Run, Source } from "./types";
import { displayTime } from "./presentation";
import ReconciliationResults from "./ReconciliationResults";

const api = createApiClient({ getBaseUrl: getProxyBaseUrl, getAuthHeaderName: getGlobalLitellmHeaderName });
const terminalStates = ["succeeded", "failed", "canceled", "needs_auth"];
/** 当前显式发起的持久化任务；浏览器仅观察状态，关闭页面不取消后台采集。 */
interface PeriodJob {
  id: string;
  source_id: string;
  state: string;
  last_error?: string;
}
const periodReasons = new Set([
  "period_snapshot_required",
  "period_not_started",
  "period_not_finalized",
  "credential_required",
  "reauthorization_required",
]);

/** 按日/周/月读取一份完整范围的快照，并显式触发持久化采集；参数为当前来源、会话、刷新版本及导出回调。
 * 默认上一已结束日；切源由父组件 key 重置，切日期丢弃迟到响应。只读结果不相加历史批次、不改账或上游配置。
 * 采集状态和读取失败均可见；未采集、未来账期不伪造零金额。 */
export default function ReconciliationPeriod({
  source,
  accessToken,
  refreshVersion,
  busy,
  onChanged,
  onExport,
}: {
  source: Source;
  accessToken: string;
  refreshVersion: number;
  busy: boolean;
  onChanged: () => void;
  onExport: (run: Run) => void;
}) {
  const t = useT();
  const { locale } = useI18n();
  const [granularity, setGranularity] = useState<PeriodGranularity>("day");
  const [date, setDate] = useState(() => defaultPeriodDate(source.timezone));
  const [revision, setRevision] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; value?: PeriodSnapshot; error?: string }>();
  const [job, setJob] = useState<PeriodJob>();
  const [submitting, setSubmitting] = useState(false);
  const [jobError, setJobError] = useState("");
  const mounted = useRef(true);
  const valid = validPeriodDate(date);
  const queryKey = [source.id, source.updated_at, granularity, date, revision, refreshVersion].join("|");
  const current = loaded?.key === queryKey ? loaded : undefined;
  const snapshot = current?.value;
  const displayTimezone = snapshot?.period.timezone ?? source.timezone;
  const loading = valid && !current;
  const jobId = job?.id;
  const jobState = job?.state;
  const activeJob = !!jobState && !terminalStates.includes(jobState);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!valid) return;
    let active = true;
    void api
      .get<PeriodSnapshot>(`/reconciliation/sources/${encodeURIComponent(source.id)}/period`, {
        accessToken,
        query: { granularity, date },
      })
      .then((value) => {
        if (!isPeriodSnapshot(value, source.id, granularity, date)) throw new Error("invalid period response");
        if (active) setLoaded({ key: queryKey, value });
      })
      .catch((cause) => {
        if (active) setLoaded({ key: queryKey, error: reconciliationError(cause) });
      });
    return () => {
      active = false;
    };
  }, [accessToken, source.id, granularity, date, queryKey, valid]);

  useEffect(() => {
    if (!jobId || !jobState || terminalStates.includes(jobState)) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    /** 串行观察本次任务；终态后刷新精确账期接口，不能直接把其他窗口的 Run 当成本期结果。 */
    async function poll() {
      try {
        const updated = await api.get<PeriodJob>(`/reconciliation/jobs/${encodeURIComponent(jobId!)}`, {
          accessToken,
        });
        if (!active) return;
        if (updated.id !== jobId || updated.source_id !== source.id) throw new Error("invalid job scope");
        setJobError("");
        if (terminalStates.includes(updated.state)) {
          setJob(updated);
          if (updated.state === "succeeded") {
            setRevision((value) => value + 1);
            onChanged();
          }
          return;
        }
        setJob((previous) => (previous ? { ...previous, ...updated } : previous));
      } catch (cause) {
        if (active) setJobError(reconciliationError(cause));
      }
      if (active) timer = setTimeout(() => void poll(), 2500);
    }
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [jobId, jobState, accessToken, source.id, onChanged]);

  /** 提交后台返回的精确窗口；验证任务身份后观察结果，失败保留当前证据且不显示成功通知。 */
  async function collect() {
    if (!snapshot?.can_collect || activeJob || submitting) return;
    setSubmitting(true);
    setJobError("");
    try {
      const next = await api.post<PeriodJob>(`/reconciliation/sources/${encodeURIComponent(source.id)}/jobs`, {
        accessToken,
        body: snapshot.collection_input,
      });
      if (!next.id || next.source_id !== source.id) throw new Error("invalid job scope");
      if (mounted.current) {
        setJob(next);
        if (next.state === "succeeded") {
          setRevision((value) => value + 1);
          onChanged();
        }
      }
    } catch (cause) {
      if (mounted.current) setJobError(reconciliationError(cause));
    } finally {
      if (mounted.current) setSubmitting(false);
    }
  }

  return (
    <section aria-label={t("reconciliation.period.title")} className="space-y-4">
      <div className="space-y-3 rounded-xl border bg-card p-4">
        <div className="flex flex-wrap items-center gap-3">
          <div
            role="group"
            aria-label={t("reconciliation.period.granularity")}
            className="inline-flex rounded-lg bg-muted p-1"
          >
            {(["day", "week", "month"] as const).map((value) => (
              <Button
                key={value}
                size="sm"
                variant={granularity === value ? "secondary" : "ghost"}
                aria-pressed={granularity === value}
                onClick={() => setGranularity(value)}
              >
                {t(`reconciliation.period.${value}`)}
              </Button>
            ))}
          </div>
          <div className="flex min-w-0 items-center gap-2">
            <Button
              size="icon-sm"
              variant="outline"
              aria-label={t("reconciliation.period.previous")}
              disabled={!valid}
              onClick={() => setDate(shiftPeriodDate(date, granularity, -1))}
            >
              <ChevronLeft aria-hidden />
            </Button>
            <Input
              type="date"
              className="w-40"
              aria-label={t("reconciliation.period.date")}
              value={date}
              onChange={(event) => setDate(event.target.value)}
            />
            <Button
              size="icon-sm"
              variant="outline"
              aria-label={t("reconciliation.period.next")}
              disabled={!valid}
              onClick={() => setDate(shiftPeriodDate(date, granularity, 1))}
            >
              <ChevronRight aria-hidden />
            </Button>
          </div>
          <Button
            className="sm:ml-auto"
            disabled={busy || loading || submitting || activeJob || !snapshot?.can_collect}
            onClick={() => void collect()}
          >
            <RefreshCw aria-hidden className={activeJob ? "animate-spin" : ""} />
            {t(submitting || activeJob ? "reconciliation.period.syncing" : "reconciliation.period.sync")}
          </Button>
        </div>
        <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <CalendarDays aria-hidden className="size-4" />
          {t("reconciliation.period.timezone", { timezone: displayTimezone })}
          {snapshot && (
            <span>
              {t("reconciliation.workspace.billingWindow", {
                from: displayTime(snapshot.period.from, locale, displayTimezone),
                to: displayTime(snapshot.period.to, locale, displayTimezone),
              })}
            </span>
          )}
        </p>
        {snapshot?.collected_at && (
          <p className="text-xs text-muted-foreground">
            {t(`reconciliation.period.coverage.${snapshot.coverage}`, {
              time: displayTime(snapshot.collected_at, locale, displayTimezone),
            })}
          </p>
        )}
        {snapshot?.reasons.map((reason) => (
          <p key={reason} className="text-xs text-muted-foreground">
            {t(`reconciliation.period.reasons.${periodReasons.has(reason) ? reason : "unverified"}`)}
          </p>
        ))}
      </div>
      {!valid && (
        <p role="alert" className="text-sm text-destructive">
          {t("reconciliation.period.invalidDate")}
        </p>
      )}
      {loading && (
        <p role="status" className="text-sm text-muted-foreground">
          {t("reconciliation.period.loading")}
        </p>
      )}
      {current?.error && (
        <div role="alert" className="flex items-center justify-between gap-3 rounded-lg border p-4 text-sm">
          <span>{t(`reconciliation.errors.${current.error}`)}</span>
          <Button size="sm" variant="outline" onClick={() => setRevision((value) => value + 1)}>
            {t("reconciliation.period.retry")}
          </Button>
        </div>
      )}
      {jobError && (
        <p role="alert" className="text-sm text-destructive">
          {t(`reconciliation.errors.${jobError}`)}
        </p>
      )}
      {job && (
        <p role="status" className="text-xs text-muted-foreground">
          {t("reconciliation.period.jobState", {
            state: t(`reconciliation.jobs.states.${job.state}`),
          })}
          {job.last_error
            ? ` · ${t(`reconciliation.errors.${reconciliationError(new ApiError("", 500, { error: { type: job.last_error } }))}`)}`
            : ""}
        </p>
      )}
      {snapshot?.run && (
        <ReconciliationResults
          key={snapshot.run.id}
          detail={snapshot.run}
          busy={busy}
          accessToken={accessToken}
          onExport={() => onExport(snapshot.run!)}
        />
      )}
      {snapshot && !snapshot.run && (
        <div className="rounded-xl border border-dashed p-10 text-center text-sm text-muted-foreground">
          <Database aria-hidden className="mx-auto mb-3 size-7" />
          <p>
            {t(snapshot.period.state === "future" ? "reconciliation.period.future" : "reconciliation.period.empty")}
          </p>
        </div>
      )}
    </section>
  );
}
