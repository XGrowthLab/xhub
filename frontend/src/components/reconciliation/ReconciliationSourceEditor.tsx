"use client";
import { useId, useRef, type Dispatch, type ReactNode, type SetStateAction } from "react";
import { useT } from "@/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { ReconciliationSelect } from "./ReconciliationControls";
import type { Source } from "./types";

/** 数据源编辑草稿；秘密只保留于本次表单，成功保存或关闭后由父组件清空。 */
export interface SourceDraft {
  name: string;
  platform: Source["platform"];
  base_url: string;
  account_id: string;
  keys: string;
  supplier_ids: string[];
  timezone: string;
  credential: string;
  refresh_token: string;
  usage_contract: string;
}

/** 为表单控件关联短标签与独立帮助说明；参数为已翻译文字和控件渲染函数，返回统一字段。
 * 编辑器内使用，帮助不并入控件名称，便于键盘、读屏和测试稳定定位；不保存字段值。 */
function SourceField({
  label,
  help,
  children,
  wide = false,
}: {
  label: string;
  help?: ReactNode;
  wide?: boolean;
  children: (attributes: { id: string; "aria-describedby"?: string }) => ReactNode;
}) {
  const id = useId();
  return (
    <div className={wide ? "space-y-1.5 md:col-span-2" : "space-y-1.5"}>
      <label htmlFor={id} className="block font-medium">
        {label}
      </label>
      {children({ id, "aria-describedby": help ? id + "-help" : undefined })}
      {help && (
        <div id={id + "-help"} className="text-xs leading-relaxed text-muted-foreground">
          {help}
        </div>
      )}
    </div>
  );
}

/** 按连接、核对范围和高级选项编辑来源；参数含公开原来源、受控草稿及父页保存/关闭回调，返回对话框。
 * 不自动发现身份、选择供应商或切换解析规则；变更平台清空不兼容的授权草稿，已有秘密不回填。
 * 原地址、平台、账号一致时才提示可留空保留凭据，高级折叠不删除用户已有值。 */
export default function ReconciliationSourceEditor({
  open,
  editing,
  source,
  busy,
  error,
  form,
  setForm,
  suppliers,
  onSave,
  onClose,
}: {
  open: boolean;
  editing: string;
  source?: Source;
  busy: boolean;
  error: string;
  form: SourceDraft;
  setForm: Dispatch<SetStateAction<SourceDraft>>;
  suppliers: { id: string; credential_name: string }[];
  onSave: () => void;
  onClose: () => void;
}) {
  const t = useT();
  const scopeID = useId();
  const advanced = useRef<HTMLDetailsElement>(null);
  const sameIdentity =
    source?.platform === form.platform && source?.base_url === form.base_url && source?.account_id === form.account_id;
  let credentialHelp = "optionalCredential";
  if (source?.has_credential) credentialHelp = sameIdentity ? "keepCredential" : "replaceCredential";
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy && !next) onClose();
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{t(editing ? "reconciliation.workspace.editSource" : "reconciliation.addSource")}</DialogTitle>
          <DialogDescription>{t("reconciliation.onboarding.description")}</DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {t(`reconciliation.errors.${error}`)}
          </p>
        )}
        <form
          className="space-y-5 text-sm"
          onSubmit={(event) => {
            event.preventDefault();
            onSave();
          }}
        >
          <fieldset className="space-y-3">
            <legend className="mb-3 font-semibold">{t("reconciliation.onboarding.connection")}</legend>
            <div className="grid gap-4 md:grid-cols-2">
              <SourceField label={t("reconciliation.name")}>
                {(attributes) => (
                  <Input
                    {...attributes}
                    required
                    value={form.name}
                    onChange={(event) => setForm({ ...form, name: event.target.value })}
                  />
                )}
              </SourceField>
              <SourceField label={t("reconciliation.platform")}>
                {(attributes) => (
                  <ReconciliationSelect
                    {...attributes}
                    value={form.platform}
                    onChange={(event) =>
                      setForm((previous) => ({
                        ...previous,
                        platform: event.target.value as Source["platform"],
                        usage_contract: "unknown",
                        credential: "",
                        refresh_token: "",
                      }))
                    }
                  >
                    <option value="newapi">NewAPI</option>
                    <option value="sub2api">Sub2API</option>
                  </ReconciliationSelect>
                )}
              </SourceField>
              <SourceField label={t("reconciliation.baseUrl")}>
                {(attributes) => (
                  <Input
                    {...attributes}
                    type="url"
                    value={form.base_url}
                    onChange={(event) => setForm({ ...form, base_url: event.target.value })}
                  />
                )}
              </SourceField>
              <SourceField label={t("reconciliation.account")} help={t("reconciliation.onboarding.accountHelp")}>
                {(attributes) => (
                  <Input
                    {...attributes}
                    required
                    value={form.account_id}
                    onChange={(event) => setForm({ ...form, account_id: event.target.value })}
                  />
                )}
              </SourceField>
              <SourceField
                wide
                label={t("reconciliation.credential")}
                help={
                  <>
                    <p>{t(form.platform === "newapi" ? "reconciliation.newapiAuth" : "reconciliation.sub2apiAuth")}</p>
                    <p>{t(`reconciliation.onboarding.${credentialHelp}`)}</p>
                  </>
                }
              >
                {(attributes) => (
                  <Input
                    {...attributes}
                    type="password"
                    autoComplete="new-password"
                    value={form.credential}
                    onChange={(event) => setForm({ ...form, credential: event.target.value })}
                  />
                )}
              </SourceField>
            </div>
          </fieldset>
          <fieldset className="space-y-3 border-t pt-4">
            <legend className="px-1 font-semibold">{t("reconciliation.onboarding.scope")}</legend>
            <SourceField
              label={t("reconciliation.keys")}
              help={
                <>
                  <p>
                    {t(
                      form.platform === "newapi"
                        ? "reconciliation.onboarding.newapiKeys"
                        : "reconciliation.onboarding.sub2apiKeys",
                    )}
                  </p>
                  <p className="font-medium text-foreground">{t("reconciliation.onboarding.keysBlank")}</p>
                </>
              }
            >
              {(attributes) => (
                <Input
                  {...attributes}
                  value={form.keys}
                  onChange={(event) => setForm({ ...form, keys: event.target.value })}
                />
              )}
            </SourceField>
            <fieldset aria-describedby={scopeID} className="space-y-2">
              <legend className="mb-1.5 font-medium">{t("reconciliation.suppliers")}</legend>
              <p id={scopeID} className="text-xs leading-relaxed text-muted-foreground">
                {t("reconciliation.scopeHelp")}
              </p>
              <div className="grid max-h-40 gap-2 overflow-y-auto rounded-lg border p-3 sm:grid-cols-2">
                {suppliers.map((supplier) => (
                  <label key={supplier.id} className="flex min-w-0 items-center gap-2">
                    <input
                      type="checkbox"
                      className="size-4 shrink-0 rounded border-input accent-primary"
                      checked={form.supplier_ids.includes(supplier.id)}
                      onChange={(event) =>
                        setForm({
                          ...form,
                          supplier_ids: event.target.checked
                            ? [...form.supplier_ids, supplier.id]
                            : form.supplier_ids.filter((id) => id !== supplier.id),
                        })
                      }
                    />
                    <span className="break-all">{supplier.credential_name}</span>
                  </label>
                ))}
                {!suppliers.length && (
                  <p className="text-muted-foreground sm:col-span-2">{t("reconciliation.onboarding.noSuppliers")}</p>
                )}
              </div>
            </fieldset>
          </fieldset>
          <details ref={advanced} className="rounded-lg border p-3">
            <summary className="cursor-pointer font-medium">{t("reconciliation.workspace.advanced")}</summary>
            <div className="mt-4 grid gap-4 md:grid-cols-2">
              <SourceField label={t("reconciliation.timezone")}>
                {(attributes) => (
                  <Input
                    {...attributes}
                    required
                    value={form.timezone}
                    onInvalid={() => {
                      // 原生表单验证发生在提交前，先展开隐藏字段供浏览器聚焦；不替换用户的空值或非法时区。
                      if (advanced.current) advanced.current.open = true;
                    }}
                    onChange={(event) => setForm({ ...form, timezone: event.target.value })}
                  />
                )}
              </SourceField>
              <SourceField label={t("reconciliation.contract")} help={t("reconciliation.contractHelp")}>
                {(attributes) => (
                  <ReconciliationSelect
                    {...attributes}
                    value={form.usage_contract}
                    onChange={(event) => setForm({ ...form, usage_contract: event.target.value })}
                  >
                    <option value="unknown">{t("reconciliation.contractUnknown")}</option>
                    <option value={form.platform === "newapi" ? "newapi_04dfcbb7" : "sub2api_f53641e5"}>
                      {t("reconciliation.contractVerified", {
                        platform: form.platform === "newapi" ? "NewAPI" : "Sub2API",
                        revision: form.platform === "newapi" ? "04dfcbb7" : "f53641e5",
                      })}
                    </option>
                  </ReconciliationSelect>
                )}
              </SourceField>
              {form.platform === "sub2api" && (
                <SourceField wide label={t("reconciliation.refreshToken")} help={t("reconciliation.refreshHelp")}>
                  {(attributes) => (
                    <Input
                      {...attributes}
                      type="password"
                      autoComplete="new-password"
                      value={form.refresh_token}
                      onChange={(event) => setForm({ ...form, refresh_token: event.target.value })}
                    />
                  )}
                </SourceField>
              )}
            </div>
          </details>
          <div className="flex justify-end gap-2 border-t pt-4">
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              {t("reconciliation.cancel")}
            </Button>
            <Button type="submit" disabled={busy}>
              {t("reconciliation.save")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
