"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowDownToLine, CircleAlert, CircleCheck, Database, RotateCcw, Server, RefreshCw, ArrowLeftRight } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { SettingsPanel, SettingsSummary } from "./SettingsPanel";
import { ReleaseNotes } from "./ReleaseNotes";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useT } from "@/i18n";
import { ApiError } from "@/lib/http/client";
import { submitVersionUpdate, versionUpdateStatus, type ImagePreparation, type UpdateAction, type UpdateChannel, type UpdateTarget, type VersionUpdateStatus } from "@/lib/http/versionUpdates";

const activeStages = new Set<VersionUpdateStatus["stage"]>(["checking", "pulling", "switching", "recovering"]);
const failures = new Set(["interrupted", "rolled_back", "recovery_required", "check_failed", "prepare_failed", "invalid_target"]);
const imageReasons = new Set<ImagePreparation["reason"]>([
  "registry_auth", "registry_missing", "registry_network", "pull_timeout",
  "disk_full", "docker_unavailable", "image_mismatch", "local_missing",
]);

type Confirmation = { action: "apply"; version: string; revision: string; expansion?: boolean } | { action: "rollback"; version: string };

/** 在版本页接收当前发布标识、候选、忙状态及确认回调，返回更新预览。
 * 缺少发布基线与数据库迁移受阻分别提示，说明与按钮共用同一判断，只有用户确认后才提交。 */
function ReleasePreview({ candidate, current, blocked, onConfirm }: {
  candidate: NonNullable<VersionUpdateStatus["candidate"]>;
  current?: string;
  blocked: boolean;
  onConfirm: (target: Confirmation) => void;
}) {
  const t = useT();
  const canApply = Boolean(current && candidate.compatible);
  const expansionNote = candidate.database_expansion ? "version-update-expansion" : undefined;
  let heading = "latestRelease";
  if (current) heading = canApply ? "available" : "newRelease";
  const target: Confirmation = {
    action: "apply", version: candidate.version, revision: candidate.revision, expansion: candidate.database_expansion,
  };
  return (
    <section aria-label={t("versionUpdates.target")} className="min-w-0 space-y-4 border-t pt-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h4 className="flex min-w-0 flex-wrap items-center gap-2 text-base font-semibold [overflow-wrap:anywhere]">
          {t("versionUpdates." + heading, { version: candidate.version })}
          {candidate.prerelease && <Badge className="bg-primary/10 text-primary">{t("versionUpdates.prerelease")}</Badge>}
        </h4>
        <Button type="button" disabled={blocked || !canApply}
          aria-describedby={canApply ? expansionNote : "version-update-block-reason"}
          onClick={() => onConfirm(target)}>
          <ArrowDownToLine aria-hidden className="size-4" />{t("versionUpdates.apply")}
        </Button>
      </div>
      {!canApply && (
        <div id="version-update-block-reason" className="flex items-start gap-3 rounded-lg border border-amber-500/25 bg-amber-500/[0.07] p-4 text-sm leading-relaxed [overflow-wrap:anywhere]">
          <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-400" />
          <div className="space-y-1">
            <p className="font-semibold text-amber-900 dark:text-amber-200">{t("versionUpdates.blockedTitle")}</p>
            {current ? <>
              <p>{t("versionUpdates.incompatible", { current, target: candidate.version })}</p>
              <p className="text-foreground/80">{t("versionUpdates.nextStep")}</p>
            </> : <p>{t("versionUpdates.bootstrap")}</p>}
          </div>
        </div>
      )}
      {canApply && candidate.database_expansion && (
        <div id="version-update-expansion" className="flex items-start gap-3 rounded-md border border-amber-500/30 bg-amber-500/5 p-3 text-sm">
          <Database aria-hidden className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-400" />
          <div className="min-w-0 space-y-1">
            <p className="font-medium">{t("versionUpdates.expandTitle")}</p>
            <p className="text-muted-foreground">{t("versionUpdates.expandDetails")}</p>
            <p>{t("versionUpdates.expandLimit")}</p>
          </div>
        </div>
      )}
      {candidate.notes?.trim() && <ReleaseNotes key={candidate.revision} notes={candidate.notes} />}
    </section>
  );
}

/** 用已检查的运行信息为版本概览返回发布标签或构建短提交。缺少基线时不推断版本，保留完整提交号供核对。 */
function InstalledVersion({ current, current_build: build }: Pick<VersionUpdateStatus, "current" | "current_build">) {
  const t = useT();
  const fallback = build
    ? t(build.main ? "versionUpdates.mainBuild" : "versionUpdates.commitBuild", { revision: build.revision.slice(0, 7) })
    : t("versionUpdates.unknown");
  return <span title={build?.revision}>{current ?? fallback}</span>;
}

/** 更新页根据主机状态展示失败原因、处理建议与切换结果。只插入已识别的服务名，旧执行器及未知分类使用通用提示。 */
function UpdateFailureAlert({ status }: { status: VersionUpdateStatus }) {
  const t = useT();
  const { error, preparation, current, stage } = status;
  if (!error) return null;
  if (error !== "prepare_failed" || stage !== "failed") {
    return <p role="alert" className="text-sm text-destructive">{t(failures.has(error) ? "versionUpdates.errors." + error : "versionUpdates.unavailable")}</p>;
  }
  const knownService = preparation?.service === "gateway" || preparation?.service === "console";
  const known = knownService && imageReasons.has(preparation.reason);
  const service = known ? t("versionUpdates.preparation." + preparation.service) : "";
  return (
    <Alert className="gap-y-1.5 border-amber-500/40 bg-amber-500/5">
      <CircleAlert aria-hidden className="text-amber-700 dark:text-amber-400" />
      <AlertTitle className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span>{known ? t("versionUpdates.preparation." + preparation.reason + ".title", { service }) : t("versionUpdates.errors.prepare_failed")}</span>
        <span className="text-xs font-normal text-muted-foreground">
          {current ? t("versionUpdates.preparation.running", { version: current }) : t("versionUpdates.preparation.unchanged")}
        </span>
      </AlertTitle>
      <AlertDescription className="text-foreground/80">
        {known ? t("versionUpdates.preparation." + preparation.reason + ".action") : t("versionUpdates.preparation.inspect")}
      </AlertDescription>
    </Alert>
  );
}

/** 显示主机状态、失败诊断与操作。接收轮询结果和按钮回调，忙或恢复时禁用操作，切换镜像交给父组件确认。 */
function UpdateDetails({ status, active, busy, onChannel, onConfirm }: {
  status: VersionUpdateStatus;
  active: boolean;
  busy: boolean;
  onChannel: (channel: UpdateChannel) => void;
  onConfirm: (target: Confirmation) => void;
}) {
  const t = useT();
  const { candidate, current, current_build: build, previous, stage } = status;
  const blocked = busy || status.recovery_required;
  const checkedCurrent = status.checked && !candidate && stage === "idle";
  return (
    <>
      <SettingsSummary items={[
        [t("versionUpdates.current"), <InstalledVersion key="current" current={current} current_build={build} />],
        [t("versionUpdates.channel"), t(status.channel === "beta" ? "versionUpdates.beta" : "versionUpdates.stable")],
        [t("versionUpdates.previous"), previous ?? t("versionUpdates.none")],
      ]}/>
      {!current && !candidate && <p id="version-update-block-reason" role="status">{t("versionUpdates.bootstrap")}</p>}
      {active && <p role="status" className="font-medium">{t("versionUpdates.stage." + stage)}</p>}
      {stage === "succeeded" && <p role="status" className="flex items-center gap-2"><CircleCheck aria-hidden className="size-4" />{t("versionUpdates.success", { version: current ?? "" })}</p>}
      <UpdateFailureAlert status={status} />
      {Boolean(checkedCurrent) && <p role="status">{t("versionUpdates.currentRelease")}</p>}
      {candidate && <ReleasePreview candidate={candidate} current={current} blocked={Boolean(blocked)} onConfirm={onConfirm} />}
      {(status.channel_switch_enabled || previous) && <div className="flex flex-wrap gap-2 border-t pt-4 max-sm:[&_button]:h-auto max-sm:[&_button]:w-full max-sm:[&_button]:whitespace-normal max-sm:[&_button]:py-2">
        {status.channel_switch_enabled && <Button type="button" variant="outline" disabled={blocked}
          onClick={() => onChannel(status.channel === "beta" ? "stable" : "beta")}>
          <ArrowLeftRight aria-hidden className="size-4" />{t(status.channel === "beta" ? "versionUpdates.switchToStable" : "versionUpdates.switchToBeta")}
        </Button>}
        {previous && <Button type="button" variant="outline" disabled={blocked || !current}
          onClick={() => onConfirm({ action: "rollback", version: previous })}>
          <RotateCcw aria-hidden className="size-4" />{t("versionUpdates.rollback")}
        </Button>}
      </div>}
    </>
  );
}

/** 在管理员页检查、应用或回退版本，并允许主机授权的渠道切换。展示持久化状态与发布说明。
 * 选中页签时读取状态，即使网关重启也继续恢复轮询。仅响应用户点击提交，不重试写操作。
 */
export default function VersionUpdates() {
  const t = useT();
  const [status, setStatus] = useState<VersionUpdateStatus>();
  const [requestError, setRequestError] = useState<"unavailable" | "conflict" | "channelLocked" | null>(null);
  const [pending, setPending] = useState(false);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const activity = useRef(0);
  const alive = useRef(false);
  const stage = status?.stage;
  const active = activeStages.has(stage);
  const busy = pending || active;
  const enabled = status?.enabled;

  useEffect(() => {
    alive.current = true;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    /** 重新读取持久化阶段；无参数。断网继续刷新，网关恢复后显示结果，不重复提交部署。 */
    async function refresh() {
      const epoch = activity.current;
      try {
        const next = await versionUpdateStatus();
        if (!disposed && epoch === activity.current) {
          setStatus(next);
          setRequestError((existing) => existing === "unavailable" ? null : existing);
        }
      } catch {
        if (!disposed && epoch === activity.current) setRequestError("unavailable");
      } finally {
        if (!disposed) timer = setTimeout(() => void refresh(), 2500);
      }
    }
    void refresh();
    return () => {
      disposed = true;
      alive.current = false;
      clearTimeout(timer);
    };
  }, []);

  /** 发送一次已选操作。渠道锁定和并发冲突给出对应提示，连接中断时由读状态确认结果。 */
  async function submit(action: UpdateAction, target: UpdateTarget = {}) {
    if (busy) return;
    const epoch = ++activity.current;
    setPending(true);
    setRequestError(null);
    setConfirm(null);
    try {
      const next = await submitVersionUpdate(action, target);
      if (alive.current && epoch === activity.current) setStatus(next);
    } catch (error) {
      if (alive.current && epoch === activity.current) {
        const response = error instanceof ApiError ? error : null;
        const type = (response?.body as { error?: { type?: string } } | null)?.error?.type;
        const fallback = type === "update_channel_locked" ? "channelLocked" : "unavailable";
        setRequestError(response?.status === 409 ? "conflict" : fallback);
      }
    } finally {
      if (epoch === activity.current) activity.current++;
      if (alive.current) setPending(false);
    }
  }

  /** 确认时仅发送原有版本参数。扩展提示来自执行器的预览，不能作为浏览器批准迁移的凭据。 */
  function confirmTarget() {
    if (!confirm) return;
    const { action, version } = confirm;
    void submit(action, confirm.action === "apply" ? { version, revision: confirm.revision } : { version });
  }

  return (
    <SettingsPanel id="version-updates-title" icon={Server} title={t("versionUpdates.title")}
      description={t("versionUpdates.description")}
      action={enabled && <Button type="button" variant="outline" disabled={busy || status.recovery_required}
        onClick={() => void submit("check")}>
        <RefreshCw aria-hidden className={stage === "checking" ? "size-4 motion-safe:animate-spin" : "size-4"} />
        {t("versionUpdates.check")}
      </Button>}>
        {!status && !requestError && <p role="status">{t("versionUpdates.loading")}</p>}
        {requestError && <p role="alert" className="text-sm text-destructive">{t("versionUpdates." + requestError)}</p>}
        {enabled === false && <p className="text-sm text-muted-foreground">{t("versionUpdates.disabled")}</p>}
        {enabled && (
          <UpdateDetails status={status} active={active} busy={busy}
            onChannel={(channel) => void submit("channel", { channel })} onConfirm={setConfirm} />
        )}
        <Dialog open={!!confirm} onOpenChange={(open) => { if (!open) setConfirm(null); }}>
          <DialogContent>
            <DialogTitle>{t(confirm?.action === "rollback" ? "versionUpdates.confirmRollback" : "versionUpdates.confirmApply", { version: confirm?.version ?? "" })}</DialogTitle>
            <DialogDescription>{t(confirm?.action === "apply" && confirm.expansion
              ? "versionUpdates.confirmExpand" : "versionUpdates.confirmDescription")}</DialogDescription>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setConfirm(null)}>{t("versionUpdates.cancel")}</Button>
              <Button disabled={busy || !confirm} type="button" onClick={confirmTarget}>{t("versionUpdates.confirm")}</Button>
            </div>
          </DialogContent>
        </Dialog>
    </SettingsPanel>
  );
}
