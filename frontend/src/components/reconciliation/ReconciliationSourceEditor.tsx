"use client";
import type { Dispatch, SetStateAction } from "react";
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
/** 编辑来源连接和对应供应商；参数为草稿、公开供应商与保存/关闭回调，返回受控对话框。
 * 不自行读写网络，不回填密钥；技术字段契约收于高级设置，切换平台重置不兼容授权草稿。 */
export default function ReconciliationSourceEditor({
  open,
  editing,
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
  busy: boolean;
  error: string;
  form: SourceDraft;
  setForm: Dispatch<SetStateAction<SourceDraft>>;
  suppliers: { id: string; credential_name: string }[];
  onSave: () => void;
  onClose: () => void;
}) {
  const t = useT();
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
          <DialogDescription>{t("reconciliation.scopeHelp")}</DialogDescription>
        </DialogHeader>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {t(`reconciliation.errors.${error}`)}
          </p>
        )}
        <form
          className="grid gap-4 text-sm [&_label]:space-y-1.5 md:grid-cols-2"
          onSubmit={(event) => {
            event.preventDefault();
            onSave();
          }}
        >
          <label>
            {t("reconciliation.name")}
            <Input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </label>
          <label>
            {t("reconciliation.platform")}
            <ReconciliationSelect
              aria-label={t("reconciliation.platform")}
              value={form.platform}
              onChange={(e) =>
                setForm((previous) => ({
                  ...previous,
                  platform: e.target.value as Source["platform"],
                  usage_contract: "unknown",
                  refresh_token: "",
                }))
              }
            >
              <option value="newapi">NewAPI</option>
              <option value="sub2api">Sub2API</option>
            </ReconciliationSelect>
          </label>
          <label>
            {t("reconciliation.baseUrl")}
            <Input type="url" value={form.base_url} onChange={(e) => setForm({ ...form, base_url: e.target.value })} />
          </label>
          <label>
            {t("reconciliation.account")}
            <Input
              required
              value={form.account_id}
              onChange={(e) => setForm({ ...form, account_id: e.target.value })}
            />
          </label>
          <label>
            {t("reconciliation.keys")}
            <Input value={form.keys} onChange={(e) => setForm({ ...form, keys: e.target.value })} />
          </label>
          <label>
            {t("reconciliation.timezone")}
            <Input required value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })} />
          </label>
          <label className="md:col-span-2">
            {t("reconciliation.credential")}
            <Input
              type="password"
              autoComplete="new-password"
              value={form.credential}
              onChange={(e) => setForm({ ...form, credential: e.target.value })}
            />
            <span className="text-sm text-muted-foreground">
              {t(form.platform === "newapi" ? "reconciliation.newapiAuth" : "reconciliation.sub2apiAuth")}
            </span>
          </label>
          {form.platform === "sub2api" && (
            <label className="md:col-span-2">
              {t("reconciliation.refreshToken")}
              <Input
                type="password"
                autoComplete="new-password"
                value={form.refresh_token}
                onChange={(event) => setForm({ ...form, refresh_token: event.target.value })}
              />
              <span className="text-sm text-muted-foreground">{t("reconciliation.refreshHelp")}</span>
            </label>
          )}
          <details className="rounded-lg border p-3 md:col-span-2">
            <summary className="cursor-pointer font-medium">{t("reconciliation.workspace.advanced")}</summary>
            <div className="mt-3">
              {" "}
              <label className="md:col-span-2">
                {t("reconciliation.contract")}
                <ReconciliationSelect
                  aria-label={t("reconciliation.contract")}
                  value={form.usage_contract}
                  onChange={(event) => setForm({ ...form, usage_contract: event.target.value })}
                >
                  <option value="unknown">{t("reconciliation.contractUnknown")}</option>
                  <option value={form.platform === "newapi" ? "newapi_04dfcbb7" : "sub2api_f53641e5"}>
                    {t("reconciliation.contractVerified", {
                      revision: form.platform === "newapi" ? "04dfcbb7" : "f53641e5",
                    })}
                  </option>
                </ReconciliationSelect>
                <span className="text-sm text-muted-foreground">{t("reconciliation.contractHelp")}</span>
              </label>
            </div>
          </details>
          <fieldset className="md:col-span-2">
            <legend>{t("reconciliation.suppliers")}</legend>
            {suppliers.map((supplier) => (
              <label key={supplier.id} className="mr-4 inline-flex items-center gap-2 py-1">
                <input
                  type="checkbox"
                  className="size-4 rounded border-input accent-primary"
                  checked={form.supplier_ids.includes(supplier.id)}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      supplier_ids: e.target.checked
                        ? [...form.supplier_ids, supplier.id]
                        : form.supplier_ids.filter((id) => id !== supplier.id),
                    })
                  }
                />
                {supplier.credential_name}
              </label>
            ))}
          </fieldset>
          <div className="flex gap-2">
            <Button type="submit" disabled={busy}>
              {t("reconciliation.save")}
            </Button>
            <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
              {t("reconciliation.cancel")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
