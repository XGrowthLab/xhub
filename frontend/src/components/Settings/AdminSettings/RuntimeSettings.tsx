"use client";

import { useEffect, useState } from "react";
import { HardDrive, SlidersHorizontal, RotateCcw, Save } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { SettingsPanel, SettingsSummary } from "./SettingsPanel";
import { useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  getRuntimeSettings,
  saveRuntimeSettings,
  type RuntimePolicy,
  type RuntimeOverrides,
  type RuntimeSettingsState,
} from "@/lib/http/runtimeSettings";

const MiB = 2 ** 20;
const policyFields = [
  ["timeout_seconds", 0.05, 86400, 0.05],
  ["max_attempts", 1, 10, 1],
  ["failure_threshold", 0, 10000, 1],
  ["cooldown_seconds", 0, 86400, 0.05],
] as const;

/** 按实例预留约束校验 MiB 输入，返回保存字节数、最小容量及可用时的预计并发。
 * 表单预览与提交共享计算。数据尚未加载或存储异常时不推测并发值，不写入设置。 */
function capacityDraft(capacity: string, spool?: RuntimeSettingsState["spool"]) {
  // 与网关相同，空队列的笔数同时受预留字节和条目上限约束。草稿不能替换已确认的快照。
  const bytes = Number(capacity) * MiB;
  const minimum = Math.max(16, Math.ceil((spool?.record_bytes ?? 0) / MiB));
  const validCapacity = Number.isInteger(Number(capacity)) && bytes >= minimum * MiB && bytes <= 2 ** 40;
  const estimate =
    validCapacity && spool?.available && spool.record_bytes > 0
      ? Math.min(spool.max_entries, Math.floor(bytes / spool.record_bytes))
      : null;

  return { bytes, minimum, validCapacity, estimate };
}

/** 为运行设置展示实例容量和未保存草稿。输入为确认快照、容量、开关、忙状态与编辑回调。
 * 仅调用父表单的草稿回调。持久化关闭或不可用时显示实际原因，不展示理论可用并发。 */
function CapacityPanel({
  spool,
  draft,
  capacity,
  useStartup,
  busy,
  setUseStartup,
  setCapacity,
}: {
  spool: RuntimeSettingsState["spool"];
  draft: ReturnType<typeof capacityDraft>;
  capacity: string;
  useStartup: boolean;
  busy: boolean;
  setUseStartup: (value: boolean) => void;
  setCapacity: (value: string) => void;
}) {
  const t = useT();
  const { bytes, minimum, validCapacity, estimate } = draft;
  return (
    <SettingsPanel
      id="runtime-capacity-title"
      icon={HardDrive}
      title={t("runtimeSettings.spool")}
      description={t("runtimeSettings.spoolHint")}
      badge={
        spool.available && (
          <Badge className="bg-emerald-500/10 text-emerald-700 dark:text-emerald-400">
            {t("runtimeSettings.enabled")}
          </Badge>
        )
      }
      action={
        <div className="flex items-center gap-2 text-sm">
          <label className="cursor-pointer" htmlFor="runtime-useStartup">
            {t("runtimeSettings.useStartup")}
          </label>
          <Switch
            id="runtime-useStartup"
            nativeButton
            render={<button type="button" />}
            disabled={busy}
            checked={useStartup}
            onCheckedChange={setUseStartup}
          />
        </div>
      }
    >
      {!spool.available && (
        <p role="alert" className="rounded-lg bg-amber-500/10 p-3 text-amber-900 dark:text-amber-200">
          {t(spool.enabled ? "runtimeSettings.unavailableSpool" : "runtimeSettings.disabled")}
        </p>
      )}
      <SettingsSummary
        items={[
          [
            t(spool.available ? "runtimeSettings.currentCapacity" : "runtimeSettings.configured"),
            t("runtimeSettings.mib", { mib: spool.max_bytes / MiB }),
          ],
          [t("runtimeSettings.perRequest"), t("runtimeSettings.mib", { mib: spool.record_bytes / MiB })],
          [
            t("runtimeSettings.concurrency"),
            spool.available
              ? t("runtimeSettings.slots", { count: spool.empty_capacity })
              : t("runtimeSettings.inactive"),
          ],
        ]}
      />
      {!useStartup && (
        <div className="flex flex-wrap items-end gap-x-5 gap-y-2">
          <label className="min-w-0 flex-[0_1_19rem] space-y-2 font-medium">
            <span>{t("runtimeSettings.capacity")}</span>
            <Input
              type="number"
              required
              min={minimum}
              max={1048576}
              step={1}
              disabled={busy}
              value={capacity}
              onChange={(e) => setCapacity(e.target.value)}
              aria-invalid={!validCapacity}
              aria-describedby="runtime-capacity-preview"
            />
          </label>
          <p
            id="runtime-capacity-preview"
            aria-live="polite"
            className="py-2 text-sm font-medium tabular-nums empty:hidden"
          >
            {!validCapacity ? (
              <span className="text-destructive">{t("runtimeSettings.invalidRange", { min: minimum })}</span>
            ) : (
              estimate !== null &&
              bytes !== spool.max_bytes && (
                <span className="text-primary">{t("runtimeSettings.preview", { count: estimate })}</span>
              )
            )}
          </p>
        </div>
      )}
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t("runtimeSettings." + spool.source)} {t("runtimeSettings.capacityHint")}
      </p>
    </SettingsPanel>
  );
}

/** 管理员运行设置表单；读取当前实例状态与数据库覆盖，保存后新请求生效，无部署操作。
 * 无参数，返回中英文可访问表单；失败保留草稿，异步读取取消时不更新已卸载组件。 */
export default function RuntimeSettings() {
  const t = useT();
  const [state, setState] = useState<RuntimeSettingsState | null>(null);
  const [policy, setPolicy] = useState<RuntimePolicy | null>(null);
  const [capacity, setCapacity] = useState("");
  const [useStartup, setUseStartup] = useState(true);
  const [useDefaultPolicy, setUseDefaultPolicy] = useState(true);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);

  /** 接收已确认快照并同步草稿；参数为服务端响应，返回空，不写库或触发新请求。 */
  function accept(value: RuntimeSettingsState) {
    setState(value);
    setPolicy(value.retry_policy);
    setCapacity(String(value.spool.max_bytes / MiB));
    setUseStartup(value.settings.usage_spool_max_bytes == null);
    setUseDefaultPolicy(value.settings.retry_policy == null);
  }
  useEffect(() => {
    let alive = true;
    getRuntimeSettings()
      .then((value) => {
        if (alive) accept(value);
      })
      .catch(() => {
        if (alive) {
          setError(true);
          setMessage("runtimeSettings.unavailable");
        }
      });
    return () => {
      alive = false;
    };
  }, []);

  const spool = state?.spool;
  const draft = capacityDraft(capacity, spool);
  const displayedPolicy = useDefaultPolicy ? state?.retry_policy : policy;
  const { bytes, validCapacity } = draft;

  /** 保存完整草稿；参数决定是否重置，返回 Promise，失败保留输入；只在后台确认后显示成功。 */
  async function save(reset: boolean) {
    if (busy) return;
    if (!reset && !useStartup && !validCapacity) {
      setError(true);
      setMessage("runtimeSettings.invalid");
      return;
    }
    const payload: RuntimeOverrides = reset
      ? { retry_policy: null, usage_spool_max_bytes: null }
      : { retry_policy: useDefaultPolicy ? null : policy, usage_spool_max_bytes: useStartup ? null : bytes };
    setBusy(true);
    setMessage("");
    setError(false);
    try {
      accept(await saveRuntimeSettings(payload));
      setMessage("runtimeSettings.saved");
    } catch {
      setError(true);
      setMessage("runtimeSettings.saveFailed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="min-w-0" aria-label={t("runtimeSettings.title")}>
      {!state || !displayedPolicy || !spool ? (
        <p
          role={error ? "alert" : "status"}
          className={error ? "text-sm text-destructive" : "text-sm text-muted-foreground"}
        >
          {t(message || "runtimeSettings.loading")}
        </p>
      ) : (
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void save(false);
          }}
          onChange={() => setMessage("")}
        >
          <CapacityPanel
            spool={spool}
            draft={draft}
            capacity={capacity}
            useStartup={useStartup}
            busy={busy}
            setUseStartup={setUseStartup}
            setCapacity={setCapacity}
          />
          <SettingsPanel
            id="runtime-policy-title"
            icon={SlidersHorizontal}
            title={t("runtimeSettings.policy")}
            description={t("runtimeSettings.policyHint")}
            action={
              <div className="flex items-center gap-2 text-sm">
                <label className="cursor-pointer" htmlFor="runtime-useBuiltin">
                  {t("runtimeSettings.useBuiltin")}
                </label>
                <Switch
                  id="runtime-useBuiltin"
                  nativeButton
                  render={<button type="button" />}
                  disabled={busy}
                  checked={useDefaultPolicy}
                  onCheckedChange={setUseDefaultPolicy}
                />
              </div>
            }
          >
            {useDefaultPolicy && state.settings.retry_policy ? (
              <p className="rounded-lg bg-muted/50 p-3">{t("runtimeSettings.restorePolicy")}</p>
            ) : (
              <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                {policyFields.map(([key, min, max, step]) => (
                  <label key={key} className="flex min-w-0 flex-col justify-between gap-2 text-sm font-medium">
                    <span>{t("runtimeSettings." + key)}</span>
                    <Input
                      type="number"
                      required
                      className="tabular-nums disabled:bg-muted/50 disabled:text-muted-foreground disabled:opacity-100"
                      disabled={busy || useDefaultPolicy}
                      min={min}
                      max={max}
                      step={step}
                      value={Number.isNaN(displayedPolicy[key]) ? "" : displayedPolicy[key]}
                      onChange={(e) =>
                        setPolicy({ ...displayedPolicy, [key]: e.target.value === "" ? NaN : Number(e.target.value) })
                      }
                    />
                  </label>
                ))}
              </div>
            )}
            <p className="text-xs leading-relaxed text-muted-foreground">{t("runtimeSettings.timeoutHint")}</p>
          </SettingsPanel>
          <div className="flex flex-wrap items-center gap-3 max-sm:[&_button]:h-auto max-sm:[&_button]:w-full max-sm:[&_button]:whitespace-normal max-sm:[&_button]:py-2">
            <Button disabled={busy} type="submit">
              <Save aria-hidden />
              {t(busy ? "runtimeSettings.saving" : "runtimeSettings.save")}
            </Button>
            <Button disabled={busy} type="button" variant="outline" onClick={() => void save(true)}>
              <RotateCcw aria-hidden />
              {t("runtimeSettings.reset")}
            </Button>
            {message && (
              <p
                role={error ? "alert" : "status"}
                className={error ? "text-sm text-destructive" : "text-sm text-emerald-700 dark:text-emerald-400"}
              >
                {t(message)}
              </p>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t("runtimeSettings.description")}</p>
        </form>
      )}
    </section>
  );
}
