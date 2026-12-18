import fs from "node:fs/promises";
import path from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { GATEWAY, MASTER, UPSTREAM, login, loginAdmin, sessionBearer, stableGoto } from "./helpers";
import { recordPage } from "./report";
import { translate, type Locale } from "../src/i18n/translate";

type ApprovalEmployee = { id: string; name: string; email: string; password: string; headers: Record<string, string> };
type ApprovalRecord = { id: string; status: string; revision: number; reason: string; failure_code: string; steps: { acted_by: string; approver_id: string; delegation_id: string }[] };

/** 向真实网关发送管理或数据面请求；所有前置都通过生产HTTP契约创建，失败包含状态和正文定位。 */
async function approvalRequest(api: APIRequestContext, headers: Record<string, string>, endpoint: string, data?: unknown) {
  const separator = endpoint.indexOf(" ");
  const method = endpoint.slice(0, separator), route = endpoint.slice(separator + 1);
  const response = await api.fetch(GATEWAY + route, { headers, method, data });
  expect(response.status(), `${method} ${route}: ${await response.text()}`).toBe(200);
  return response.json();
}

/** 对 page 执行 action 并按 route 和 method 等待真实写入，核对申请和审批命令的幂等键后返回服务端结果。
 * 不拦截或改写请求；后端失败或浏览器不支持生成有效 UUID 时直接报告对应的操作。 */
async function approvalSave(page: Page, route: string, method: string, action: () => Promise<void>) {
  const pending = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith(route) && response.request().method() === method);
  await action();
  const response = await pending;
  if (method === "POST" && route.startsWith("/quota-approvals/requests")) {
    expect(response.request().postDataJSON().idempotency_key, route).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  }
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}

/** 注册双语审批完整流程：页面配置门槛/有限期代理、本人申请/撤回、顺序审批、消息跳转、真实普通与SSE扣费。
 * 上级不足时授权重试，下期恢复基础额度。按 locale 检查撤权与恢复后消息可见性。仅注册用例，私有数据由 finally 和运行器清理。
 */
export function registerQuotaApprovalsScenario(locale: Locale) {
  test("quota approvals configure delegate apply bill and expire " + locale, async ({ page }) => {
    test.setTimeout(240_000);
    page.setDefaultTimeout(15_000);
    const tr = (key: string, values?: Record<string, string | number>) => translate(locale, "quotaApprovals." + key, values);
    const mt = (key: string) => translate(locale, "monthlyForms." + key);
    const resources = { organizations: [] as string[], teams: [] as string[], users: [] as ApprovalEmployee[], keys: [] as string[], models: [] as string[] };
    const prefix = `approval-${locale}-${Date.now()}`;
    const control = JSON.parse(await fs.readFile(path.join(process.env.E2E_RUN_DIR!, "enterprise-fixture.json"), "utf8")).control as string;
    await loginAdmin(page);
    await page.getByRole("button", { name: locale === "en" ? "English" : "中文", exact: true }).click();
    const adminHeaders = { Authorization: "Bearer " + await sessionBearer(page) };

    /** 只推进专属测试领域时间，认证仍使用真实时间；固定状态不允许页面写入任意生产日期。 */
    const clock = async (state: string) => {
      const response = await page.request.post(control + "/budget-cycles/clock", { data: { state } });
      expect(response.status(), await response.text()).toBe(200);
    };
    /** 显式执行生产周期/通知扫描器，避免测试依赖一分钟定时器；不插入周期、通知或账单。 */
    const scan = async (kind: "budget-cycles/scan" | "quota-approvals/dispatch") => {
      const response = await page.request.post(control + "/" + kind);
      expect(response.status(), await response.text()).toBe(200);
    };
    /** 创建隔离组织和团队并即时登记清理；只用于可重复的本地浏览器测试。 */
    const scope = async (suffix: string) => {
      const org = await approvalRequest(page.request, adminHeaders, "POST /organization/new", { organization_alias: prefix + suffix });
      resources.organizations.push(org.organization_id);
      const teamName = prefix + suffix + "-team";
      const team = await approvalRequest(page.request, adminHeaders, "POST /team/new", { organization_id: org.organization_id, team_alias: teamName });
      resources.teams.push(team.team_id);
      return { org: org.organization_id as string, team: team.team_id as string, teamName };
    };
    /** 通过API创建普通本地账号并登录，避免organization_id隐式提升为组织管理员；姓名保留中文原文。 */
    const employee = async (team: string, suffix: string) => {
      const user: ApprovalEmployee = { id: "", name: "原始员工 " + suffix, email: `${prefix}-${suffix}@example.invalid`.toLowerCase(), password: "approval-e2e-password", headers: {} };
      const userInput = { team_id: team, user_alias: user.name, user_email: user.email, password: user.password, user_role: "internal_user", max_budget: 30 };
      const created = await approvalRequest(page.request, adminHeaders, "POST /user/new", userInput);
      user.id = created.user_id;
      resources.users.push(user);
      const loggedIn = await approvalRequest(page.request, {}, "POST /v2/login", { username: user.email, password: user.password });
      user.headers = { Authorization: "Bearer " + (loggedIn.token || loggedIn.key) };
      return user;
    };
    /** 为明确成员绑定动作与团队范围，页面流程随后仍由后台实时验权；不赋予旧管理员或手工调额权限。 */
    const role = async (org: string, team: string, action: string, users: ApprovalEmployee[]) => {
      const created = await approvalRequest(page.request, adminHeaders, "POST /monthly-roles", { organization_id: org, name: action, grants: [{ action, team_ids: [team] }] });
      await approvalRequest(page.request, adminHeaders, `PUT /monthly-roles/${created.role.id}/members`, { organization_id: org, revision: created.role.revision, user_ids: users.map((user) => user.id) });
    };
    /** 真正切换浏览器登录身份并等到控制台出现，避免后续导航打断登录响应。 */
    const signIn = async (user?: ApprovalEmployee) => {
      await login(page, user?.email ?? "admin", user?.password ?? MASTER, locale);
      await expect(page.getByRole("complementary").getByRole("link", { name: translate(locale, "nav.apiKeys"), exact: true })).toBeVisible();
    };
    /** 在当前登录态下使用消息中心保留的旧审批深链打开指定组织，不携带授权信息。
     * 等待旧审批页载入并验证返回新版入口，后续配置和审批仍在真实页面完成，测试结束由浏览器释放页面。 */
    const openApprovals = async (org: string) => {
      await stableGoto(page, "/monthly-forms?view=approvals&organization_id=" + encodeURIComponent(org));
      await expect(page.getByRole("tab", { name: mt("studio.requests"), exact: true })).toHaveAttribute("aria-selected", "true");
      await expect(page.getByRole("button", { name: new RegExp(mt("studio.backInbox")) })).toBeVisible();
    };
    /** 在申请弹窗输入目标及原始原因，返回页面真实提交的申请；先测试客户端错误能清晰显示。 */
    const submit = async (target: number, reason: string, validate = false): Promise<ApprovalRecord> => {
      await page.getByRole("button", { name: tr("newRequest"), exact: true }).click();
      const dialog = page.getByRole("dialog", { name: tr("requestTitle"), exact: true });
      if (validate) {
        await dialog.getByRole("button", { name: tr("submit"), exact: true }).click();
        await expect(dialog.getByText(tr("invalidTarget"), { exact: true })).toBeVisible();
      }
      await dialog.getByLabel(tr("target"), { exact: true }).fill(String(target));
      await dialog.getByLabel(tr("reason"), { exact: true }).fill(reason);
      const result = await approvalSave(page, "/quota-approvals/requests", "POST", () => dialog.getByRole("button", { name: tr("submit"), exact: true }).click());
      await expect(dialog).toBeHidden();
      return result;
    };
    /** 对当前详情执行明确的用户命令，先填写理由再确认；返回服务端业务状态，HTTP成功不等于预算已生效。 */
    const command = async (request: ApprovalRecord, action: "approve" | "reject" | "withdraw" | "retry", reason: string): Promise<ApprovalRecord> => {
      const detail = page.getByRole("dialog", { name: tr("detailTitle"), exact: true });
      await detail.getByRole("button", { name: tr(action), exact: true }).click();
      const confirmation = detail.getByRole("region", { name: tr("decisionTitle", { action: tr(action) }), exact: true });
      await confirmation.getByLabel(tr("reason"), { exact: true }).fill(reason);
      const suffix = action === "approve" || action === "reject" ? "decision" : action;
      const result = await approvalSave(page, `/quota-approvals/requests/${request.id}/${suffix}`, "POST", () => confirmation.getByRole("button", { name: tr("confirm"), exact: true }).click());
      await expect(detail.getByText(tr("completed"), { exact: true })).toBeVisible();
      return result;
    };
    /** 打开当前列表中具有唯一原因的申请卡片，使用语义article和操作名，避免依赖样式类。 */
    const openRequest = async (reason: string) => {
      await page.getByRole("article").filter({ hasText: reason }).getByRole("button", { name: tr("details"), exact: true }).click();
      await expect(page.getByRole("dialog", { name: tr("detailTitle"), exact: true })).toBeVisible();
    };

    try {
      await clock("initial");
      const primary = await scope("-alpha"), foreign = await scope("-beta");
      const worker = await employee(primary.team, "worker"), reviewer = await employee(primary.team, "reviewer"), final = await employee(primary.team, "final"), delegate = await employee(primary.team, "delegate"), outsider = await employee(foreign.team, "outsider");
      await role(primary.org, primary.team, "quota.request", [worker]);
      await role(primary.org, primary.team, "quota.review", [reviewer, final, delegate]);
      const cycleInput = { organization_id: primary.org, schedule: { day: 15, hour: 0, minute: 0, timezone: "UTC" }, default_budget: 100, user_ids: [worker.id], overrides: [], revision: 0, enabled: true };
      await approvalRequest(page.request, adminHeaders, "PUT /budget-cycles", cycleInput);
      await clock("first");
      await scan("budget-cycles/scan");
      const model = prefix + "-chat";
      const deployment = await approvalRequest(page.request, adminHeaders, "POST /model/new", { model_name: model, litellm_params: { model, custom_llm_provider: "openai", api_base: UPSTREAM, api_key: "sk-fake", input_cost_per_token: 0.01, output_cost_per_token: 0.02 }, model_info: { transport: "bypass_openai_chat", pricing_source: "manual", endpoint_types: ["chat"] } });
      resources.models.push(deployment.model_info.id);
      const generated = await approvalRequest(page.request, worker.headers, "POST /key/generate", { team_id: primary.team, key_alias: prefix + "-key", models: [model] });
      const key = generated.key || generated.token;
      resources.keys.push(key);

      await openApprovals(primary.org);
      await page.getByRole("tab", { name: tr("settings"), exact: true }).click();
      await page.getByLabel(tr("enabled"), { exact: true }).check();
      await page.getByLabel(tr("notifications"), { exact: true }).check();
      for (const [index, person] of [reviewer, final].entries()) {
        await page.getByRole("button", { name: tr("addStep"), exact: true }).click();
        const step = page.getByRole("group", { name: tr("step", { number: index + 1 }), exact: true });
        await step.getByLabel(tr("stepName"), { exact: true }).fill(index ? "Final approval" : "Department 原始名称");
        await step.getByRole("combobox", { name: tr("assignee"), exact: true }).selectOption(person.id);
        if (index) {
          await step.getByRole("combobox", { name: tr("condition"), exact: true }).selectOption("gt");
          await step.getByRole("combobox", { name: tr("operator"), exact: true }).selectOption("total");
          await step.getByLabel(tr("threshold"), { exact: true }).fill("150");
        }
      }
      // 用户清空条件门槛后改成始终审批，隐藏的NaN不能继续阻挡合法规则保存。
      const finalStep = page.getByRole("group", { name: tr("step", { number: 2 }), exact: true });
      await finalStep.getByLabel(tr("threshold"), { exact: true }).fill("");
      await finalStep.getByRole("combobox", { name: tr("condition"), exact: true }).selectOption("always");
      const unconditional = await approvalSave(page, "/quota-approvals/policy", "PUT", () => page.getByRole("button", { name: tr("saveRules"), exact: true }).click());
      expect(unconditional.steps[1]).toMatchObject({ when: "always", threshold: 0 });
      expect(new Set(unconditional.steps.map((step: { id: string }) => step.id)).size).toBe(2);
      await expect(page.getByText(tr("rulesSaved"), { exact: true })).toBeVisible();
      // 恢复本例条件门槛，后续等于150与大于150必须走不同的真实审批路径。
      await finalStep.getByRole("combobox", { name: tr("condition"), exact: true }).selectOption("gt");
      await finalStep.getByLabel(tr("threshold"), { exact: true }).fill("150");
      await approvalSave(page, "/quota-approvals/policy", "PUT", () => page.getByRole("button", { name: tr("saveRules"), exact: true }).click());
      await expect(page.getByText(tr("rulesSaved"), { exact: true })).toBeVisible();
      await page.getByRole("tab", { name: tr("delegations"), exact: true }).click();
      await page.getByRole("button", { name: tr("addDelegation"), exact: true }).click();
      const delegationDialog = page.getByRole("dialog", { name: tr("delegationTitle"), exact: true });
      await delegationDialog.getByRole("combobox", { name: tr("principal"), exact: true }).selectOption(final.id);
      await delegationDialog.getByRole("combobox", { name: tr("delegate"), exact: true }).selectOption(delegate.id);
      await delegationDialog.getByLabel(tr("startsAt"), { exact: true }).fill("2027-02-14T00:00");
      await delegationDialog.getByLabel(tr("endsAt"), { exact: true }).fill("2027-03-10T00:00");
      await delegationDialog.getByRole("checkbox", { name: tr("allTeams"), exact: true }).uncheck();
      await delegationDialog.getByRole("checkbox", { name: primary.teamName, exact: true }).check();
      const delegation = await approvalSave(page, "/quota-approvals/delegations", "POST", () => delegationDialog.getByRole("button", { name: tr("saveDelegation"), exact: true }).click());
      await expect(delegationDialog).toBeHidden();

      await signIn(worker);
      await openApprovals(primary.org);
      await expect(page.getByRole("tab", { name: tr("settings"), exact: true })).toHaveCount(0);
      await expect(page.getByRole("tab", { name: mt("collection"), exact: true })).toHaveCount(0);
      const firstReason = "Withdraw this original 中文 request.";
      let withdrawn = await submit(150, firstReason, true);
      expect(withdrawn.steps).toHaveLength(1);
      await expect(page.getByRole("dialog", { name: tr("detailTitle"), exact: true })).toBeVisible();
      withdrawn = await command(withdrawn, "withdraw", "The initial estimate is no longer needed.");
      expect(withdrawn.status).toBe("withdrawn");
      await page.getByRole("dialog", { name: tr("detailTitle"), exact: true }).getByRole("button", { name: tr("close"), exact: true }).click();
      await clock("first_late");
      const reason = "Need 200 USD for original 中文 work this period.";
      let request = await submit(200, reason);
      expect(request.steps).toHaveLength(2);
      expect(request.reason).toBe(reason);
      const denied = await page.request.get(GATEWAY + `/quota-approvals/requests/${request.id}?organization_id=${primary.org}`, { headers: outsider.headers });
      expect(denied.status()).toBe(403);

      await scan("quota-approvals/dispatch");
      await signIn(reviewer);
      await stableGoto(page, "/message-center");
      // 从分类列表打开真实审批消息，列表标题与详情一致，进入审批页仍需当前组织权限。
      const category = translate(locale, "notifications.categoryApproval");
      await page.getByRole("group", { name: translate(locale, "notifications.category") })
        .getByRole("button", { name: category, exact: true }).click();
      await expect(page.getByRole("list", { name: category, exact: true })).toContainText(tr("notificationTitle"));
      await page.getByRole("link", { name: tr("notificationLink"), exact: true }).click();
      await expect(page.getByRole("dialog", { name: tr("detailTitle"), exact: true })).toBeVisible();
      request = await command(request, "approve", "Department approved 原始意见.");
      expect(request.status).toBe("pending");
      const beforeFinal = await approvalRequest(page.request, worker.headers, "GET /user/info?user_id=" + worker.id);
      expect(beforeFinal.user_info.max_budget).toBe(100);

      await signIn(delegate);
      await openApprovals(primary.org);
      await page.getByRole("tab", { name: tr("inbox"), exact: true }).click();
      await openRequest(reason);
      request = await command(request, "approve", "Approved by the configured direct delegate.");
      expect(request.status).toBe("applied");
      expect(request.steps[1]).toMatchObject({ approver_id: final.id, acted_by: delegate.id, delegation_id: delegation.id });
      await expect(page.getByRole("dialog", { name: tr("detailTitle"), exact: true }).getByText(tr("status.applied"), { exact: true })).toBeVisible();

      await scan("quota-approvals/dispatch");
      await signIn(worker);
      await stableGoto(page, "/message-center");
      await page.getByRole("link", { name: tr("notificationLink"), exact: true }).click();
      const appliedDetail = page.getByRole("dialog", { name: tr("detailTitle"), exact: true });
      await expect(appliedDetail.getByText(tr("status.applied"), { exact: true })).toBeVisible();
      await expect(appliedDetail.getByText(reason, { exact: true }).filter({ visible: true })).toBeVisible();
      for (const stream of [false, true]) {
        const response = await page.request.post(GATEWAY + "/v1/chat/completions", { headers: { Authorization: "Bearer " + key }, data: { model, messages: [{ role: "user", content: "Use the approved allowance for this request." }], stream } });
        expect(response.status(), await response.text()).toBe(200);
        if (stream) expect(await response.text()).toContain("[DONE]");
      }
      await scan("budget-cycles/scan");
      let periods = await approvalRequest(page.request, worker.headers, "GET /budget-cycles/periods?organization_id=" + primary.org);
      expect(periods.periods).toHaveLength(1);
      expect(periods.periods[0]).toMatchObject({ total_budget: 200, adjustment: 100, requests: 2 });
      expect(periods.periods[0].spend).toBeCloseTo(0.24, 8);
      await clock("second");
      await scan("budget-cycles/scan");
      periods = await approvalRequest(page.request, worker.headers, "GET /budget-cycles/periods?organization_id=" + primary.org);
      const renewed = periods.periods.find((period: { start_at: string }) => new Date(period.start_at).toISOString() === "2027-03-15T00:00:00.000Z");
      expect(renewed).toMatchObject({ total_budget: 100, adjustment: 0, spend: 0 });

      // 团队仍累计保留上一期0.24美元消费，留0.25美元避免设置限额本身违规；空间仍不足新增25美元。
      await approvalRequest(page.request, adminHeaders, "POST /team/update", { team_id: primary.team, max_budget: 190.25 });
      await openApprovals(primary.org);
      const blockedReason = "Parent capacity check after cycle renewal.";
      let blocked = await submit(125, blockedReason);
      await signIn(reviewer);
      await openApprovals(primary.org);
      await page.getByRole("tab", { name: tr("inbox"), exact: true }).click();
      await openRequest(blockedReason);
      blocked = await command(blocked, "approve", "The request is valid but parent capacity must remain enforced.");
      expect(blocked.status).toBe("execution_failed");
      expect(blocked.failure_code).toBe("budget_cycle_allocation");
      const failureDetail = page.getByRole("dialog", { name: tr("detailTitle"), exact: true });
      await expect(failureDetail.getByText(tr("failure"), { exact: true })).toBeVisible();
      await expect(failureDetail.getByText(tr("status.execution_failed"), { exact: true })).toBeVisible();
      await approvalRequest(page.request, adminHeaders, "POST /team/update", { team_id: primary.team, max_budget: 215.25 });
      blocked = await command(blocked, "retry", "The administrator increased the team limit explicitly.");
      expect(blocked.status).toBe("applied");
      const afterRetry = await approvalRequest(page.request, worker.headers, "GET /user/info?user_id=" + worker.id);
      expect(afterRetry.user_info.max_budget).toBe(125);
      expect(afterRetry.user_info.spend).toBe(0);
      // 使用已登录的审批人校验历史消息，不通过重新登录或重新投递掩盖权限变化。
      await scan("quota-approvals/dispatch");
      const reminders = await approvalRequest(page.request, reviewer.headers, "GET /notifications?type=quota_approval");
      expect(reminders.total).toBeGreaterThan(0);
      const oldId = reminders.items[0].id;
      const originalRead = reminders.items[0].read;
      /** 根据本次是否有组织访问权检查审批分类和旧 ID 操作；仅撤权时尝试写入，恢复后核对原始状态未变。 */
      const checkInbox = async (allowed: boolean) => {
        await stableGoto(page, "/message-center");
        await page.getByRole("group", { name: translate(locale, "notifications.category") })
          .getByRole("button", { name: category, exact: true }).click();
        if (!allowed) {
          await expect(page.getByText(translate(locale, "notifications.emptyCategory", { category }), { exact: true })).toBeVisible();
          await expect(page.getByRole("link", { name: tr("notificationLink"), exact: true })).toHaveCount(0);
          const deniedRead = await page.request.post(GATEWAY + "/notifications/read", { headers: reviewer.headers, data: { id: oldId } });
          expect(deniedRead.status(), "撤权后凭旧消息 ID 不得修改已读状态").toBe(404);
          return;
        }
        await expect(page.getByRole("list", { name: category, exact: true })).toContainText(tr("notificationTitle"));
        const restored = await approvalRequest(page.request, reviewer.headers, "GET /notifications?type=quota_approval");
        expect(restored.total).toBe(reminders.total);
        expect(restored.items[0]).toMatchObject({ id: oldId, read: originalRead });
      };
      await approvalRequest(page.request, adminHeaders, "POST /team/member_delete", { team_id: primary.team, user_id: reviewer.id });
      await checkInbox(false);
      await approvalRequest(page.request, adminHeaders, "POST /team/member_add", { team_id: primary.team, member: { user_email: reviewer.email, role: "member" } });
      await checkInbox(true);
      await approvalRequest(page.request, adminHeaders, "PATCH /organization/update", { organization_id: primary.org, status: "blocked" });
      try {
        await checkInbox(false);
      } finally {
        await approvalRequest(page.request, adminHeaders, "PATCH /organization/update", { organization_id: primary.org, status: "active" });
      }
      await checkInbox(true);
      recordPage("/monthly-forms", "pass");
      recordPage("/message-center", "pass");
    } finally {
      const failures: string[] = [];
      for (const key of resources.keys) { const result = await page.request.post(GATEWAY + "/key/delete", { headers: adminHeaders, data: { keys: [key] } }); if (result.status() !== 200) failures.push("key: " + result.status()); }
      for (const id of resources.models) { const result = await page.request.post(GATEWAY + "/model/delete", { headers: adminHeaders, data: { id } }); if (result.status() !== 200) failures.push("model: " + result.status()); }
      for (const user of resources.users.reverse()) { const result = await page.request.post(GATEWAY + "/user/delete", { headers: adminHeaders, data: { user_id: user.id } }); if (result.status() !== 200) failures.push("user: " + result.status()); }
      for (const team_id of resources.teams.reverse()) { const result = await page.request.post(GATEWAY + "/team/delete", { headers: adminHeaders, data: { team_id } }); if (result.status() !== 200) failures.push("team: " + result.status()); }
      for (const organization_id of resources.organizations.reverse()) { const result = await page.request.delete(GATEWAY + "/organization/delete", { headers: adminHeaders, data: { organization_id } }); if (result.status() !== 200) failures.push("organization: " + result.status()); }
      expect(failures, "审批验收资源必须清理成功").toEqual([]);
    }
  });
}
