"use client";
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { apiClient } from "@/components/networking";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n";
import { pricingLabel } from "@/components/reconciliation/PricingReasons";
import type { PricingReference } from "@/components/reconciliation/pricingTypes";
import type { DeploymentPrice } from "./DeploymentPriceUpdates";

/** 纯参考对价输出；核验有效期独立于供应商真实生效区间，金额字符串由服务器精确计算。 */
export type OfficialComparison = {
  status: string;
  scope: string;
  model_version: string;
  profile_id?: string;
  reference?: PricingReference;
  review_expires_at?: string;
  pricing_rules_hash: string;
  reasons: string[];
  missing_dimensions: string[];
  differences: {
    dimension: string;
    input_range: [number, number];
    candidate_usd_per_million: string;
    reference_usd_per_million: string;
    difference_usd_per_million: string;
  }[];
};
/** 本地持久化阻断证据；origin区分人工锁定和自动检测，后续feed不可清除conflict。 */
export type OfficialReference = {
  status: string;
  revision?: string;
  origin?: string;
  model_version?: string;
  source_url?: string;
  checked_at?: string;
  review_expires_at?: string;
  reasons?: string[];
  comparison?: OfficialComparison;
};

/** 部署价格页展示官网参考差异并允许显式重新核验；仅写参考证据，不改价格，手动更新仍可明确选择当前Modelink报价。
 * 参数为版本化预览与管理员会话；失败保留当前结果，过期快照不能靠按钮刷新日期而重新认证。 */
export function DeploymentOfficialReference({
  row,
  accessToken,
}: {
  row: DeploymentPrice;
  accessToken: string | null;
}) {
  const t = useT();
  const cache = useQueryClient();
  const [busy, setBusy] = useState(false),
    [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState<{ version: string; reference_version: string; source: string } | null>(null);
  const [note, setNote] = useState("");
  const [checkedStatus, setCheckedStatus] = useState<string | null>(null);
  const manualConflict =
    row.official_reference?.status === "conflict" && row.official_reference?.origin !== "official_snapshot";
  const current = row.current_official_comparison,
    proposed = row.proposed_official_comparison;
  if (!proposed) return null;
  /** 提交显式重核意图，版本过期/存储错误由可见alert说明；成功重取价表与不可变历史。 */
  async function check() {
    setBusy(true);
    setFailed(false);
    setCheckedStatus(null);
    try {
      const result = await apiClient.post<{ status: string }>("/price/deployments/reference/check", {
        accessToken,
        body: { id: row.id, version: row.version, reference_version: row.official_reference?.revision },
      });
      setCheckedStatus(result?.status || "unknown");
      await Promise.all([
        cache.invalidateQueries({ queryKey: ["deploymentPrices"] }),
        cache.invalidateQueries({ queryKey: ["deploymentPriceHistory", accessToken, row.id] }),
      ]);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  /** 打开解除窗口时冻结价表及参考修订，清空上次已结束的编辑状态；并发更新不会静默替换本次决策依据。 */
  function openClear() {
    setFailed(false);
    setNote("");
    setConfirm({
      version: row.version,
      reference_version: row.official_reference?.revision || "",
      source: row.official_reference?.source_url || "",
    });
  }
  /** 冻结解除动作所见的证据修订，要求理由；旧修订409时保留理由与对话框，解除后仍等待显式重核。 */
  async function clearManual() {
    if (!confirm || !note.trim()) return;
    setBusy(true);
    setFailed(false);
    try {
      await apiClient.post("/price/deployments/reference", {
        accessToken,
        body: {
          id: row.id,
          version: confirm.version,
          reference_version: confirm.reference_version,
          status: "cleared",
          source_url: confirm.source,
          note: note.trim(),
        },
      });
      await Promise.all([
        cache.invalidateQueries({ queryKey: ["deploymentPrices"] }),
        cache.invalidateQueries({ queryKey: ["deploymentPriceHistory", accessToken, row.id] }),
      ]);
      setConfirm(null);
      setNote("");
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  /** 只翻译受支持状态，未来状态保留unknown，避免把旧UI不认识的结果误读为通过。 */
  function status(value: string) {
    return t("marketSync.official.status." + (["verified", "conflict", "expired"].includes(value) ? value : "unknown"));
  }
  /** 翻译已知规则原因并复用纯计费维度词典；未知后端原因保持可观察，不静默显示一致。 */
  function reasonLabel(reason: string) {
    if (reason.startsWith("unsupported_price_dimension:"))
      return t("reconciliation.pricing.unsupportedDimension", {
        dimension: pricingLabel(t, "dimensions", reason.split(":")[1]),
      });
    const key = "marketSync.official.reasons." + reason;
    const translated = t(key);
    return translated === key ? pricingLabel(t, "reasons", reason) : translated;
  }
  return (
    <div className="mt-3 space-y-2 text-xs">
      <p className="font-medium">{t("marketSync.official.candidateStatus", { status: status(proposed.status) })}</p>
      {current && <p>{t("marketSync.official.currentStatus", { status: status(current.status) })}</p>}
      {row.official_reference?.status === "conflict" && (
        <p className="text-destructive">{t("marketSync.official.stickyConflict")}</p>
      )}
      {row.official_reference?.origin === "manual" && (
        <div>
          <p className="font-medium">{t("marketSync.official.recordedReview")}</p>
          <ul>{row.official_reference.reasons?.map((reason, index) => <li key={index}>{reason}</li>)}</ul>
          {row.official_reference.source_url?.startsWith("https://") && (
            <a
              href={row.official_reference.source_url}
              target="_blank"
              rel="noopener noreferrer"
              className="text-primary underline"
            >
              {t("marketSync.official.recordedSource")}
            </a>
          )}
        </div>
      )}
      <p className="text-muted-foreground">{t("marketSync.official.boundary")}</p>
      {proposed.status === "expired" && (
        <div className="rounded-md border border-amber-400/40 p-3">
          <p className="font-medium">{t("marketSync.official.expiredHelpTitle")}</p>
          <p>{t("marketSync.official.expiredRecovery")}</p>
          <p>{t("marketSync.official.expiredManual")}</p>
        </div>
      )}
      <details>
        <summary className="cursor-pointer">{t("marketSync.official.details")}</summary>
        <div className="space-y-2 py-2">
          <p>{t("marketSync.official.model", { model: proposed.model_version })}</p>
          <p>
            {t("marketSync.official.checked", {
              date: proposed.reference?.checked_at || t("marketSync.official.unknown"),
            })}
          </p>
          <p>
            {t("marketSync.official.expires", { date: proposed.review_expires_at || t("marketSync.official.unknown") })}
          </p>
          <p>{t("marketSync.official.expiryBoundary")}</p>
          <ul>
            {proposed.reference?.source_urls
              .filter((url) => /^https:\/\//.test(url))
              .map((url, index) => (
                <li key={url}>
                  <a href={url} target="_blank" rel="noopener noreferrer" className="text-primary underline">
                    {t("marketSync.official.source", { index: index + 1 })}
                  </a>
                </li>
              ))}
          </ul>
          <ul>
            {proposed.reasons.map((reason) => (
              <li key={reason}>{reasonLabel(reason)}</li>
            ))}
          </ul>
          {!!proposed.missing_dimensions.length && (
            <p>
              {t("marketSync.official.missing", {
                dimensions: proposed.missing_dimensions.map((d) => pricingLabel(t, "dimensions", d)).join(" · "),
              })}
            </p>
          )}
          {(
            [
              ["current", current],
              ["candidate", proposed],
            ] as const
          ).map(([kind, value]) => {
            if (!value?.differences.length) return null;
            return (
              <div className="overflow-x-auto" key={kind}>
                <table className="w-full text-left">
                  <caption className="text-left font-semibold">{t("marketSync.official.table." + kind)}</caption>
                  <thead>
                    <tr>
                      {["dimension", "range", "quoted", "reference", "difference"].map((k) => (
                        <th key={k} className="border-b p-1">
                          {t("marketSync.official.columns." + k)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {value.differences.map((d, index) => (
                      <tr key={index}>
                        <td className="border-b p-1">{pricingLabel(t, "dimensions", d.dimension)}</td>
                        <td className="border-b p-1">
                          {d.input_range[0]} &lt; n ≤ {d.input_range[1]}
                        </td>
                        <td className="border-b p-1">{d.candidate_usd_per_million}</td>
                        <td className="border-b p-1">{d.reference_usd_per_million}</td>
                        <td className="border-b p-1">{d.difference_usd_per_million}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          })}
        </div>
      </details>
      {row.official_reference?.origin === "manual" && row.official_reference.status !== "conflict" && (
        <p>{t("marketSync.official.awaitingRecheck")}</p>
      )}
      {manualConflict ? (
        <Button size="sm" variant="outline" disabled={busy} onClick={openClear}>
          {t("marketSync.official.clear")}
        </Button>
      ) : (
        <Button size="sm" variant="outline" disabled={busy} onClick={check}>
          {t(busy ? "marketSync.applying" : "marketSync.official.check")}
        </Button>
      )}
      <Dialog
        open={!!confirm}
        onOpenChange={(open) => {
          if (!open && !busy) setConfirm(null);
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("marketSync.official.clearTitle", { name: row.name })}</DialogTitle>
            <DialogDescription>{t("marketSync.official.clearHelp")}</DialogDescription>
          </DialogHeader>
          <label className="space-y-2">
            <span>{t("marketSync.official.clearReason")}</span>
            <textarea
              className="w-full rounded border p-2"
              maxLength={2000}
              value={note}
              onChange={(event) => setNote(event.target.value)}
              disabled={busy}
            />
          </label>
          {failed && <p role="alert">{t("marketSync.official.clearFailed")}</p>}
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setConfirm(null)}>
              {t("marketSync.cancel")}
            </Button>
            <Button disabled={busy || !note.trim()} onClick={clearManual}>
              {t("marketSync.official.clearConfirm")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {checkedStatus && <p role="status">{t("marketSync.official.checkResult", { status: status(checkedStatus) })}</p>}
      {failed && !confirm && <p role="alert">{t("marketSync.official.failed")}</p>}
    </div>
  );
}
