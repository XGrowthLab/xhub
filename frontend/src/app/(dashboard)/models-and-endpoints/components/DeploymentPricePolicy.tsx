"use client";
import { useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiClient } from "@/components/networking";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useT } from "@/i18n";
import type { DeploymentPrice, DeploymentRate, DeploymentTier } from "./DeploymentPriceUpdates";

/** 后台保存的逐部署策略；未返回策略时兼容旧后端，默认保持人工确认。 */
export type PricePolicy = { mode: "manual" | "auto_modelink"; state?: string; last_run?: string; reference_status: string };
type Snapshot = { rates: DeploymentRate[] | null; tiers?: DeploymentTier[] };
type History = { id: string; action: string; at: string; detail: { before?: Snapshot | string; after?: Snapshot | string; base_model?: string } };
const knownStates = ["waiting_sync", "manual", "updated", "unchanged", "official_conflict", "official_unknown", "official_expired", "deployment_changed"];
const reasons = ["unmapped", "delisted", "config_model", "unsupported_pricing", "incomplete_pricing"];

/** 显示并管理一个部署的调价策略及不可变证据；accessToken 由管理页提供，row 是版本化预览。
 * 确认开启/关闭仅授权下一次来源同步；错误保留原策略。历史比较使用父组件提供的同一费率展示，避免丢失档位。
 */
export function DeploymentPricePolicy({ row, accessToken, renderComparison }: {
  row: DeploymentPrice; accessToken: string | null; renderComparison: (row: DeploymentPrice) => ReactNode;
}) {
  const t = useT(); const cache = useQueryClient();
  const [confirm, setConfirm] = useState(false); const [historyOpen, setHistoryOpen] = useState(false);
  const [busy, setBusy] = useState(false); const [failed, setFailed] = useState(false);
  const auto = row.policy?.mode === "auto_modelink";
  const state = row.policy?.state || "manual";
  let stateText = t("marketSync.policy.state.unknown");
  if (knownStates.includes(state)) stateText = t("marketSync.policy.state." + state);
  else if (reasons.includes(state)) stateText = t("marketSync.reason." + state);
  const history = useQuery<{ items: History[] }>({
    queryKey: ["deploymentPriceHistory", accessToken, row.id], enabled: historyOpen && !!accessToken,
    queryFn: () => apiClient.get("/price/deployments/history?deployment_id=" + encodeURIComponent(row.id), { accessToken }),
  });
  /** 提交当前预览版本与目标模式；成功后重取策略/历史，失败不隐藏确认窗口也不声称已生效。 */
  async function save() {
    setBusy(true); setFailed(false);
    try {
      await apiClient.post("/price/deployments/policy", { accessToken, body: { id: row.id, version: row.version, mode: auto ? "manual" : "auto_modelink" } });
      await Promise.all([cache.invalidateQueries({ queryKey: ["deploymentPrices"] }), cache.invalidateQueries({ queryKey: ["deploymentPriceHistory", accessToken, row.id] })]);
      setConfirm(false);
    } catch { setFailed(true); } finally { setBusy(false); }
  }
  return <div className="mt-3 space-y-2 text-xs">
    <p className="font-medium">{t("marketSync.policy.mode." + (auto ? "auto_modelink" : "manual"))}</p>
    {auto && <p>{stateText}</p>}
    {!row.proposed_official_comparison && <p className="text-muted-foreground">{t(row.policy?.reference_status === "conflict" ? "marketSync.policy.referenceConflict" : "marketSync.policy.referenceUnverified")}</p>}
    <div className="flex flex-wrap gap-2">
      <Button size="sm" variant="outline" disabled={busy || (!auto && !!row.reason)} onClick={() => { setFailed(false); setConfirm(true); }}>
        {t(auto ? "marketSync.policy.disable" : "marketSync.policy.enable")}
      </Button>
      <Button size="sm" variant="ghost" onClick={() => setHistoryOpen(true)}>{t("marketSync.policy.history")}</Button>
    </div>
    <Dialog open={confirm} disablePointerDismissal={busy} onOpenChange={(open) => { if (!busy) setConfirm(open); }}>
      <DialogContent>
        <DialogHeader><DialogTitle>{t("marketSync.policy.confirmTitle", { name: row.name })}</DialogTitle>
          <DialogDescription>{t(auto ? "marketSync.policy.disableHelp" : "marketSync.policy.enableHelp")}</DialogDescription></DialogHeader>
        {failed && <p role="alert">{t("marketSync.policy.failed")}</p>}
        <DialogFooter><Button variant="outline" disabled={busy} onClick={() => setConfirm(false)}>{t("marketSync.cancel")}</Button>
          <Button disabled={busy} onClick={save}>{t(busy ? "marketSync.applying" : "marketSync.policy.confirm")}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
    <Dialog open={historyOpen} onOpenChange={setHistoryOpen}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-4xl">
        <DialogHeader><DialogTitle>{t("marketSync.policy.historyTitle", { name: row.name })}</DialogTitle>
          <DialogDescription>{t("marketSync.policy.historyHelp")}</DialogDescription></DialogHeader>
        {history.isPending && <p>{t("marketSync.loading")}</p>}
        {history.isError && <p role="alert">{t("marketSync.policy.historyFailed")}</p>}
        {history.data?.items.length === 0 && <p>{t("marketSync.policy.historyEmpty")}</p>}
        <ol className="space-y-4">{history.data?.items.map((event) => <li key={event.id} className="space-y-2 border-b pb-4">
          <p className="font-medium">{t("marketSync.policy.event." + event.action)}</p><time dateTime={event.at}>{event.at}</time>
          {typeof event.detail.before === "string" && typeof event.detail.after === "string" && <p>
            {t("marketSync.policy.modeChange", { before: t("marketSync.policy.mode." + event.detail.before), after: t("marketSync.policy.mode." + event.detail.after) })}
          </p>}
          {typeof event.detail.before === "object" && typeof event.detail.after === "object" && renderComparison({ ...row,
            current: event.detail.before.rates, current_tiers: event.detail.before.tiers,
            proposed: event.detail.after.rates, proposed_tiers: event.detail.after.tiers, reason: "" })}
        </li>)}</ol>
      </DialogContent>
    </Dialog>
  </div>;
}
