"use client";

import { useEffect, useState } from "react";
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

const policyFields = [
  ["timeout_seconds", 0.05, 86400, 0.05],
  ["max_attempts", 1, 10, 1],
  ["failure_threshold", 0, 10000, 1],
  ["cooldown_seconds", 0, 86400, 0.05],
] as const;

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
    setCapacity(String(value.spool.max_bytes / 2 ** 20));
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

  /** 保存完整草稿；参数决定是否重置，返回 Promise，失败保留输入；只在后台确认后显示成功。 */
  async function save(reset: boolean) {
    if (busy) return;
    const bytes = Number(capacity) * 2 ** 20;
    const outsideRange = bytes < Math.max(16 * 2 ** 20, state?.spool.record_bytes ?? 0) || bytes > 2 ** 40;
    const invalidCapacity = !capacity.trim() || !Number.isSafeInteger(bytes) || outsideRange;
    if (!reset && !useStartup && invalidCapacity) {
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

  let spoolStatus = "runtimeSettings.disabled";
  if (state?.spool.enabled) spoolStatus = "runtimeSettings.unavailableSpool";
  if (state?.spool.available) spoolStatus = "runtimeSettings.enabled";

  return (
    <section className="max-w-5xl space-y-5" aria-label={t("runtimeSettings.title")}>
      <header>
        <h3 className="text-lg font-semibold">{t("runtimeSettings.title")}</h3>
        <p className="mt-1 text-sm text-muted-foreground">{t("runtimeSettings.description")}</p>
      </header>
      {message && (
        <p
          role={error ? "alert" : "status"}
          className={error ? "text-sm text-destructive" : "text-sm text-emerald-700"}
        >
          {t(message)}
        </p>
      )}
      {!state || !policy ? (
        !error && <p role="status">{t("runtimeSettings.loading")}</p>
      ) : (
        <form
          className="space-y-5"
          onSubmit={(event) => {
            event.preventDefault();
            void save(false);
          }}
        >
          <fieldset disabled={busy} className="rounded-xl border bg-card p-5">
            <legend className="px-1 text-base font-semibold">{t("runtimeSettings.spool")}</legend>
            <p className="text-sm text-muted-foreground">{t("runtimeSettings.spoolHint")}</p>
            <p className="mt-3 text-sm">{t(spoolStatus)}</p>
            <div className="mt-4 grid gap-5 sm:grid-cols-2">
              <div className="space-y-3">
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={useStartup} onChange={(e) => setUseStartup(e.target.checked)} />
                  {t("runtimeSettings.useStartup")}
                </label>
                <label className="block space-y-2 text-sm">
                  <span>{t("runtimeSettings.capacity")}</span>
                  <Input
                    type="number"
                    required
                    min={16}
                    max={1048576}
                    step={1}
                    disabled={useStartup}
                    value={capacity}
                    onChange={(e) => setCapacity(e.target.value)}
                  />
                </label>
              </div>
              <dl className="space-y-2 text-sm">
                <div>
                  <dt className="text-muted-foreground">{t("runtimeSettings.currentCapacity")}</dt>
                  <dd className="tabular-nums">
                    {t("runtimeSettings.capacityValue", {
                      mib: state.spool.max_bytes / 2 ** 20,
                      count: state.spool.empty_capacity,
                    })}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">{t("runtimeSettings.source")}</dt>
                  <dd>{t("runtimeSettings." + state.spool.source)}</dd>
                </div>
              </dl>
            </div>
            <p className="mt-4 text-xs text-muted-foreground">
              {t("runtimeSettings.capacityHint", { mib: state.spool.record_bytes / 2 ** 20 })}
            </p>
          </fieldset>
          <fieldset disabled={busy} className="rounded-xl border bg-card p-5">
            <legend className="px-1 text-base font-semibold">{t("runtimeSettings.policy")}</legend>
            <p className="text-sm text-muted-foreground">{t("runtimeSettings.policyHint")}</p>
            <label className="mt-4 flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={useDefaultPolicy}
                onChange={(e) => setUseDefaultPolicy(e.target.checked)}
              />
              {t("runtimeSettings.useBuiltin")}
            </label>
            <div className="mt-4 grid gap-5 sm:grid-cols-2">
              {policyFields.map(([key, min, max, step]) => (
                <label key={key} className="block space-y-2 text-sm">
                  <span>{t("runtimeSettings." + key)}</span>
                  <Input
                    type="number"
                    required
                    disabled={useDefaultPolicy}
                    min={min}
                    max={max}
                    step={step}
                    value={Number.isNaN(policy[key]) ? "" : policy[key]}
                    onChange={(e) =>
                      setPolicy({ ...policy, [key]: e.target.value === "" ? NaN : Number(e.target.value) })
                    }
                  />
                </label>
              ))}
            </div>
            <p className="mt-4 text-xs text-muted-foreground">{t("runtimeSettings.timeoutHint")}</p>
          </fieldset>
          <div className="flex flex-wrap gap-3">
            <Button disabled={busy} type="submit">
              {t(busy ? "runtimeSettings.saving" : "runtimeSettings.save")}
            </Button>
            <Button disabled={busy} type="button" variant="outline" onClick={() => void save(true)}>
              {t("runtimeSettings.reset")}
            </Button>
          </div>
        </form>
      )}
    </section>
  );
}
