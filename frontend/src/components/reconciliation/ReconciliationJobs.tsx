"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n, useT } from "@/i18n";
import { createApiClient } from "@/lib/http/client";
import { getProxyBaseUrl, getGlobalLitellmHeaderName } from "@/components/networking";
import { RefreshCw, CalendarClock, History, ChevronDown } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { reconciliationError } from "./reconciliationError";
import type { Source, Run } from "./types";
import { displayTime } from "./presentation";

const api = createApiClient({ getBaseUrl: getProxyBaseUrl, getAuthHeaderName: getGlobalLitellmHeaderName });
/** 任务状态保留来源和窗口；金额与逐笔证据从持久化 Run 单独读取。 */
interface Job {
  id: string;
  source_id: string;
  from: string;
  to: string;
  state: string;
  attempts: number;
  run_id?: string;
  last_error?: string;
  not_before?: string;
  trigger: string;
}
/** 每日计划使用来源时区，默认关闭；后台返回下一次执行时刻和失败原因。 */
interface Schedule {
  version?: string;
  enabled: boolean;
  hour: number;
  lookback_days: number;
  next_run?: string;
  last_error?: string;
  last_attempt?: string;
  not_before?: string;
}

/** 在来源内管理异步任务与显式定时策略；成功回调只展示结果，不改计费或用户输入。
 * 参数含来源、账期、管理员令牌和结果回调；组件卸载停止轮询，源切换由父组件 key 隔离。 */
export default function ReconciliationJobs({
  source,
  from,
  to,
  accessToken,
  onRun,
  onStart,
}: {
  source: Source;
  from: string;
  to: string;
  accessToken: string;
  onRun: (run: Run) => void;
  onStart?: () => void;
}) {
  const t = useT();
  const { locale } = useI18n();
  const [jobs, setJobs] = useState<Job[]>([]);
  const [plan, setPlan] = useState<Schedule | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [pollError, setPollError] = useState("");
  const [saved, setSaved] = useState(false);
  const shown = useRef("");
  const initialized = useRef(false);
  const edited = useRef(false);
  const lastServerEnabled = useRef<boolean | null>(null);

  /** 读取当前来源任务列表；只返回数据，调用者负责卸载保护与错误展示。 */
  const fetchJobs = useCallback(
    () =>
      api.get<{ data: Job[] }>("/reconciliation/jobs", {
        accessToken,
        query: { source_id: source.id },
      }),
    [accessToken, source.id],
  );

  useEffect(() => {
    let active = true;
    let inFlight = false;
    /** 轮询任务终态并读取新结果；网络失败保留旧证据，结束后允许下一轮恢复。 */
    async function poll() {
      if (inFlight) return;
      inFlight = true;
      try {
        const [result, schedule] = await Promise.all([
          fetchJobs(),
          api.get<Schedule>(`/reconciliation/sources/${encodeURIComponent(source.id)}/schedule`, { accessToken }),
        ]);
        if (!active) return;
        const pausedSinceLastPoll = lastServerEnabled.current === true && !schedule.enabled;
        lastServerEnabled.current = schedule.enabled;
        setJobs(result.data);
        setPollError("");
        // 轮询保留小时/窗口草稿；服务器刚停用时同步关闭开关，管理员知情后可重新勾选并显式保存。
        setPlan((previous) =>
          edited.current && previous
            ? {
                ...previous,
                enabled: pausedSinceLastPoll ? false : previous.enabled,
                next_run: schedule.next_run,
                last_error: schedule.last_error,
                last_attempt: schedule.last_attempt,
                not_before: schedule.not_before,
              }
            : schedule,
        );
        const runID = result.data.find((job) => job.state === "succeeded")?.run_id;
        // 首次轮询只记基线，不用旧完成任务覆盖用户正在查看的历史批次。
        const changed = initialized.current && runID && shown.current !== runID;
        initialized.current = true;
        if (!changed) shown.current = runID || "";
        if (changed) {
          const run = await api.get<Run>(`/reconciliation/runs/${encodeURIComponent(runID)}`, { accessToken });
          if (active) {
            shown.current = runID;
            onRun(run);
          }
        }
      } catch (cause) {
        if (active) setPollError(reconciliationError(cause));
      } finally {
        inFlight = false;
      }
    }
    void poll();
    const timer = setInterval(() => void poll(), 2500);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [fetchJobs, accessToken, source.id, onRun]);

  /** 更新用户草稿并停止轮询覆盖；仅修改表单，显式保存后才写服务端计划。 */
  function editPlan(patch: Partial<Schedule>) {
    edited.current = true;
    setSaved(false);
    setPlan((previous) => (previous ? { ...previous, ...patch } : previous));
  }

  /** 执行单个管理动作并刷新任务列表，错误以当前语言呈现，不吞掉失败后伪装成功。 */
  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      await action();
      const result = await fetchJobs();
      setJobs(result.data);
    } catch (cause) {
      setError(reconciliationError(cause));
    } finally {
      setBusy(false);
    }
  }

  /** 将选中窗口交给持久化队列；后端处理重启、退避和幂等，浏览器关闭不取消任务。 */
  async function enqueue(start = from, end = to) {
    onStart?.();
    await api.post<Job>(`/reconciliation/sources/${encodeURIComponent(source.id)}/jobs`, {
      accessToken,
      body: { from: start, to: end },
    });
  }

  const activeJob = jobs.some((job) => ["queued", "running", "retry_wait"].includes(job.state));
  const invalidPeriod = [from, to].includes("") || from > to;
  const invalidSource = !source.has_credential || invalidPeriod;
  const disabled = busy || invalidSource || activeJob;
  return (
    <section className="space-y-4 text-sm" aria-label={t("reconciliation.jobs.title")}>
      {(error || pollError) && (
        <p role="alert" className="text-destructive">
          {t(`reconciliation.errors.${error || pollError}`)}
        </p>
      )}
      {saved && <p role="status">{t("reconciliation.jobs.saved")}</p>}
      <Button disabled={disabled} onClick={() => void perform(() => enqueue())}>
        <RefreshCw aria-hidden />
        {t("reconciliation.sync")}
      </Button>
      {plan && (
        <details className="group rounded-lg border p-4" open={plan.last_error ? true : undefined}>
          <summary className="flex cursor-pointer items-center gap-2 font-medium">
            <CalendarClock aria-hidden className="size-4" />
            {t("reconciliation.jobs.schedule")}
            <ChevronDown aria-hidden className="ml-auto size-4 shrink-0 transition-transform group-open:rotate-180" />
          </summary>
          <fieldset className="mt-4 space-y-4 [&_label]:space-y-1.5">
            <legend className="sr-only">{t("reconciliation.jobs.schedule")}</legend>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                className="size-4 rounded border-input accent-primary"
                checked={plan.enabled}
                disabled={busy}
                onChange={(event) => editPlan({ enabled: event.target.checked })}
              />
              {t("reconciliation.jobs.enabled")}
            </label>
            <div className="grid gap-3 sm:grid-cols-2">
              <label>
                {t("reconciliation.jobs.hour")}
                <Input
                  type="number"
                  min={0}
                  max={23}
                  value={plan.hour}
                  onChange={(event) => editPlan({ hour: Number(event.target.value) })}
                />
              </label>
              <label>
                {t("reconciliation.jobs.lookback")}
                <Input
                  type="number"
                  min={1}
                  max={31}
                  value={plan.lookback_days}
                  onChange={(event) => editPlan({ lookback_days: Number(event.target.value) })}
                />
              </label>
            </div>
            <p className="text-xs text-muted-foreground">
              {t("reconciliation.jobs.timezone", { timezone: source.timezone })}
            </p>
            {plan.next_run && (
              <p>{t("reconciliation.jobs.next", { time: displayTime(plan.next_run, locale, source.timezone) })}</p>
            )}
            {plan.not_before && (
              <p role="status">
                {t("reconciliation.jobs.scheduleRetry", {
                  time: displayTime(plan.not_before, locale, source.timezone),
                })}
              </p>
            )}
            {plan.last_error && !plan.enabled && <p role="status">{t("reconciliation.jobs.schedulePaused")}</p>}
            {plan.last_error && <p role="status">{t(`reconciliation.errors.${plan.last_error}`)}</p>}
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                void perform(async () => {
                  const next = await api.request<Schedule>(
                    "PUT",
                    `/reconciliation/sources/${encodeURIComponent(source.id)}/schedule`,
                    {
                      accessToken,
                      body: {
                        enabled: plan.enabled,
                        hour: plan.hour,
                        lookback_days: plan.lookback_days,
                        version: plan.version,
                      },
                    },
                  );
                  setPlan(next);
                  edited.current = false;
                  setSaved(true);
                })
              }
            >
              {t("reconciliation.jobs.save")}
            </Button>
          </fieldset>
        </details>
      )}
      <details className="group rounded-lg border p-4" open={jobs.length > 0 || undefined}>
        <summary className="flex cursor-pointer items-center gap-2 font-medium">
          <History aria-hidden className="size-4" />
          {t("reconciliation.jobs.title")}
          <span className="text-xs text-muted-foreground">{jobs.length}</span>
          <ChevronDown aria-hidden className="ml-auto size-4 shrink-0 transition-transform group-open:rotate-180" />
        </summary>
        <ul className="mt-3 max-h-64 divide-y overflow-y-auto">
          {jobs.slice(0, 10).map((job) => (
            <li key={job.id} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3 text-xs">
              <p className="min-w-0 flex-1 text-muted-foreground">
                {displayTime(job.from, locale, source.timezone)} – {displayTime(job.to, locale, source.timezone)}
              </p>
              <p className="rounded-md bg-muted px-2 py-1">
                {t(`reconciliation.jobs.states.${job.state}`)} ·{" "}
                {t("reconciliation.jobs.attempts", { count: job.attempts })}
              </p>
              {job.last_error && (
                <p className="w-full text-destructive">{t(`reconciliation.errors.${job.last_error}`)}</p>
              )}
              {job.not_before && job.state === "retry_wait" && (
                <p>
                  {t("reconciliation.jobs.retryAt", { time: displayTime(job.not_before, locale, source.timezone) })}
                </p>
              )}
              {["queued", "running", "retry_wait"].includes(job.state) && (
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void perform(async () => {
                      await api.post(`/reconciliation/jobs/${encodeURIComponent(job.id)}/cancel`, { accessToken });
                    })
                  }
                >
                  {t("reconciliation.jobs.cancel")}
                </Button>
              )}
              {["failed", "needs_auth", "canceled"].includes(job.state) && (
                <Button
                  variant="outline"
                  disabled={disabled}
                  onClick={() => void perform(() => enqueue(job.from, job.to))}
                >
                  {t("reconciliation.jobs.retry")}
                </Button>
              )}
            </li>
          ))}
        </ul>
      </details>
    </section>
  );
}
