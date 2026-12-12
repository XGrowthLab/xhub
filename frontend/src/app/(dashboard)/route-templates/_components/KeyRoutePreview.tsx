"use client";

import { useId, useState } from "react";
import { ArrowUpRight, ScrollText } from "lucide-react";
import type { RouteTemplate } from "@/components/networking";
import RoutePreview from "@/components/route_templates/RoutePreview";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { useT } from "@/i18n";
import { uiHref } from "@/utils/uiHref";
import useRouteTemplateCatalog from "./useRouteTemplateCatalog";

const callHeader = "x-litellm-call-id";

type Props = {
  accessToken: string;
  keyId: string;
  effectiveTemplate?: RouteTemplate;
};

/** 从已授权且实际生效的模板读取组别名，供密钥预览选择。缺失、异常或重复项不会成为可提交对象。 */
function groupNames(template?: RouteTemplate) {
  const groups = template?.body.routing_groups;
  if (!Array.isArray(groups)) return [];
  const names = groups.flatMap((item) =>
    typeof item?.group_name === "string" && item.group_name.trim() ? [item.group_name] : [],
  );
  return [...new Set<string>(names)];
}

/** 在绑定弹窗中核对密钥。传入会话、密钥 ID 和可见的生效模板，返回只读预览及按请求 ID 核对日志的入口。
 * 仅在展开后挂载，切换目标会卸载。日志另开页面并由日志接口重新授权，不预取任何请求正文。 */
export default function KeyRoutePreview({ accessToken, keyId, effectiveTemplate }: Props) {
  const t = useT();
  const catalog = useRouteTemplateCatalog(accessToken, true);
  const [callID, setCallID] = useState("");
  const inputID = useId();
  // 网关的调用编号是 32 位十六进制。误粘贴的虚拟密钥、完整响应头等绝不能进入 URL。
  const valid = /^[a-f0-9]{32}$/i.test(callID);
  const invalid = Boolean(callID && !valid);
  if (catalog.isError) {
    return (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-destructive">
        {t("pages.routeTemplates.editor.catalogFailed")}
        <Button type="button" size="sm" variant="outline" onClick={() => void catalog.refetch()}>
          {t("pages.routeTemplates.reload")}
        </Button>
      </div>
    );
  }
  if (!catalog.data) return <p role="status">{t("pages.routeTemplates.editor.catalogLoading")}</p>;

  const models = [...new Set(catalog.data.map((deployment) => deployment.model_name))];
  const groups = groupNames(effectiveTemplate);
  return (
    <div className="min-w-0 space-y-3 text-sm">
      {models.length || groups.length ? (
        <RoutePreview accessToken={accessToken} keyId={keyId} models={models} groups={groups} body={null} />
      ) : (
        <p role="status">{t("pages.routeTemplates.preview.noModels")}</p>
      )}
      <div className="space-y-2 rounded-md border bg-muted/20 p-3">
        <label className="flex items-center gap-2 font-medium" htmlFor={inputID}>
          <ScrollText aria-hidden="true" className="size-4 text-muted-foreground" />
          {t("pages.routeTemplates.preview.callID")}
        </label>
        <p id={inputID + "-hint"} className="text-xs leading-relaxed text-muted-foreground">
          {t("pages.routeTemplates.preview.logHint", { header: callHeader })}
        </p>
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Input
            id={inputID}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={invalid}
            aria-describedby={inputID + (invalid ? "-error" : "-hint")}
            className="min-w-0 flex-[1_1_14rem] font-mono text-xs"
            placeholder={callHeader}
            value={callID}
            onChange={(event) => setCallID(event.target.value.trim())}
          />
          {valid ? (
            <a
              href={uiHref("logs?log_id=" + callID)}
              className={buttonVariants({ variant: "outline", size: "sm" })}
              target="_blank"
              rel="noopener noreferrer"
            >
              {t("pages.routeTemplates.preview.openLog")}
              <ArrowUpRight aria-hidden="true" />
            </a>
          ) : (
            <Button type="button" variant="outline" size="sm" disabled>
              {t("pages.routeTemplates.preview.openLog")}
              <ArrowUpRight aria-hidden="true" />
            </Button>
          )}
        </div>
        {invalid && (
          <p role="alert" id={inputID + "-error"} className="text-xs text-destructive">
            {t("pages.routeTemplates.preview.invalidCallID")}
          </p>
        )}
      </div>
    </div>
  );
}
