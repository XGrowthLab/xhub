import { afterEach, describe, expect, it } from "vitest";
import { setActiveLocale } from "@/i18n/runtime";
import { auditAction, auditOperator, auditResourceName, auditTone } from "./auditPresentation";
import type { AuditLogEntry } from "./AuditLogsTableColumns";

const row = (action: string, table_name: string): AuditLogEntry => ({
  id: "1",
  updated_at: "2026-10-08T13:44:37Z",
  changed_by: "admin-id",
  changed_by_api_key: "",
  action,
  table_name,
  object_id: "resource-id",
  before_value: {},
  updated_values: {},
});
afterEach(() => setActiveLocale("en"));

describe("Readable Chinese audit events", () => {
  /** 验证新对账审计动作与对象双语可读，不把状态原码或未知事件显示为人工结果；无外部资源。 */
  it.each([
    [
      "reconciliation.storage.corrupt",
      "reconciliation_job",
      "隔离损坏的对账记录",
      "Isolate corrupt reconciliation record",
    ],
    ["reconciliation.source.create", "reconciliation_source", "创建账单数据源", "Create Billing source"],
    ["reconciliation.run.export", "reconciliation_run", "导出对账证据", "Export reconciliation evidence"],
    ["reconciliation.run.storage", "reconciliation_run", "转换对账证据存储", "Convert reconciliation evidence storage"],
    ["reconciliation.job.succeeded", "reconciliation_job", "完成账单采集", "Complete billing collection"],
    ["reconciliation.period.snapshot", "reconciliation_run", "更新账期采集快照", "Update billing period snapshot"],
    [
      "reconciliation.schedule.update",
      "reconciliation_schedule",
      "更新账单采集计划",
      "Update Billing collection schedule",
    ],
    [
      "reconciliation.resolution.accept_difference",
      "reconciliation_finding",
      "确认合理差异",
      "Accept explained difference",
    ],
    [
      "reconciliation.resolution.waiting_supplier",
      "reconciliation_finding",
      "等待供应商说明",
      "Wait for supplier explanation",
    ],
    ["reconciliation.resolution.reopen", "reconciliation_finding", "重新打开差异处理", "Reopen difference review"],
    ["reconciliation.resolution.confirm_failure", "reconciliation_finding", "确认请求失败", "Confirm request failure"],
    [
      "reconciliation.resolution.confirm_direct_call",
      "reconciliation_finding",
      "确认直接调用上游",
      "Confirm direct upstream call",
    ],
  ])("translates reconciliation event %s", (action, type, zh, en) => {
    setActiveLocale("zh-CN");
    expect(auditAction(row(action, type))).toBe(zh);
    setActiveLocale("en");
    expect(auditAction(row(action, type))).toBe(en);
    if (action === "reconciliation.storage.corrupt") expect(auditTone(row(action, type))).toBe("warning");
  });
  /** 验证真实网关事件的中文动作与对象类型，使用内存夹具，结束后还原语言。 */
  it.each([
    ["route_template.create", "route_template", "创建路由模板"],
    ["enterprise.oidc.login", "user", "企业账号登录"],
    ["directory.group.sync", "directory_group", "同步目录用户组"],
    ["archive.configure", "archive", "配置日志归档"],
    ["log.read", "request_log", "查看请求日志"],
    ["route_template.delete", "route_template", "删除路由模板"],
  ])("translates %s", (action, type, expected) => {
    setActiveLocale("zh-CN");
    expect(auditAction(row(action, type))).toBe(expected);
  });

  it("labels missing historical names explicitly and uses available names", () => {
    setActiveLocale("zh-CN");
    const entry = row("route_template.delete", "route_template");
    expect(auditResourceName(entry)).toBe("路由模板");
    expect(auditOperator(entry)).toBe("用户（名称未记录）");
    expect(auditResourceName({ ...entry, detail: { object_name: "生产路由" } })).toBe("生产路由");
    expect(auditOperator({ ...entry, actor_name: "管理员" })).toBe("管理员");
  });
});
