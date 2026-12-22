"use client";

import React, { useEffect, useState } from "react";
import EnterpriseConfiguration from "./EnterpriseConfiguration";
import {listSSO, type SSOConfiguration} from "@/lib/http/enterprise";
import DirectoryManagement from "./DirectoryManagement";
import IntegrationOverview from "./IntegrationOverview";
import LoggingSettings from "./LoggingSettings/LoggingSettings";
import VersionUpdates from "./VersionUpdates";
import RuntimeSettings from "./RuntimeSettings";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { Archive, Copy, ShieldCheck, Inbox, Users, Trash2, Package, SlidersHorizontal } from "lucide-react";
import SettingsSelect from "./SettingsSelect";
import { useT } from "@/i18n";
import { createDirectoryConnection, deleteDirectoryConnection, listDirectoryConnections, configureDirectoryConnection, listDirectoryOrganizations, listDirectoryTeams, enterprisePublicOrigin, type DirectoryOrganization, type DirectoryTeam, type DirectoryConnection } from "@/lib/http/directory";

/** 展示 SSO、SCIM、日志、运行设置与版本更新页签；真实集成状态、说明、新建及归属按需展开，无参数，返回可访问表单与状态。
 * 管理员页面使用，创建凭据仅保留当前组件内存；离开页面清除，失败不自动重试写操作。
 */
export default function DirectorySettings() {
  const t = useT();
  const [tab, setTab] = useState("sso");
  const [ssoSetup, setSSOSetup] = useState(false);
  const [ssoRows,setSSORows]=useState<SSOConfiguration[]>([]);
  const [ssoError,setSSOError]=useState(false);
  const [ssoLoading,setSSOLoading]=useState(true);
  const [scimSetup,setSCIMSetup]=useState(false);
  const [editing,setEditing]=useState<DirectoryConnection|null>(null);
  const [copyResult, setCopyResult] = useState<"copySuccess" | "copyError" | "tokenCopied" | "tokenCopyError" | null>(null);
  const [rows, setRows] = useState<DirectoryConnection[]>([]);
  const [organizations, setOrganizations] = useState<DirectoryOrganization[]>([]);
  const [teams, setTeams] = useState<DirectoryTeam[]>([]);
  // 公开地址只在用户打开配置弹窗后展示。在浏览器首次渲染时取 HTTPS 来源，避免挂载后覆盖输入。
  const [publicURL, setPublicURL] = useState(() =>
    typeof window !== "undefined" && window.location.protocol === "https:" ? window.location.origin : "",
  );
  const publicOrigin = enterprisePublicOrigin(publicURL);
  const [organization, setOrganization] = useState("");
  const [name, setName] = useState("");
  const [token, setToken] = useState("");
  const [createdID, setCreatedID] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [deleting, setDeleting] = useState<DirectoryConnection | null>(null);
  const [deleteError, setDeleteError] = useState(false);

  useEffect(() => {
    let alive = true;
    listSSO().then((items)=>{if(alive)setSSORows(items);}).catch(()=>{if(alive)setSSOError(true);}).finally(()=>{if(alive)setSSOLoading(false);});
    listDirectoryConnections().then((items) => { if (alive) setRows(items); }).catch(() => { if (alive) setError(true); });
    listDirectoryOrganizations().then((items) => { if (alive) setOrganizations(items); }).catch(() => { if (alive) setError(true); });
    listDirectoryTeams().then((items) => { if (alive) setTeams(items); }).catch(() => { if (alive) setError(true); });
    return () => { alive = false; };
  }, []);

  /** 提交连接创建；参数为表单事件，返回 Promise。仅发送原始名称，凭据不写入浏览器存储。 */
  async function create(event: React.FormEvent) {
    event.preventDefault(); setBusy(true); setError(false); setToken("");
    try {
      const result = await createDirectoryConnection(organization, name);
      setRows((items) => [...items, result.connection]); setToken(result.token); setCreatedID(result.connection.id);
    } catch { setError(true); } finally { setBusy(false); }
  }

  /** 切换连接启用；参数为目标连接，返回 Promise。成功后更新列表，失败保持原展示并告警。 */
  async function toggle(connection: DirectoryConnection) {
    setBusy(true); setError(false);
    try {
      await configureDirectoryConnection(connection, !connection.enabled);
      setRows((items) => items.map((item) => item.id === connection.id ? { ...item, enabled: !item.enabled } : item));
    } catch { setError(true); } finally { setBusy(false); }
  }

  /** 复制已校验的 SCIM 完整地址；参数为连接 ID，返回 Promise。剪贴板不可用时提示手动复制，不触及凭据。 */
  async function copyURL(id: string) {
    try { await navigator.clipboard.writeText(publicOrigin + "/scim/v2/connections/" + id); setCopyResult("copySuccess"); }
    catch { setCopyResult("copyError"); }
  }

  /** 复制当前弹窗的一次性 SCIM 凭据；无参数，返回 Promise。拒绝剪贴板时提示手动复制，不记录秘密。 */
  async function copyToken() {
    if (!token) return;
    try { await navigator.clipboard.writeText(token); setCopyResult("tokenCopied"); }
    catch { setCopyResult("tokenCopyError"); }
  }

  /** 关闭 SCIM 弹窗；无参数，无返回，清除一次性凭据和新建草稿，忙碌时保留以防误操作。 */
  function closeSCIM() {if(busy)return;setSCIMSetup(false);setEditing(null);setToken("");setCreatedID("");setName("");setOrganization("");setCopyResult(null);}

  /** 确认删除选中的连接；无参数，返回 Promise。成功才移除卡片及其一次性凭据，失败保留弹窗并显示脱密错误。
   * 管理员确认按钮调用；后台保留本地业务数据，忙碌期间阻止重复删除和关闭弹窗。
   */
  async function remove() {
    if (!deleting || busy) return;
    setBusy(true); setDeleteError(false);
    try {
      await deleteDirectoryConnection(deleting.id);
      setRows((items) => items.filter((item) => item.id !== deleting.id));
      if (createdID === deleting.id) {setToken(""); setCreatedID("");}
      setDeleting(null);
    } catch {setDeleteError(true);} finally {setBusy(false);}
  }

  /** 返回单点登录页签内容，不带参数。优先展示加载失败，其次为进行中，
   * 请求完成后才展示空状态或已连接列表。切换设置页签时保留已有配置，不重新发起读取。 */
  function renderSSO() {
    if (ssoError) return <p role="alert">{t("enterprise.error")}</p>;
    if (ssoLoading) return <p role="status">{t("enterprise.loadingConfiguration")}</p>;
    return ssoRows.length === 0 ? <div className="rounded-xl border bg-card p-4 sm:p-5">
      <div className="flex items-start gap-3"><ShieldCheck aria-hidden="true" className="mt-0.5 size-5 text-muted-foreground" /><div><h3 className="text-base font-semibold">{t("enterprise.ssoHeading")}</h3><p className="mt-1 text-sm text-muted-foreground">{t("enterprise.ssoDescription")}</p></div></div>
      <div className="mt-6 flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-7 text-center"><Inbox aria-hidden="true" className="mb-2 size-10 text-muted-foreground/40" /><h4 className="text-lg font-semibold">{t("enterprise.ssoEmpty")}</h4><p className="max-w-xl text-sm text-muted-foreground">{t("enterprise.ssoEmptyHint")}</p><Button type="button" className="mt-2" onClick={() => setSSOSetup(true)}>{t("enterprise.configureSSO")}</Button></div></div> : <><header className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-sm font-semibold">{t("enterprise.ssoHeading")}</h3>
        <Button size="sm" variant="outline" onClick={() => setSSOSetup(true)}>{t("enterprise.configureSSO")}</Button>
      </header>{ssoRows.map((row) => <IntegrationOverview key={row.connection_id} id={row.connection_id} name={row.name} onDeleted={()=>setSSORows((items)=>items.filter((item)=>item.connection_id!==row.connection_id))} />)}</>;
  }

  return <section aria-labelledby="directory-title">
    <h2 id="directory-title" className="sr-only">{t("directory.title")}</h2>
    <Tabs value={tab} onValueChange={(value) => setTab(String(value))} className="gap-6">
    <TabsList
      variant="line"
      activateOnFocus
      aria-label={t("enterprise.settingsTabs")}
      className="w-full min-w-0 flex-wrap justify-start gap-1 border-b px-0 pb-1 group-data-horizontal/tabs:h-auto sm:gap-2"
    >
      <div role="group" aria-label={t("enterprise.identitySection")} className="flex flex-wrap gap-1">
        <TabsTrigger value="sso" className="min-h-9 flex-none px-3"><ShieldCheck aria-hidden="true" />{t("enterprise.tabs.sso")}</TabsTrigger>
        <TabsTrigger value="scim" className="min-h-9 flex-none px-3"><Users aria-hidden="true" />{t("enterprise.tabs.scim")}</TabsTrigger>
      </div>
      <div role="group" aria-label={t("enterprise.storageSection")} className="flex flex-wrap gap-1">
        <TabsTrigger value="logs" className="min-h-9 flex-none px-3"><Archive aria-hidden="true" />{t("enterprise.tabs.logs")}</TabsTrigger>
      </div>
      <TabsTrigger value="runtime" className="min-h-9 flex-none px-3"><SlidersHorizontal aria-hidden="true" />{t("runtimeSettings.title")}</TabsTrigger>
      <TabsTrigger value="versions" className="min-h-9 flex-none px-3"><Package aria-hidden="true" />{t("versionUpdates.title")}</TabsTrigger>
    </TabsList>
    {/* 保留页签实例与归属快照；一次性凭据仅存在 SCIM 弹窗内存，关闭即清除。 */}
    <TabsContent value="sso" keepMounted className="space-y-4">
      {renderSSO()}
    </TabsContent>
    <TabsContent value="scim" keepMounted className="rounded-xl border bg-card p-4 sm:p-5 [&_label]:flex [&_label]:flex-col [&_label]:gap-2 [&_label]:text-sm [&_summary]:cursor-pointer [&_summary]:text-sm [&_summary]:font-medium">
    <div className="mb-6 flex items-start gap-3"><Users aria-hidden="true" className="mt-1 size-5 text-muted-foreground" /><div><h3 className="text-lg font-semibold">{t("enterprise.scimHeading")}</h3><p className="mt-1 text-sm text-muted-foreground">{t("enterprise.scimBrief")}</p></div></div>
    {error && <p role="alert">{t("directory.error")}</p>}
    {rows.length === 0 && !error && <div className="mb-6 flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-4 py-7 text-center"><Inbox aria-hidden="true" className="mb-2 size-10 text-muted-foreground/40" /><h4 className="text-lg font-semibold">{t("enterprise.scimEmpty")}</h4><p className="max-w-xl text-sm text-muted-foreground">{t("enterprise.scimEmptyHint")}</p><Button className="mt-2" onClick={() => setSCIMSetup(true)}>{t("enterprise.configureSCIM")}</Button></div>}
    {rows.length>0 && <div className="mb-4 flex justify-end"><Button onClick={()=>setSCIMSetup(true)}>{t("enterprise.newConnection")}</Button></div>}
    <Dialog open={scimSetup || !!editing} onOpenChange={(open)=>{if(!open)closeSCIM();}}><DialogContent className="flex max-h-[calc(100dvh-2rem)] min-w-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl [&_label]:flex [&_label]:flex-col [&_label]:gap-2 [&_label]:text-sm">
    <DialogHeader className="border-b px-5 py-4 pe-12 sm:px-6 sm:pe-14"><DialogTitle className="text-lg font-semibold">{t("enterprise.configureSCIM")}</DialogTitle><DialogDescription>{t("enterprise.scimBrief")}</DialogDescription></DialogHeader>
    {(scimSetup || editing) && <div className="min-h-0 space-y-3 overflow-y-auto px-5 py-4 sm:px-6">
    <div className="max-w-2xl">
    <label>{t("enterprise.publicURL")}<Input type="url" placeholder="https://console.example.com" value={publicURL} onChange={(event) => setPublicURL(event.target.value)} /></label>
    <details className="mt-2 text-sm text-muted-foreground"><summary>{t("enterprise.setupHelp")}</summary><p className="mt-3">{t("enterprise.publicURLHint")}</p><p className="mt-3">{t("directory.scope")}</p><p className="mt-3">{t("enterprise.scimSteps")}</p></details>
    {publicURL && !publicOrigin && <p role="alert">{t("enterprise.invalidPublicURL")}</p>}
    </div>
    {!editing && !createdID && <div className="my-6">
    <form onSubmit={create} className="mt-4 grid max-w-2xl gap-4 sm:grid-cols-2">
      <label>{t("directory.organization")}<SettingsSelect required value={organization} onChange={(event) => setOrganization(event.target.value)}><option value="">{t("directory.choose")}</option>{organizations.map((org) => <option key={org.organization_id} value={org.organization_id}>{org.organization_alias || org.organization_id}</option>)}</SettingsSelect></label>
      <label>{t("directory.name")}<Input required value={name} onChange={(event) => setName(event.target.value)} /></label>
      <Button className="w-fit" disabled={busy} type="submit">{t("directory.create")}</Button>
    </form>
    </div>}
    {token && <div role="status" className="my-4 space-y-3 rounded-lg border bg-muted/40 p-4">
      <p>{t("directory.tokenWarning")}</p>
      <label>{t("directory.token")}<Input readOnly value={token} /></label>
      <Button variant="outline" type="button" onClick={copyToken}><Copy aria-hidden="true" />{t("enterprise.copyToken")}</Button>
      <Button variant="outline" type="button" onClick={() => setToken("")}>{t("directory.hideToken")}</Button>
    </div>}
    {(editing || createdID) && <><div className="flex flex-col gap-2 sm:flex-row sm:items-end [&>label]:flex-1"><label>{t("enterprise.scimURL")}<Input readOnly value={publicOrigin ? publicOrigin+"/scim/v2/connections/"+(editing?.id || createdID) : ""} placeholder="https://console.example.com/scim/v2/connections/..."/></label><Button variant="outline" disabled={!publicOrigin} onClick={()=>copyURL(editing?.id || createdID)}><Copy aria-hidden="true"/>{t("enterprise.copyURL")}</Button></div><details className="mt-4 border-t pt-4"><summary>{t("enterprise.assignments")}</summary><DirectoryManagement id={editing?.id || createdID} teams={teams.filter((team)=>team.organization_id===(editing?.organization_id || organization))}/></details></>}
    {copyResult && <p role={copyResult === "copyError" || copyResult === "tokenCopyError" ? "alert" : "status"}>{t("enterprise." + copyResult)}</p>}
    {error && <p role="alert">{t("directory.error")}</p>}
    <div className="flex justify-end"><Button variant="outline" disabled={busy} onClick={closeSCIM}>{t("enterprise.closeConfiguration")}</Button></div>
    </div>}
    </DialogContent></Dialog>
    <ul className="space-y-4">{rows.map((connection) => <li key={connection.id} className="rounded-lg border p-4">
      <div className="flex flex-wrap items-center justify-between gap-3"><div className="flex flex-wrap items-center gap-3"><span className="font-medium">{connection.name}</span><span className="rounded-full bg-muted px-2 py-1 text-xs text-muted-foreground">{t(connection.enabled ? "directory.enabled" : "directory.disabled")}</span></div>
      <div className="flex flex-wrap items-center gap-2"><Switch checked={connection.enabled} disabled={busy} onCheckedChange={() => toggle(connection)}
        aria-label={t(connection.enabled ? "directory.disableName" : "directory.enableName", { name: connection.name })}
      />
      <Button variant="outline" size="sm" disabled={busy} onClick={()=>setEditing(connection)} aria-label={t("enterprise.editSCIMName",{name:connection.name})}>{t("enterprise.editConfiguration")}</Button>
      <Button variant="ghost" size="sm" type="button" disabled={busy} className="text-destructive" onClick={() => {setDeleting(connection); setDeleteError(false);}} aria-label={t("directory.deleteName", {name:connection.name})}><Trash2 aria-hidden="true" />{t("directory.delete")}</Button></div>
      </div>
    </li>)}</ul>
    </TabsContent>
    <TabsContent value="logs" keepMounted className="space-y-6"><IntegrationOverview /><LoggingSettings /></TabsContent>
    <TabsContent value="runtime"><RuntimeSettings /></TabsContent>
    <TabsContent value="versions"><VersionUpdates /></TabsContent>
    </Tabs>
    <Dialog open={ssoSetup} onOpenChange={setSSOSetup}>
      <DialogContent className="flex max-h-[calc(100dvh-2rem)] min-w-0 flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl">
        <DialogHeader className="border-b px-5 py-4 pe-12 sm:px-6 sm:pe-14">
          <DialogTitle className="text-lg font-semibold">{t("enterprise.configureSSO")}</DialogTitle>
          <DialogDescription>{t("enterprise.ssoDescription")}</DialogDescription>
        </DialogHeader>
        <div className="min-h-0 overflow-y-auto px-5 py-4 sm:px-6">
          {ssoSetup && <EnterpriseConfiguration sso organizations={organizations} embedded onSaved={(saved) => {
            setSSORows((items) => [...items, { connection_id: String(saved.connection_id), name: String(saved.name), enabled: !!saved.enabled }]);
            setSSOSetup(false);
          }} />}
        </div>
      </DialogContent>
    </Dialog>
    <Dialog open={!!deleting} onOpenChange={(open) => {if (!open && !busy) setDeleting(null);}}><DialogContent><DialogTitle>{t("directory.deleteName", {name:deleting?.name ?? ""})}</DialogTitle><DialogDescription>{t("directory.deleteHint")}</DialogDescription>{deleteError && <p role="alert" className="text-sm text-destructive">{t("directory.error")}</p>}<div className="flex justify-end gap-2"><Button variant="outline" disabled={busy} onClick={() => setDeleting(null)}>{t("directory.cancel")}</Button><Button variant="destructive" disabled={busy} onClick={remove}>{t("directory.confirmDelete")}</Button></div></DialogContent></Dialog>
  </section>;
}
