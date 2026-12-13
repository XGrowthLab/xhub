"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowDownToLine, CircleAlert, CircleCheck, Database, RotateCcw, Server } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useT } from "@/i18n";
import { ApiError } from "@/lib/http/client";
import { submitVersionUpdate, versionUpdateStatus, type ImagePreparation, type UpdateAction, type UpdateChannel, type UpdateTarget, type VersionUpdateStatus } from "@/lib/http/versionUpdates";

const activeStages = new Set(["checking", "pulling", "switching", "recovering"]);
const failures = new Set(["interrupted", "rolled_back", "recovery_required", "check_failed", "prepare_failed", "invalid_target"]);
const imageReasons = new Set<ImagePreparation["reason"]>([
  "registry_auth", "registry_missing", "registry_network", "pull_timeout",
  "disk_full", "docker_unavailable", "image_mismatch", "local_missing",
]);

type Confirmation = { action: "apply"; version: string; revision: string; expansion?: boolean } | { action: "rollback"; version: string };

/** 展示当前渠道的发布信息。存在发布基线时才显示数据库兼容判断，发布说明只按纯文本渲染。 */
function ReleasePreview({ candidate, hasBaseline }: {
  candidate: NonNullable<VersionUpdateStatus["candidate"]>;
  hasBaseline: boolean;
}) {
  const t = useT();
  const canApply = hasBaseline && candidate.compatible;
  return (
    <section aria-label={t("versionUpdates.target")} className="space-y-2 rounded-lg border p-4">
      <h4 className="flex flex-wrap items-center gap-2 font-medium">
        {t(hasBaseline ? "versionUpdates.available" : "versionUpdates.latestRelease", { version: candidate.version })}
        {candidate.prerelease && <span className="rounded-full bg-amber-100 px-2 py-1 text-xs text-amber-900">{t("versionUpdates.prerelease")}</span>}
      </h4>
      {(!hasBaseline || !candidate.compatible) && (
        <p id="version-update-block-reason" className="text-sm text-muted-foreground">
          {t(hasBaseline ? "versionUpdates.incompatible" : "versionUpdates.bootstrap")}
        </p>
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
      {candidate.notes && (
        <details>
          <summary className="cursor-pointer text-sm">{t("versionUpdates.notes")}</summary>
          <p className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap break-words text-sm">{candidate.notes}</p>
        </details>
      )}
    </section>
  );
}

/** 根据执行器发布的候选版本渲染更新按钮。阻止不可升级的组合，点击时将预览信息交给父组件确认。 */
function ApplyUpdate({ candidate, hasBaseline, blocked, onConfirm }: {
  candidate: NonNullable<VersionUpdateStatus["candidate"]>;
  hasBaseline: boolean;
  blocked: boolean;
  onConfirm: (target: Confirmation) => void;
}) {
  const t = useT();
  const canApply = hasBaseline && candidate.compatible;
  const expansionNote = candidate.database_expansion ? "version-update-expansion" : undefined;
  const target: Confirmation = {
    action: "apply", version: candidate.version, revision: candidate.revision, expansion: candidate.database_expansion,
  };
  return (
    <Button type="button" disabled={blocked || !canApply}
      aria-describedby={canApply ? expansionNote : "version-update-block-reason"}
      onClick={() => onConfirm(target)}>
      <ArrowDownToLine aria-hidden className="size-4" />{t("versionUpdates.apply")}
    </Button>
  );
}

/** 用已检查的运行信息显示发布标签或构建短提交。缺少基线时不推断版本，保留完整提交号供核对。 */
function InstalledVersion({ current, current_build: build }: Pick<VersionUpdateStatus, "current" | "current_build">) {
  const t = useT();
  const fallback = build
    ? t(build.main ? "versionUpdates.mainBuild" : "versionUpdates.commitBuild", { revision: build.revision.slice(0, 7) })
    : t("versionUpdates.unknown");
  return <dd className="font-medium" title={build?.revision}>{current ?? fallback}</dd>;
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
function UpdateDetails({ status, active, busy, onCheck, onChannel, onConfirm }: {
  status: VersionUpdateStatus;
  active: boolean;
  busy: boolean;
  onCheck: () => void;
  onChannel: (channel: UpdateChannel) => void;
  onConfirm: (target: Confirmation) => void;
}) {
  const t = useT();
  const { candidate, current, current_build: build, previous, stage } = status;
  const blocked = busy || status.recovery_required;
  const checkedCurrent = status.checked && !candidate && stage === "idle";
  return (
    <>
      <dl className="grid gap-3 rounded-lg border bg-muted/20 p-4 sm:grid-cols-3">
        <div><dt className="text-sm text-muted-foreground">{t("versionUpdates.current")}</dt><InstalledVersion current={current} current_build={build} /></div>
        <div><dt className="text-sm text-muted-foreground">{t("versionUpdates.channel")}</dt><dd className="font-medium">{t(status.channel === "beta" ? "versionUpdates.beta" : "versionUpdates.stable")}</dd></div>
        <div><dt className="text-sm text-muted-foreground">{t("versionUpdates.previous")}</dt><dd className="font-medium">{previous ?? t("versionUpdates.none")}</dd></div>
      </dl>
      {!current && !candidate && <p id="version-update-block-reason" role="status">{t("versionUpdates.bootstrap")}</p>}
      {active && <p role="status" className="font-medium">{t("versionUpdates.stage." + stage)}</p>}
      {stage === "succeeded" && <p role="status" className="flex items-center gap-2"><CircleCheck aria-hidden className="size-4" />{t("versionUpdates.success", { version: current ?? "" })}</p>}
      <UpdateFailureAlert status={status} />
      {Boolean(checkedCurrent) && <p role="status">{t("versionUpdates.currentRelease")}</p>}
      {candidate && <ReleasePreview candidate={candidate} hasBaseline={Boolean(current)} />}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={blocked} onClick={onCheck}>
          {t("versionUpdates.check")}
        </Button>
        {status.channel_switch_enabled && <Button type="button" variant="outline" disabled={blocked}
          onClick={() => onChannel(status.channel === "beta" ? "stable" : "beta")}>
          {t(status.channel === "beta" ? "versionUpdates.switchToStable" : "versionUpdates.switchToBeta")}
        </Button>}
        {candidate && <ApplyUpdate candidate={candidate} hasBaseline={Boolean(current)} blocked={Boolean(blocked)} onConfirm={onConfirm} />}
        {previous && <Button type="button" variant="outline" disabled={blocked || !current}
          onClick={() => onConfirm({ action: "rollback", version: previous })}>
          <RotateCcw aria-hidden className="size-4" />{t("versionUpdates.rollback")}
        </Button>}
      </div>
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
  const active = !!stage && activeStages.has(stage);
  const busy = pending || active;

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
    <Card aria-labelledby="version-updates-title">
      <CardHeader>
        <div className="flex items-center gap-2">
          <Server aria-hidden className="size-5 text-muted-foreground" />
          <CardTitle><h3 id="version-updates-title">{t("versionUpdates.title")}</h3></CardTitle>
        </div>
        <CardDescription>{t("versionUpdates.description")}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {!status && !requestError && <p role="status">{t("versionUpdates.loading")}</p>}
        {requestError && <p role="alert" className="text-sm text-destructive">{t("versionUpdates." + requestError)}</p>}
        {status && !status.enabled && <p className="text-sm text-muted-foreground">{t("versionUpdates.disabled")}</p>}
        {status?.enabled && (
          <UpdateDetails status={status} active={active} busy={busy} onCheck={() => void submit("check")}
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
      </CardContent>
    </Card>
  );
}
