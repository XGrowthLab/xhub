"use client";

import React, { useEffect, useId, useState } from "react";
import { Split, Waypoints, ListRestart, Settings2, FileJson2 } from "lucide-react";
import { useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

import { TemplateGroups, TemplateFallbacks } from "./TemplateRoutingSections";
import RoutePreview from "./RoutePreview";
import ModelRoutingFields from "./ModelRoutingFields";
import {
  bodyFromForm,
  formFromBody,
  parseDocument,
  prettyDocument,
  type SplitDeployment,
  type TemplateFormState,
} from "./templateForm";

// 入口的名称沿用现有术语，第二行说明管理员要完成的操作。JSON 始终可进入，便于修复错误草稿。
const sections = [
  { id: "basic", label: "editor.balance", hint: "splitScenario", icon: Split },
  { id: "fallbacks", label: "editor.fallbacks", hint: "fallbackScenario", icon: ListRestart },
  { id: "groups", label: "editor.groups", hint: "groupScenario", icon: Waypoints },
  { id: "advanced", label: "editor.advanced", hint: "advancedScenario", icon: Settings2 },
  { id: "json", label: "jsonTab", hint: "jsonScenario", icon: FileJson2 },
] as const;
const policyFields = [
  { key: "max_attempts", label: "retries", error: "positiveInteger", step: 1, min: 1 },
  { key: "timeout_seconds", label: "timeout", error: "positiveSeconds", step: "any", min: 0 },
  { key: "failure_threshold", label: "allowedFails", error: "nonnegativeInteger", step: 1, min: 0 },
  { key: "cooldown_seconds", label: "cooldown", error: "nonnegativeSeconds", step: "any", min: 0 },
] as const;

/** TemplateEditor 按分流、备用模型、共用调用名、高级策略与 JSON 展示模板，供模板库创建和编辑调用。
 * 参数包含名称、草稿、部署目录、令牌、模板作用域及更新回调；返回业务表单、双向同步 JSON 和只读预览。
 * 父级拥有草稿；非法 JSON 或字段禁止预览，避免使用上一份合法草稿；组与回退仅随完整模板提交。 */
const TemplateEditor: React.FC<{
  name: string;
  form: TemplateFormState;
  deployments: SplitDeployment[];
  accessToken: string | null;
  templateId?: string;
  organizationId?: string;
  teamId?: string;
  onName: (name: string) => void;
  onChange: (form: TemplateFormState) => void;
  onJsonValid: (valid: boolean) => void;
}> = ({ name, form, deployments, accessToken, templateId, organizationId, teamId, onName, onChange, onJsonValid }) => {
  const t = useT();
  const [jsonOverride, setJsonOverride] = useState<string | null>(null);
  const [jsonError, setJsonError] = useState("");
  const [activeTab, setActiveTab] = useState("basic");
  const fieldPrefix = useId();
  /** patch 合并表单局部修改；参数为变更字段，无返回值，清除 JSON 覆盖并通知父级更新草稿。 */
  const patch = (next: Partial<TemplateFormState>) => {
    setJsonOverride(null);
    setJsonError("");
    onChange({ ...form, ...next });
  };
  const written = bodyFromForm(form);
  const invalidPolicy = written.ok ? undefined : policyFields.find(({ key }) => key === written.field);
  useEffect(() => {
    onJsonValid(written.ok && !jsonError);
  }, [written.ok, jsonError, onJsonValid]);
  const generatedJson = written.ok ? prettyDocument(written.body) : "";
  const jsonText = jsonOverride ?? generatedJson;

  /** editJson 校验输入正文；参数为 JSON 文本，无返回值，合法时同步表单，失败时保留文本并阻止保存。 */
  const editJson = (text: string) => {
    setJsonOverride(text);
    const parsed = parseDocument(text);
    if (!parsed.ok) {
      setJsonError("pages.routeTemplates.jsonInvalid");
      onJsonValid(false);
      return;
    }
    setJsonError("");
    onChange(formFromBody(parsed.body));
  };

  /** uploadJson 读取用户选择的文件；参数允许未选择，无返回值，读取失败显示错误且不覆盖当前草稿。 */
  const uploadJson = (file: File | undefined) => {
    if (!file) return;
    void file
      .text()
      .then((text) => editJson(text))
      .catch(() => {
        setJsonError("pages.routeTemplates.editor.fileReadError");
        onJsonValid(false);
      });
  };

  /** downloadJson 导出当前文本；无参数和返回值，使用模板名命名文件并释放临时对象 URL。 */
  const downloadJson = () => {
    const blob = new Blob([jsonText], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${name.trim() || "router-settings"}.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-4">
      <label className="block max-w-xl space-y-1">
        <span className="text-sm font-medium text-foreground">{t("pages.routeTemplates.name")}</span>
        <Input
          aria-label={t("pages.routeTemplates.name")}
          value={name}
          placeholder={t("pages.routeTemplates.namePlaceholder")}
          required
          autoFocus
          onChange={(event) => onName(event.target.value)}
        />
      </label>

      <div className="min-w-0">
        <Tabs orientation="horizontal" value={activeTab} onValueChange={setActiveTab} className="@container min-w-0">
          <TabsList
            aria-label={t("pages.routeTemplates.editor.tabs")}
            className="grid w-full grid-cols-1 @min-[13rem]:grid-cols-2 @min-[45rem]:grid-cols-5 gap-1.5 bg-transparent p-0 group-data-horizontal/tabs:h-auto"
          >
            {sections.map(({ id, label, hint, icon: Icon }) => (
              <TabsTrigger
                key={id}
                value={id}
                disabled={id !== "json" && !!jsonError}
                aria-label={t(`pages.routeTemplates.${label}`)}
                aria-description={t(`pages.routeTemplates.editor.${hint}`)}
                className="h-full min-w-0 flex-col items-start justify-start gap-0.5 rounded-lg border-border px-2 py-2 text-left whitespace-normal wrap-anywhere last:col-span-full last:flex-row last:items-center last:gap-2 @min-[23rem]:px-3 @min-[45rem]:last:col-span-1 @min-[45rem]:last:flex-col @min-[45rem]:last:items-start @min-[45rem]:last:gap-0.5 data-active:border-primary/45 data-active:bg-primary/5 data-active:text-primary"
              >
                <span className="flex items-center gap-2 text-xs @min-[23rem]:text-sm">
                  <Icon aria-hidden className="hidden size-4 @min-[23rem]:block" />
                  {t(`pages.routeTemplates.${label}`)}
                </span>
                <span className="text-xs font-normal leading-5 text-muted-foreground">
                  {t(`pages.routeTemplates.editor.${hint}`)}
                </span>
              </TabsTrigger>
            ))}
          </TabsList>

          <div className="min-w-0">
            <TabsContent value="basic" className="space-y-4 pt-4">
              <ModelRoutingFields
                rules={form.model_routes}
                deployments={deployments}
                onChange={(model_routes) => patch({ model_routes })}
              />
            </TabsContent>
            <TabsContent value="advanced" className="space-y-4 pt-4">
              <div>
                <h3 className="font-semibold">{t("pages.routeTemplates.editor.reliability")}</h3>
                <p className="mt-2 text-sm text-muted-foreground">{t("pages.routeTemplates.editor.retryHint")}</p>
              </div>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={form.inherit_system}
                  onChange={(e) => patch({ inherit_system: e.target.checked })}
                />
                {t("runtimeSettings.inherit")}
              </label>
              <p className="text-sm text-muted-foreground">{t("runtimeSettings.templateHint")}</p>
              {!form.inherit_system && (
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  {policyFields.map(({ key, label, error, min, step }) => {
                    const invalid = invalidPolicy?.key === key;
                    const id = `${fieldPrefix}-${key}`;
                    return (
                      <div key={key} className="min-w-0 space-y-1.5">
                        <label htmlFor={id} className="text-sm font-medium">
                          {t(`pages.routeTemplates.${label}`)}
                        </label>
                        <Input
                          id={id}
                          type="number"
                          min={min}
                          step={step}
                          inputMode={step === 1 ? "numeric" : "decimal"}
                          value={form[key]}
                          aria-invalid={invalid}
                          aria-describedby={invalid ? `${id}-error ${id}-hint` : `${id}-hint`}
                          onChange={(event) => patch({ [key]: event.target.value })}
                        />
                        {invalid && (
                          <p id={`${id}-error`} role="alert" className="text-sm text-destructive">
                            {t(`pages.routeTemplates.editor.${error}`)}
                          </p>
                        )}
                        <p id={`${id}-hint`} className="text-xs leading-5 text-muted-foreground">
                          {t(`pages.routeTemplates.${label}Hint`)}
                        </p>
                      </div>
                    );
                  })}
                </div>
              )}
            </TabsContent>
            <TabsContent value="groups" className="pt-4">
              <TemplateGroups form={form} deployments={deployments} onChange={patch} />
            </TabsContent>
            <TabsContent value="fallbacks" className="pt-4">
              <TemplateFallbacks form={form} deployments={deployments} onChange={patch} />
            </TabsContent>
            <TabsContent value="json" className="space-y-3 pt-4">
              <p className="text-xs text-muted-foreground">{t("pages.routeTemplates.editor.jsonHint")}</p>
              <textarea
                aria-label={t("pages.routeTemplates.jsonTab")}
                className="h-[clamp(14rem,46dvh,25rem)] w-full min-w-0 resize-y rounded-lg border bg-muted/25 p-3 font-mono text-xs leading-5"
                value={jsonText}
                spellCheck={false}
                onChange={(event) => editJson(event.target.value)}
              />
              {jsonError && (
                <p role="alert" className="text-xs text-destructive">
                  {t(jsonError)} · {t("pages.routeTemplates.jsonFixHint")}
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="outline" onClick={downloadJson}>
                  {t("pages.routeTemplates.downloadJson")}
                </Button>
                <label className="inline-flex cursor-pointer items-center">
                  <input
                    type="file"
                    accept="application/json,.json"
                    className="sr-only"
                    onChange={(event) => {
                      uploadJson(event.target.files?.[0]);
                      event.target.value = "";
                    }}
                  />
                  <span className="inline-flex h-8 items-center rounded-md border border-border px-3 text-sm">
                    {t("pages.routeTemplates.importJson")}
                  </span>
                </label>
              </div>
            </TabsContent>
          </div>
        </Tabs>
      </div>
      <RoutePreview
        accessToken={accessToken}
        models={[...new Set(deployments.map((deployment) => deployment.model_name))]}
        groups={form.routing_groups?.map((group) => group.group_name)}
        body={written.ok && !jsonError ? written.body : null}
        templateId={templateId}
        organizationId={organizationId}
        teamId={teamId}
      />
      {!written.ok && !jsonError && !(invalidPolicy && activeTab === "advanced") && (
        <p role="alert" className="text-sm text-destructive">
          {t("pages.routeTemplates.invalidField", {
            field: invalidPolicy
              ? t(`pages.routeTemplates.${invalidPolicy.label}`)
              : t("pages.routeTemplates.editor.modelRules"),
          })}
          {invalidPolicy && (
            <Button type="button" variant="link" onClick={() => setActiveTab("advanced")}>
              {t("pages.routeTemplates.editor.fixAdvanced")}
            </Button>
          )}
        </p>
      )}
    </div>
  );
};

export default TemplateEditor;
