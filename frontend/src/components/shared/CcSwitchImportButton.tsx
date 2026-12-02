"use client";

import { ArrowUpRight, Upload } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { getProxyBaseUrl } from "@/components/networking";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useT } from "@/i18n";
import { ApiError } from "@/lib/http/client";
import { ccSwitchModels } from "@/lib/http/ccSwitchModels";
import { resolveClientGatewayRoot } from "@/lib/http/resolveApiBase";
import { ccSwitchChoices, ccSwitchImportLink } from "./ccSwitchConfig";

interface ImportKey {
  keyId: string;
  alias: string;
  initialSecret?: string;
  disabled?: boolean;
}

/** 在虚拟密钥列表、详情及创建结果中打开导入弹窗。参数为当前密钥和当次可用明文。
 * 返回本地化按钮；弹窗关闭时卸载表单并清除临时状态。打标签以区分逐行的重复入口。
 */
export function CcSwitchImportButton({ keyId, alias, initialSecret, disabled }: ImportKey) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        aria-label={t("ccSwitch.importKey", { name: alias || t("Virtual Key") })}
        disabled={disabled}
        render={<Button type="button" size="sm" variant="outline" />}
      >
        <Upload aria-hidden="true" />
        {t("ccSwitch.import")}
      </DialogTrigger>
      {open && (
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t("ccSwitch.import")}</DialogTitle>
            <DialogDescription>{alias || t("Virtual Key")}</DialogDescription>
          </DialogHeader>
          <ImportForm keyId={keyId} alias={alias} initialSecret={initialSecret} />
        </DialogContent>
      )}
    </Dialog>
  );
}

/** 当前导入弹窗的表单。以 keyId 绑定校验结果，使用 initialSecret 自动读取新密钥的模型。
 * 返回表单、错误或可用配置。关闭时取消在途查询，只有主动点击打开按钮才交给本地 CC Switch。
 */
function ImportForm({ keyId, alias, initialSecret }: ImportKey) {
  const t = useT();
  const secretId = useId();
  const [root] = useState(() => {
    const value = resolveClientGatewayRoot({ registeredBase: getProxyBaseUrl(), pageOrigin: window.location.origin });
    // CC Switch 将逗号解释为多个候选端点，只传经校验的单一网关地址。
    return value.includes(",") ? "" : value;
  });
  const [secret, setSecret] = useState(initialSecret ?? "");
  const [busy, setBusy] = useState(Boolean(initialSecret));
  const [error, setError] = useState<"invalidKey" | "loadFailed" | "launchFailed" | null>(null);
  const [choices, setChoices] = useState<ReturnType<typeof ccSwitchChoices> | null>(null);
  const [app, setApp] = useState("");
  const [model, setModel] = useState("");
  const pending = useRef<AbortController | null>(null);

  /** 用待导入的密钥请求本网关并核对其 ID。参数 value 只用于本次认证，成功时替换客户端列表；取消时忽略旧结果。 */
  const check = useCallback((value: string) => {
    if (!root || !value.trim()) return;
    pending.current?.abort();
    const run = new AbortController();
    pending.current = run;
    void ccSwitchModels(root, keyId, value.trim(), run.signal)
      .then((models) => {
        if (!run.signal.aborted) setChoices(ccSwitchChoices(models));
      })
      .catch((error: unknown) => {
        if (!run.signal.aborted) setError(error instanceof ApiError && error.status === 401 ? "invalidKey" : "loadFailed");
      })
      .finally(() => {
        if (!run.signal.aborted) setBusy(false);
      });
  }, [keyId, root]);

  useEffect(() => {
    if (initialSecret) check(initialSecret);
    return () => pending.current?.abort();
  }, [check, initialSecret]);

  /** 提交已有密钥或重试新密钥校验。参数为当前表单事件，无页面跳转或存储。 */
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    check(secret);
  };
  const selected = choices?.find(({ client }) => client.app === app) ?? choices?.[0];
  const selectedModel = selected?.models.includes(model) ? model : selected?.models[0];

  /** 以当前已验证的客户端和模型生成短命链接，交给浏览器的本地协议处理程序，不把明文链接写入 DOM。
   * 浏览器不能可靠检测是否安装协议处理程序；catch 仅处理链接构造或交接的同步异常，安装指引始终可见。
   */
  const openApp = () => {
    if (!selected || !selectedModel) return;
    try {
      const config = { root, client: selected.client, model: selectedModel, alias, secret: secret.trim() };
      const href = ccSwitchImportLink(config);
      const link = document.createElement("a");
      link.href = href;
      link.click();
    } catch {
      setError("launchFailed");
    }
  };

  if (!root) return <p role="alert">{t("ccSwitch.invalidGateway")}</p>;
  const status = error ? <p role="alert" className="text-destructive">{t(`ccSwitch.${error}`)}</p> : null;
  if (!choices) {
    return (
      <form className="space-y-4" onSubmit={submit}>
        {!initialSecret && (
          <div className="space-y-2">
            <label htmlFor={secretId} className="font-medium">{t("ccSwitch.savedKey")}</label>
            <Input id={secretId} type="password" autoComplete="off" spellCheck={false} autoCapitalize="none"
              value={secret} onChange={(event) => { setSecret(event.target.value); setError(null); }} disabled={busy} required />
            <p className="text-muted-foreground">{t("ccSwitch.savedKeyHint")}</p>
          </div>
        )}
        {status}
        <DialogFooter>
          <Button type="submit" disabled={busy || !secret.trim()}>
            {t(busy ? "ccSwitch.checking" : "ccSwitch.check")}
          </Button>
        </DialogFooter>
      </form>
    );
  }
  if (!selected) return <p role="status">{t("ccSwitch.noModels")}</p>;
  const selectClass = "w-full rounded-md border border-input bg-background px-3 py-2 text-foreground";
  return (
    <div className="space-y-4">
      <label className="block space-y-2">
        <span className="font-medium">{t("ccSwitch.client")}</span>
        <select className={selectClass} value={selected.client.app} onChange={(event) => {
          setApp(event.target.value);
          setModel("");
        }}>
          {choices.map(({ client }) => <option key={client.app} value={client.app}>{client.title}</option>)}
        </select>
      </label>
      <label className="block space-y-2">
        <span className="font-medium">{t("ccSwitch.model")}</span>
        <select className={selectClass} value={selectedModel} onChange={(event) => setModel(event.target.value)}>
          {selected.models.map((id) => <option key={id} value={id}>{id}</option>)}
        </select>
      </label>
      <p className="text-muted-foreground">
        {t("ccSwitch.openHint")}{" "}
        <a href="https://ccswitch.io" target="_blank" rel="noopener noreferrer" className="underline">{t("ccSwitch.download")}</a>
      </p>
      {status}
      <DialogFooter>
        <Button type="button" onClick={openApp}><ArrowUpRight aria-hidden="true" />{t("ccSwitch.open")}</Button>
      </DialogFooter>
    </div>
  );
}
