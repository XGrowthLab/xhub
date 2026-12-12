"use client";

import React, { useEffect, useRef, useState } from "react";
import { CheckCircle2, CircleMinus } from "lucide-react";
import { useT } from "@/i18n";
import { apiClient } from "../networking";
import { Button } from "@/components/ui/button";
import { endpointLabel, type EndpointDescriptor } from "../add_model/endpointCatalog";
import { strategyLabels } from "./allocationPolicy";

const sourceLabels: Record<string, string> = {
  draft: "pages.routeTemplates.preview.fromDraft",
  selected: "pages.routeTemplates.preview.fromSelected",
  builtin: "pages.routeTemplates.binding.platform",
  key: "pages.routeTemplates.scopeKey",
  team: "pages.routeTemplates.scopeTeam",
  organization: "pages.routeTemplates.scopeOrganization",
};
const ruleLabels: Record<string, string> = {
  "model-default": "pages.routeTemplates.preview.defaultRule",
  "routing-group": "pages.routeTemplates.editor.groups",
  "template-model": "pages.routeTemplates.editor.modelRules",
};
const exclusionLabels: Record<string, string> = {
  "deployment disabled": "pages.routeTemplates.preview.deploymentDisabled",
  "deployment is cooling down": "pages.routeTemplates.preview.deploymentCoolingDown",
  "deployment has no allocated traffic": "pages.routeTemplates.preview.noWeight",
};
/** 把网关已知的排除原因映射为界面词条。参数 reason 为后端诊断，未知诊断不回显上游英文或用户正文。 */
function exclusionKey(reason: string) {
  if (Object.hasOwn(exclusionLabels, reason)) return exclusionLabels[reason];
  if (reason.startsWith("endpoint ") && reason.endsWith(" is not enabled")) return "pages.routeTemplates.preview.endpointDisabled";
  if (reason.startsWith("upstream execution is incompatible with ")) return "pages.routeTemplates.preview.incompatible";
  if (reason.startsWith("web_search is not supported")) return "pages.routeTemplates.preview.noSearch";
  if (reason.startsWith("image detail cannot be expressed")) return "pages.routeTemplates.preview.noImageDetail";
  return "pages.routeTemplates.preview.unsupported";
}

const chatSamples = ["catalog", "stream", "tools"] as const;
const responseSamples = [...chatSamples, "search"] as const;
const samplesByEndpoint: Partial<Record<string, readonly Sample[]>> = {
  chat: chatSamples, messages: chatSamples, responses: responseSamples,
};
type Sample = (typeof responseSamples)[number];

/** 构造预览样例。参数为已选协议、公开模型或组名及能力，返回网关可解析的最小请求。
 * 仅对支持解析的入口展示样例，默认只检查目录声明；不读取历史、密钥或用户请求正文。 */
function previewSample(endpoint: string, model: string, sample: Sample) {
  if (sample === "catalog") return undefined;
  const parameters = { type: "object", properties: {} };
  const name = "lookup_status";
  const message = { role: "user", content: "Hello" };
  const base = { model, stream: sample === "stream" };
  if (endpoint === "responses") {
    const tools = sample === "search" ? [{ type: "web_search" }] : [{ type: "function", name, parameters }];
    return { ...base, input: message.content, ...(sample !== "stream" && { tools }) };
  }
  const tools = endpoint === "messages"
    ? [{ name, input_schema: parameters }]
    : [{ type: "function", function: { name, parameters } }];
  return { ...base, messages: [message], max_tokens: 64, ...(sample === "tools" && { tools }) };
}

const fallbackLabels = {
  fallbacks: "pages.routeTemplates.editor.general",
  context_window_fallbacks: "pages.routeTemplates.editor.context",
  content_policy_fallbacks: "pages.routeTemplates.editor.contentPolicy",
} as const;

/** 预览安全投影只接收部署和选路事实，不接收密钥或上游地址。 */
export type RoutePreviewResult = {
  source: string;
  rule_source: string;
  routing_strategy: string;
  initial_fallback_model?: string;
  fallback_policy?: Partial<Record<keyof typeof fallbackLabels, string[]>>;
  data: {
    deployment_id: string;
    connection: string;
    supplier: string;
    upstream_model: string;
    protocol: string;
    excluded_reason?: string;
    cooldown_bypassed?: boolean;
    weight?: number;
    target_share?: number;
  }[];
};

/**
 * RoutePreview 将草稿或密钥当前绑定交给后端做真实规则解析和候选筛选。
 * 参数为令牌、公开模型、路由组、模板身份或密钥 ID；返回首次出站候选、冷却和可见的回退顺序。
 * 模板编辑页和绑定弹窗调用。密钥模式不提交草稿或覆盖项；预览不保存、不调用供应商，任一输入改变时清除过期结果。
 */
export default function RoutePreview({
  accessToken,
  models,
  groups,
  body,
  templateId,
  organizationId,
  teamId,
  keyId,
}: {
  accessToken: string | null;
  models: string[];
  groups?: string[];
  body: Record<string, unknown> | null;
  templateId?: string;
  organizationId?: string;
  teamId?: string;
  keyId?: string;
}) {
  const t = useT();
  const activeRequest = useRef<AbortController | null>(null);
  const [entries, setEntries] = useState<EndpointDescriptor[]>([]);
  const [model, setModel] = useState("");
  const [endpoint, setEndpoint] = useState("chat");
  const [sample, setSample] = useState<Sample>("catalog");
  const samples = samplesByEndpoint[endpoint] ?? [];
  const [catalogFailed, setCatalogFailed] = useState(false);
  const [request, setRequest] = useState<{
    key: string;
    signal: AbortSignal;
    status: "pending" | "success" | "failed";
    result?: RoutePreviewResult;
  }>();
  const canPreviewModel = models.includes(model) || Boolean(groups?.includes(model));
  const ready = accessToken && (keyId || body);
  const canPreview = ready && canPreviewModel && entries.some((entry) => entry.id === endpoint);
  const requestKey = JSON.stringify([
    accessToken,
    body,
    model,
    endpoint,
    sample,
    keyId,
    templateId,
    organizationId,
    teamId,
    canPreviewModel,
  ]);
  const current = request?.key === requestKey && !request.signal.aborted ? request : undefined;
  const result = current?.result;
  const busy = current?.status === "pending";
  const runLabel = keyId ? "pages.routeTemplates.preview.runKey" : "pages.routeTemplates.preview.run";
  let error = "";
  if (catalogFailed) error = "endpointsError";
  if (current?.status === "failed") error = keyId ? "keyError" : "requestError";
  useEffect(() => {
    if (!accessToken) return;
    let canceled = false;
    apiClient
      .get<{ endpoint_types?: EndpointDescriptor[] }>("/public/endpoints")
      .then((data) => {
        if (canceled) return;
        setEntries(data.endpoint_types ?? []);
        setCatalogFailed(false);
      })
      .catch(() => {
        if (!canceled) setCatalogFailed(true);
      });
    return () => {
      canceled = true;
    };
  }, [accessToken]);
  useEffect(() => () => activeRequest.current?.abort(), [requestKey]);

  /** 发送一次当前输入的只读预览；无参数和返回值。新请求或输入变化取消旧请求，失败留在当前结果区域。 */
  const runPreview = () => {
    if (!canPreview) return;
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    const example = previewSample(endpoint, model, sample);
    const pending = { key: requestKey, signal: controller.signal };
    setRequest({ ...pending, status: "pending" });
    apiClient
      .post<RoutePreviewResult>("/route_template/preview", {
        accessToken: accessToken!,
        signal: pending.signal,
        body: {
          model_name: model,
          endpoint_id: endpoint,
          ...(example && { request: example }),
          ...(keyId ? { key_id: keyId } : {
            body,
            template_id: templateId,
            organization_id: organizationId,
            team_id: teamId,
          }),
        },
      })
      .then((data) => {
        if (!pending.signal.aborted) setRequest({ ...pending, status: "success", result: data });
      })
      .catch(() => {
        if (!pending.signal.aborted) setRequest({ ...pending, status: "failed" });
      });
  };
  return (
    <section aria-label={t("pages.routeTemplates.preview.region")} className="min-w-0 space-y-3 rounded-md border p-3">
      {!keyId && <p className="text-sm font-medium">{t("pages.routeTemplates.preview.title")}</p>}
      <p className="text-xs leading-relaxed text-muted-foreground">
        {t(keyId ? "pages.routeTemplates.preview.keyHint" : "pages.routeTemplates.preview.hint")}
      </p>
      <div className="grid min-w-0 grid-cols-1 gap-2">
        <label className="grid min-w-0 grid-cols-1 gap-1">
          {t("pages.routeTemplates.preview.model")}
          <select
            className="min-w-0 w-full rounded-md border bg-background p-2"
            aria-label={t("pages.routeTemplates.preview.model")}
            value={model}
            onChange={(e) => setModel(e.target.value)}
          >
            <option value="">{t("pages.routeTemplates.preview.selectModel")}</option>
            {models.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
            {groups
              ?.filter((name) => !models.includes(name))
              .map((name) => (
                <option key={name} value={name}>
                  {t("pages.routeTemplates.preview.previewGroup", { name })}
                </option>
              ))}
          </select>
        </label>
        <label className="grid min-w-0 grid-cols-1 gap-1">
          {t("pages.routeTemplates.preview.endpoint")}
          <select
            className="min-w-0 w-full rounded-md border bg-background p-2"
            aria-label={t("pages.routeTemplates.preview.endpoint")}
            value={endpoint}
            onChange={(e) => {
              setEndpoint(e.target.value);
              setSample("catalog");
            }}
          >
            {entries.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {endpointLabel(entry)}
              </option>
            ))}
          </select>
        </label>
        {samples.length > 0 && (
          <label className="grid min-w-0 grid-cols-1 gap-1">
            {t("pages.routeTemplates.preview.sample")}
            <select
              className="min-w-0 w-full rounded-md border bg-background p-2"
              aria-label={t("pages.routeTemplates.preview.sample")}
              value={sample}
              onChange={(e) => setSample(e.target.value as Sample)}
            >
              {samples.map((id) => (
                <option key={id} value={id}>
                  {t(`pages.routeTemplates.preview.samples.${id}`)}
                </option>
              ))}
            </select>
          </label>
        )}
        <Button type="button" variant="outline" disabled={busy || !canPreview} onClick={runPreview}>
          {t(busy ? "pages.routeTemplates.preview.busy" : runLabel)}
        </Button>
      </div>
      {error && <p role="alert">{t(`pages.routeTemplates.preview.${error}`)}</p>}
      {result && (
        <div className="space-y-3 wrap-anywhere" aria-live="polite">
          <p className="rounded-md bg-muted/60 px-3 py-2 text-sm leading-relaxed">
            {t("pages.routeTemplates.preview.summary", {
              source: t(sourceLabels[result.source] ?? result.source),
              rule: t(ruleLabels[result.rule_source] ?? result.rule_source),
              strategy: t(strategyLabels[result.routing_strategy] ?? result.routing_strategy),
            })}
          </p>
          {result.initial_fallback_model && (
            <p className="text-sm font-medium">
              {t("pages.routeTemplates.preview.initialFallback", { model: result.initial_fallback_model })}
            </p>
          )}
          {result.data.length === 0 && <p>{t("pages.routeTemplates.preview.empty")}</p>}
          <ul className="divide-y rounded-lg border bg-card">
            {result.data.map((row) => (
              <li key={row.deployment_id} className="space-y-1 p-3 text-sm">
                <p className="font-medium">
                  {[row.connection || row.supplier, row.upstream_model].filter(Boolean).join(" · ")}
                </p>
                {row.excluded_reason ? (
                  <p className="text-muted-foreground">
                    <CircleMinus className="mr-1 inline size-4" aria-hidden="true" />
                    {t("pages.routeTemplates.preview.excluded", {
                      reason: t(exclusionKey(row.excluded_reason)),
                    })}
                  </p>
                ) : (
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
                      <CheckCircle2 className="size-4" aria-hidden="true" />
                      {t(row.cooldown_bypassed ? "pages.routeTemplates.preview.cooldownBypassed" : "pages.routeTemplates.preview.candidate")}
                    </span>
                    {row.weight !== undefined && (
                      <span>{t("pages.routeTemplates.preview.weight", { value: row.weight })}</span>
                    )}
                    {row.target_share !== undefined && (
                      <span>
                        {t("pages.routeTemplates.preview.share", { value: (row.target_share * 100).toFixed(1) })}
                      </span>
                    )}
                  </p>
                )}
                <p className="text-xs text-muted-foreground">
                  {[row.protocol, row.deployment_id].filter(Boolean).join(" · ")}
                </p>
              </li>
            ))}
          </ul>
          {result.fallback_policy && (
            <section className="space-y-2 border-t pt-3" aria-label={t("pages.routeTemplates.preview.fallbackTitle")}>
              <h4 className="font-medium">{t("pages.routeTemplates.preview.fallbackTitle")}</h4>
              <p className="text-xs text-muted-foreground">
                {t(
                  groups?.includes(model)
                    ? "pages.routeTemplates.preview.groupFallbackHint"
                    : "pages.routeTemplates.preview.fallbackHint",
                )}
              </p>
              {Object.entries(fallbackLabels).map(([key, label]) => {
                const targets = result.fallback_policy?.[key as keyof typeof fallbackLabels];
                return targets?.length ? (
                  <div key={key} className="text-sm">
                    <span className="text-muted-foreground">{t(label)} · </span>
                    <span>{targets.join(" → ")}</span>
                  </div>
                ) : null;
              })}
              {!Object.values(result.fallback_policy).some((targets) => targets?.length) && (
                <p className="text-sm text-muted-foreground">{t("pages.routeTemplates.preview.fallbackNone")}</p>
              )}
            </section>
          )}
        </div>
      )}
    </section>
  );
}
