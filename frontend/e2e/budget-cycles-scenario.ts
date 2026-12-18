import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { GATEWAY, MASTER, UPSTREAM, login, loginAdmin, sessionBearer, stableGoto } from "./helpers";
import { recordPage } from "./report";
import { translate, type Locale } from "../src/i18n/translate";

type CycleEmployee = { id: string; name: string; email: string; password: string };

/** 发送真实网关请求并校验契约；创建前置与读取数据面均走HTTP，不mock授权或账单，数据随本例清理。 */
async function cycleRequest(api: APIRequestContext, headers: Record<string, string>, route: string, data?: unknown) {
  const method = data === undefined ? "GET" : "POST";
  const response = await api.fetch(GATEWAY + route, { headers, method, data });
  expect(response.status(), `${method} ${route}: ${await response.text()}`).toBe(200);
  return response.json();
}

/** 从真实下载的XLSX读取所有工作表；返回二维单元格数组，不执行公式、不落盘、不依赖额外Python包。 */
function cycleWorkbook(bytes: Buffer): string[][][] {
  return JSON.parse(execFileSync("python3", ["-c", "import sys,io,zipfile,json,xml.etree.ElementTree as E\nz=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))\nn={'m':'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}\na=[]\nfor name in sorted(v for v in z.namelist() if v.startswith('xl/worksheets/sheet') and v.endswith('.xml')):\n r=E.fromstring(z.read(name));a.append([[c.findtext('m:is/m:t',default='',namespaces=n) if c.get('t')=='inlineStr' else c.findtext('m:v',default='',namespaces=n) for c in row] for row in r.findall('m:sheetData/m:row',n)])\nprint(json.dumps(a))"], { input: bytes, encoding: "utf8" }));
}

/** 等待页面动作触发的真实写入并返回JSON；只按稳定接口路径/方法匹配，失败附上后台错误正文。 */
async function cycleSave(page: Page, route: string, method: string, action: () => Promise<void>) {
  const result = page.waitForResponse(response => new URL(response.url()).pathname.endsWith(route) && response.request().method() === method);
  await action();
  const response = await result;
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}

/** 注册中英文组织周期完整闭环：手动排期/历史续期策略/成员覆盖/当期调整、真实普通与SSE计费及自然月跨周期Excel。
 * 验证新周期入口、原有表单编辑、历史周期切换、导出对话框和员工可见范围。前置私有PG、浏览器和本地供应商；专属_test.go时钟只推进额度，不改变认证。finally删自建资源，脚本回收schema。
 */
export function registerBudgetCyclesScenario(locale: Locale) {
  test("budget cycles activate adjust expire and export " + locale, async ({ page }) => {
    test.setTimeout(180_000);
    page.setDefaultTimeout(15_000);
    const tr = (key: string, values?: Record<string, string | number>) => translate(locale, "budgetCycles." + key, values);
    const mt = (key: string, values?: Record<string,string|number>) => translate(locale, "monthlyForms." + key,values);
    const reportLabels = JSON.parse(await fs.readFile(path.resolve(__dirname, `../../internal/gateway/identity/monthly_messages.${locale}.json`), "utf8")) as Record<string, string>;
    const resources = { organizations: [] as string[], teams: [] as string[], users: [] as CycleEmployee[], keys: [] as string[], models: [] as string[] };
    const prefix = `cycle-${locale}-${Date.now()}`;
    const control = JSON.parse(await fs.readFile(path.join(process.env.E2E_RUN_DIR!, "enterprise-fixture.json"), "utf8")).control;
    await loginAdmin(page);
    await page.getByRole("button", { name: locale === "en" ? "English" : "中文", exact: true }).click();
    const adminHeaders = { Authorization: "Bearer " + await sessionBearer(page) };

    /** 推进本例可控周期时间；扫描单独触发，避免后台未运行被夹具默默代劳。 */
    const clock = async (state: string) => { const response = await page.request.post(control + "/budget-cycles/clock", { data: { state } }); expect(response.status(), await response.text()).toBe(200); };
    /** 创建隔离组织和团队；参数为名字，返回ID，立刻登记清理以覆盖后续失败路径。 */
    const scope = async (suffix: string) => {
      const org = await cycleRequest(page.request, adminHeaders, "/organization/new", { organization_alias: prefix + suffix }); resources.organizations.push(org.organization_id);
      const team = await cycleRequest(page.request, adminHeaders, "/team/new", { organization_id: org.organization_id, team_alias: prefix + suffix + "-team" }); resources.teams.push(team.team_id);
      return { org: org.organization_id as string, team: team.team_id as string };
    };
    /** 创建普通本地员工，不传organization_id以免误授组织管理员；无工号也能使用通用周期。 */
    const employee = async (team: string, name: string) => {
      const user: CycleEmployee = { id: "", name: "原始员工 " + name, email: `${prefix}-${name}@example.invalid`.toLowerCase(), password: "cycle-e2e-password" };
      const userInput = { team_id: team, user_alias: user.name, user_email: user.email, password: user.password, user_role: "internal_user", max_budget: 30 };
      const created = await cycleRequest(page.request, adminHeaders, "/user/new", userInput);
      user.id = created.user_id; resources.users.push(user); return user;
    };

    try {
      await clock("initial");
      const primary = await scope("-alpha"), foreign = await scope("-beta");
      const worker = await employee(primary.team, "worker"), silent = await employee(primary.team, "silent"), outsider = await employee(foreign.team, "outsider");
      const model = prefix + "-chat";
      const createdModel = await cycleRequest(page.request, adminHeaders, "/model/new", {
        model_name: model, litellm_params: { model, custom_llm_provider: "openai", api_base: UPSTREAM, api_key: "sk-fake", input_cost_per_token: 0.01, output_cost_per_token: 0.02 },
        model_info: { transport: "bypass_openai_chat", pricing_source: "manual", endpoint_types: ["chat"] },
      }); resources.models.push(createdModel.model_info.id);
      const workerLogin = await cycleRequest(page.request, {}, "/v2/login", { username: worker.email, password: worker.password });
      const workerHeaders = { Authorization: "Bearer " + (workerLogin.token || workerLogin.key) };
      const keyData = await cycleRequest(page.request, workerHeaders, "/key/generate", { team_id: primary.team, key_alias: prefix + "-key", models: [model] });
      const key = keyData.key || keyData.token; resources.keys.push(key);
      const desktop = page.viewportSize();
      // 新版组织只通过页面手动排期。用独立组织验证预览失效、北京时间和两期连续保存，避免影响下方旧策略账单。
      await stableGoto(page, "/monthly-forms");
      const organization = page.getByRole("combobox", { name: mt("organization"), exact: true });
      await organization.selectOption(foreign.org);
      await page.getByRole("tab", { name: mt("studio.calendar"), exact: true }).click();
      try {
        await page.setViewportSize({ width: 390, height: 830 });
        const mainTabs = page.getByRole("tablist", { name: mt("title"), exact: true });
        for (const tab of await mainTabs.getByRole("tab").all()) {
          await tab.scrollIntoViewIfNeeded();
          await expect(tab).toBeInViewport({ ratio: 0.99 });
        }
        await expect(page.getByLabel(tr("enabled"), { exact: true })).toHaveCount(0);
        for (const month of ["02", "03"]) {
          await page.getByRole("button", { name: mt("studio.manualCreate"), exact: true }).click();
          const save = page.getByRole("button", { name: mt("studio.saveWindow"), exact: true });
          const endField = page.getByLabel(mt("studio.manualTo"), { exact: true });
          const end = month === "02" ? "03" : "04";
          await page.getByLabel(mt("studio.manualFrom"), { exact: true }).fill(`2030-${month}-15T08:00`);
          await endField.fill(`2030-${end}-15T08:01`);
          await expect(save).toBeDisabled();
          const preview = await cycleSave(page, "/budget-cycles/preview", "POST", () => page.getByRole("button", { name: tr("preview"), exact: true }).click());
          expect(preview.can_apply).toBe(true);
          expect(new Date(preview.effective_at).toISOString()).toBe(`2030-${month}-15T00:00:00.000Z`);
          await expect(save).toBeEnabled();
          await endField.fill(`2030-${end}-15T08:00`);
          await expect(save).toBeDisabled();
          await cycleSave(page, "/budget-cycles/preview", "POST", () => page.getByRole("button", { name: tr("preview"), exact: true }).click());
          await cycleSave(page, "/budget-cycles", "PUT", () => save.click());
          await expect(page.getByText(mt("studio.manualSaved"), { exact: true })).toBeVisible();
        }
        await expect(page.getByRole("button", { name: mt("studio.manualEdit"), exact: true })).toHaveCount(2);
      } finally {
        if (desktop) await page.setViewportSize(desktop);
      }
      // 自动续期和提前开通已移出新建流程，使用原有 HTTP 契约准备升级前的数据，随后从真实页面编辑和发布。
      const policy = {
        organization_id: primary.org, schedule: { day: 15, hour: 0, minute: 0, timezone: "UTC" }, default_budget: 100,
        user_ids: [worker.id, silent.id], overrides: [{ user_id: silent.id, budget: 50 }], revision: 0, enabled: true,
      };
      /** 用管理员会话更新本例的旧策略。入参是启用状态及当前版本，返回保存后的策略，
       * 预览受阻或服务端拒绝时直接使测试失败，和组织一起由本例回收。 */
      const saveLegacyPolicy = async (enabled: boolean, revision: number) => {
        const data = { ...policy, enabled, revision };
        const preview = await cycleRequest(page.request, adminHeaders, "/budget-cycles/preview", data);
        expect(preview.can_apply).toBe(true);
        if (enabled) expect(new Date(preview.effective_at).toISOString()).toBe("2027-02-15T00:00:00.000Z");
        const result = await page.request.put(GATEWAY + "/budget-cycles", { headers: adminHeaders, data });
        expect(result.status(), await result.text()).toBe(200);
        return (await result.json()).policy;
      };
      const savedPolicy = await saveLegacyPolicy(true, 0);
      const before = await cycleRequest(page.request, adminHeaders, "/user/info?user_id=" + worker.id);
      expect(before.user_info.max_budget).toBe(30); expect(before.user_info.spend).toBe(0);
      const early = { organization_id: primary.org, user_ids: [silent.id], revision: savedPolicy.revision };
      const bridge = await cycleRequest(page.request, adminHeaders, "/budget-cycles/bridge", early);
      expect(bridge.periods.map((p: { user_id: string }) => p.user_id)).toEqual([silent.id]);
      await cycleRequest(page.request, adminHeaders, "/budget-cycles/bridge", {
        ...early, reason: "Early access for a new member", token: bridge.token,
      });
      const original = await cycleRequest(page.request, adminHeaders, "/monthly-forms", {
        organization_id: primary.org, title: "Legacy draft", month: "2027-04", timezone: "UTC",
        opens_at: "2026-01-01T00:00:00Z", closes_at: "2027-04-01T00:00:00Z",
        period_start: "2027-04-01T00:00:00Z", period_end: "2027-05-01T00:00:00Z",
        options: [{ id: "company", label: "Company gateway", amount_usd: 1000 }, { id: "reimbursement", label: "Reimbursement", amount_usd: 0 }],
        default_option_id: "company", team_ids: [], user_ids: [], revision: 0,
      });
      await organization.selectOption(primary.org);
      await page.getByRole("tab", { name: mt("collection"), exact: true }).click();
      await page.getByRole("button", { name: mt("editForm"), exact: true }).click();
      const formEditor = page.getByRole("dialog", { name: mt("editForm"), exact: true });
      await formEditor.getByLabel(mt("titleField"), { exact: true }).fill("Keep the original title 中文");
      await formEditor.getByLabel(mt("closesAt"), { exact: true }).fill("2027-04-01T00:00");
      await formEditor.getByRole("button", { name: tr("reusePeriod"), exact: true }).click();
      await expect(formEditor.getByText(tr("reuseDone"), { exact: true })).toBeVisible();
      await expect(formEditor.getByLabel(mt("periodStart"), { exact: true })).toHaveValue(/^2027-02-15T00:00/);
      await expect(formEditor.getByLabel(mt("periodEnd"), { exact: true })).toHaveValue(/^2027-03-15T00:00/);
      await expect(formEditor.getByLabel(mt("closesAt"), { exact: true })).toHaveValue(/^2027-02-15T00:00/);
      await expect(formEditor.getByLabel(mt("titleField"), { exact: true })).toHaveValue("Keep the original title 中文");
      await formEditor.getByRole("radio",{name:new RegExp(mt("linked"))}).check();
      await expect(formEditor.getByText(mt("memberScope"), {exact:false})).toBeVisible();
      await formEditor.getByRole("radio", {name:mt("studio.scopePeople"), exact:true}).check();
      await formEditor.getByRole("checkbox",{name:new RegExp(worker.email)}).check();
      await formEditor.getByLabel(mt("opensAt"),{exact:true}).fill("2026-01-01T00:00");
      await formEditor.getByLabel(mt("closesAt"),{exact:true}).fill("2026-01-09T00:00");
      await formEditor.getByLabel(mt("optionAmount",{index:1}),{exact:true}).fill("80");
      await formEditor.getByLabel(mt("optionReimburse",{index:1}),{exact:true}).fill("20");
      const {form}=await cycleSave(page,"/monthly-forms/"+original.form.id,"PUT",()=>formEditor.getByRole("button",{name:mt("saveDraft"),exact:true}).click());
      expect(form.options[0]).toMatchObject({amount_usd:80,reimbursement_usd:20});
      await page.getByRole("button",{name:mt("publish"),exact:true}).click();
      const publishing=page.getByRole("dialog");
      await expect(publishing.getByText(mt("planScope",{count:1}))).toBeVisible();
      await cycleSave(page,"/monthly-forms/"+form.id+"/publish","POST",()=>publishing.getByRole("button",{name:mt("publish"),exact:true}).click());
      // 真实的单人发放名单须在两种语言下都能定位原组织和团队，不丢失当前的勾选与表单。
      const budgetCheck=page.getByRole("region",{name:tr("launch.capacity"),exact:true});
      await expect(page.getByText(mt("benefits.count",{count:1}),{exact:true}).first()).toBeVisible();
      const orgLink=budgetCheck.getByRole("link",{name:tr("launch.orgDetail"),exact:true});
      const teamLink=budgetCheck.getByRole("link",{name:tr("launch.teamDetail",{team:prefix+"-alpha-team"}),exact:true});
      await expect(orgLink).toHaveAttribute("href",new RegExp("organizations\\?org="+encodeURIComponent(primary.org)+"$"));
      await expect(teamLink).toHaveAttribute("href",new RegExp("teams\\?team="+encodeURIComponent(primary.team)+"$"));
      await expect(teamLink).toHaveAttribute("target","_blank");
      await page.getByLabel(mt("benefits.pickAll"),{exact:true}).check();
      await page.getByRole("button",{name:new RegExp(mt("benefits.confirm"))}).click();
      const confirm=page.getByRole("dialog");
      await confirm.getByLabel(mt("benefits.reason"),{exact:true}).fill("Approved for one cycle only");
      await cycleSave(page,"/monthly-forms/"+form.id+"/benefits","POST",()=>confirm.getByRole("button",{name:mt("benefits.confirm"),exact:true}).click());
      await expect(page.getByText(mt("benefits.scheduled"),{exact:true})).toBeVisible();
      if(process.env.XHUB_BENEFIT_REPORT)await page.screenshot({path:path.join(process.env.XHUB_BENEFIT_REPORT,"benefits-"+locale+".png"),fullPage:true});
      await page.getByRole("tab", { name: mt("studio.issueTab"), exact: true }).click();

      /** 真实调用本地供应商；普通/SSE均核对终态，账单由生产管道入库，不使用直接插入usage fixture。 */
      const call = async (stream: boolean, prompt: string) => {
        const response = await page.request.post(GATEWAY + "/v1/chat/completions", { headers: { Authorization: "Bearer " + key }, data: { model, messages: [{ role: "user", content: prompt }], stream } });
        expect(response.status(), await response.text()).toBe(200); if (stream) expect(await response.text()).toContain("[DONE]");
        const scan = await page.request.post(control + "/budget-cycles/scan"); expect(scan.status(), await scan.text()).toBe(200);
      };
      await clock("first"); await call(false, "Charge this ordinary request to the first monthly period.");
      const actual=await cycleRequest(page.request,workerHeaders,"/monthly-forms/"+form.id+"/benefits");
      expect(actual.rows).toHaveLength(1);
      expect(actual.rows[0]).toMatchObject({state:"applied",base:80,total:80});

      // 已有真实账单时申请改为零，管理端要能拒绝，且批准入口被禁用；原基础额度与账单均保留。
      const benefitsPath="/monthly-forms/"+form.id+"/benefits";
      await cycleRequest(page.request,workerHeaders,benefitsPath,{action:"request",option:"reimbursement",reason:"Switch after a charged request",versions:{[worker.id]:actual.rows[0].version}});
      await page.getByRole("tab",{name:mt("collection"),exact:true}).click();
      await expect(page.getByText(mt("benefits.exception"),{exact:true})).toBeVisible();
      await expect(page.getByRole("button",{name:mt("benefits.approve"),exact:true})).toBeDisabled();
      await page.getByRole("button",{name:mt("benefits.reject"),exact:true}).click();
      const refusal=page.getByRole("dialog");
      await refusal.getByLabel(mt("benefits.reason"),{exact:true}).fill("The current period already has a charge");
      await cycleSave(page,benefitsPath,"POST",()=>refusal.getByRole("button",{name:mt("benefits.reject"),exact:true}).click());
      const restored=await cycleRequest(page.request,workerHeaders,benefitsPath);
      expect(restored.rows[0]).toMatchObject({decision:"rejected",state:"applied",base:80,total:80});
      expect(restored.rows[0].spend).toBeGreaterThan(0);
      await page.getByRole("tab", { name: mt("studio.issueTab"), exact: true }).click();

      await page.getByRole("button", { name: mt("studio.ledger"), exact: true }).click();
      await page.getByRole("button", { name: tr("refresh"), exact: true }).click();
      const workerRow = page.getByRole("row").filter({ hasText: worker.email });
      await expect(workerRow).toBeVisible();
      // 即使邮箱很长，成员、当期金额与操作也应在同一视图中可达，不能依赖横向拖动找按钮。
      try {
        await page.setViewportSize({ width: 390, height: 830 });
        const adjust = workerRow.getByRole("button", { name: tr("adjust"), exact: true });
        await adjust.scrollIntoViewIfNeeded();
        await expect(adjust).toBeInViewport({ ratio: 0.99 });
        expect(await workerRow.evaluate((row) => row.scrollWidth <= row.clientWidth)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      } finally {
        if (desktop) await page.setViewportSize(desktop);
      }
      await workerRow.getByRole("button", { name: tr("adjust"), exact: true }).click();
      const dialog = page.getByRole("dialog", { name: tr("adjustTitle", { name: worker.name }), exact: true });
      await dialog.getByLabel(tr("targetBudget"), { exact: true }).fill("125");
      await dialog.getByLabel(tr("adjustReason"), { exact: true }).fill("Approved 中文说明 for this period only.");
      const adjustmentRequest = page.waitForResponse(response => new URL(response.url()).pathname.endsWith("/adjustments") && response.request().method() === "POST");
      await dialog.getByRole("button", { name: tr("adjustSave"), exact: true }).click();
      const adjusted = await adjustmentRequest; expect(adjusted.status(), await adjusted.text()).toBe(200);
      await expect(dialog).toBeHidden(); await expect(page.getByText(tr("adjusted"), { exact: true })).toBeVisible();
      await clock("first_late"); await call(true, "Charge this streamed March request to the earlier budget period.");
      await clock("second"); await call(false, "Charge this March request to the renewed base allowance.");
      const periods = await cycleRequest(page.request, adminHeaders, "/budget-cycles/periods?organization_id=" + primary.org, undefined);
      const workerPeriods = periods.periods.filter((period: { user_id: string }) => period.user_id === worker.id);
      expect(workerPeriods).toHaveLength(2);
      const newest = workerPeriods.find((period: { start_at: string }) => new Date(period.start_at).toISOString() === "2027-03-15T00:00:00.000Z");
      const previous = workerPeriods.find((period: { start_at: string }) => new Date(period.start_at).toISOString() === "2027-02-15T00:00:00.000Z");
      expect(newest).toMatchObject({ total_budget: 100, adjustment: 0, requests: 1 }); expect(newest.spend).toBeCloseTo(0.12, 8);
      expect(previous).toMatchObject({ total_budget: 125, adjustment: 45, requests: 2 }); expect(previous.spend).toBeCloseTo(0.24, 8);
      await page.getByRole("button", { name: tr("refresh"), exact: true }).click();
      // 周期明细按窗口切换；核对当期和历史只各自显示一条本人记录。
      const windows = page.getByRole("combobox", { name: mt("studio.periodRange"), exact: true });
      await expect(windows.getByRole("option")).toHaveCount(3);
      await windows.selectOption({ index: 1 });
      await expect(workerRow).toHaveCount(1);
      await expect(workerRow).toContainText("125.00");
      await windows.selectOption({ index: 0 });
      await expect(workerRow).toContainText("100.00");
      // 导出自然月跨两个额度周期；周期限额分别列出125和100，三月真实用量只有两次，不能把整期三次算进来。
      await page.getByRole("button", { name: tr("exportTitle"), exact: true }).click();
      const reportDialog = page.getByRole("dialog", { name: tr("exportTitle"), exact: true });
      await expect(reportDialog).toBeVisible();
      await page.getByLabel(tr("exportStart"), { exact: true }).fill("2027-03-01T00:00");
      await page.getByLabel(tr("exportEnd"), { exact: true }).fill("2027-04-01T00:00");
      const downloadPending = page.waitForEvent("download", { timeout: 15_000 });
      await page.getByRole("button", { name: tr("exportDownload"), exact: true }).click();
      const downloaded = await downloadPending, downloadedPath = await downloaded.path(); expect(downloadedPath).toBeTruthy();
      const sheets = cycleWorkbook(await fs.readFile(downloadedPath!)); expect(sheets).toHaveLength(4);
      const emailColumn = sheets[1][0].indexOf(reportLabels.email), limitColumn = sheets[1][0].indexOf(reportLabels.total_budget);
      expect(emailColumn).toBeGreaterThanOrEqual(0); expect(limitColumn).toBeGreaterThanOrEqual(0);
      const allowanceRows = sheets[1].slice(1).filter(row => row[emailColumn] === worker.email);
      expect(allowanceRows).toHaveLength(2); expect(allowanceRows.map(row => row[limitColumn]).sort()).toEqual(["100", "125"]);
      expect(sheets.flat(2).join("\n")).toContain("Approved 中文说明 for this period only.");
      expect(sheets.flat(2).join("\n")).toContain(silent.email); expect(sheets.flat(2).join("\n")).not.toContain(outsider.email);
      const usageRows = sheets[2].slice(1).filter(row => row[1] === worker.id);
      expect(usageRows).toHaveLength(2);
      for (const row of usageRows) { expect(row.slice(-4, -1)).toEqual(["1", "8", "2"]); expect(Number(row.at(-1))).toBeCloseTo(0.12, 8); }
      // 快照按钮可见证明跨源浏览器成功读到报表元数据；先断言按钮，失败仍留足资源清理时间。
      await expect(page.getByRole("button", { name: tr("exportSnapshot"), exact: true })).toBeVisible();
      const snapshotDownload = page.waitForEvent("download", { timeout: 15_000 });
      await page.getByRole("button", { name: tr("exportSnapshot"), exact: true }).click();
      const snapshotFile = await (await snapshotDownload).path(); expect(snapshotFile).toBeTruthy();
      expect(cycleWorkbook(await fs.readFile(snapshotFile!))).toEqual(sheets);
      await page.keyboard.press("Escape");
      await expect(reportDialog).toBeHidden();
      await page.keyboard.press("Escape");
      // 员工页面只能查看自身，不因参与表单而获得设置、调整或财务导出权限。
      await login(page, worker.email, worker.password, locale);
      // login仅提交表单；必须等真实会话进入控制台，不能用下一次导航打断登录响应。
      await expect(page.getByRole("complementary").getByRole("link", { name: translate(locale, "nav.apiKeys"), exact: true })).toBeVisible();
      await stableGoto(page, "/monthly-forms");
      await page.getByRole("button", { name: mt("studio.ledger"), exact: true }).click();
      await expect(page.getByRole("tab", { name: tr("settings"), exact: true })).toHaveCount(0);
      await expect(page.getByRole("button", { name: tr("adjust"), exact: true })).toHaveCount(0);
      await expect(page.getByText(tr("exportTitle"), { exact: true })).toHaveCount(0);
      await expect(page.getByRole("region", { name: tr("ownTitle"), exact: true })).toBeVisible();
      const unauthorized = await page.request.get(GATEWAY + `/budget-cycles/export?organization_id=${primary.org}&start=2027-03-01T00:00:00Z&end=2027-04-01T00:00:00Z`, { headers: workerHeaders }); expect(unauthorized.status()).toBe(403);
      // 停止续期后先到期，再显式转回累计预算；不能静默恢复旧上限，也不能清除已经消费的金额。
      await login(page, "admin", MASTER, locale);
      await expect(page.getByRole("complementary").getByRole("link", { name: translate(locale, "nav.apiKeys"), exact: true })).toBeVisible();
      await stableGoto(page, "/monthly-forms");
      await page.getByRole("combobox", { name: mt("organization"), exact: true }).selectOption(primary.org);
      await saveLegacyPolicy(false, savedPolicy.revision);
      await page.getByRole("tab", { name: mt("studio.issueTab"), exact: true }).click();
      await clock("third");
      const expired = await page.request.post(GATEWAY + "/v1/chat/completions", { headers: { Authorization: "Bearer " + key }, data: { model, messages: [{ role: "user", content: "An expired allowance must remain blocked." }] } });
      expect(expired.status(), await expired.text()).toBe(429);
      expect((await expired.json()).error.code).toBe("budget_cycle_not_ready");
      const stopped = await cycleRequest(page.request, adminHeaders, "/user/info?user_id=" + worker.id);
      await page.getByRole("button", { name: mt("studio.ledger"), exact: true }).click();
      await page.getByRole("button", { name: tr("refresh"), exact: true }).click();
      const releaseRow = page.getByRole("row").filter({ hasText: worker.email }).filter({ has: page.getByRole("button", { name: tr("release"), exact: true }) });
      await releaseRow.getByRole("button", { name: tr("release"), exact: true }).click();
      const releaseDialog = page.getByRole("dialog", { name: tr("releaseTitle", { name: worker.name }), exact: true });
      await releaseDialog.getByLabel(tr("releaseAmount"), { exact: true }).fill("30");
      await releaseDialog.getByLabel(tr("adjustReason"), { exact: true }).fill("Return to cumulative accounting without discarding recorded spending.");
      await cycleSave(page, `/budget-cycles/members/${worker.id}/release`, "POST", () => releaseDialog.getByRole("button", { name: tr("release"), exact: true }).click());
      await expect(releaseDialog).toBeHidden();
      const released = await cycleRequest(page.request, adminHeaders, "/user/info?user_id=" + worker.id);
      expect(released.user_info.max_budget).toBe(30); expect(released.user_info.spend).toBe(stopped.user_info.spend);
      await call(false, "Use the remaining cumulative allowance after the explicit transition.");
      const cumulative = await cycleRequest(page.request, adminHeaders, "/user/info?user_id=" + worker.id);
      expect(cumulative.user_info.spend).toBeCloseTo(stopped.user_info.spend + 0.12, 8);
      recordPage("/monthly-forms", "pass");
    } finally {
      const failures: string[] = [];
      for (const key of resources.keys) { const result = await page.request.post(GATEWAY + "/key/delete", { headers: adminHeaders, data: { keys: [key] } }); if (result.status() !== 200) failures.push("key: " + result.status()); }
      for (const id of resources.models) { const result = await page.request.post(GATEWAY + "/model/delete", { headers: adminHeaders, data: { id } }); if (result.status() !== 200) failures.push("model: " + result.status()); }
      for (const user of resources.users.reverse()) { const result = await page.request.post(GATEWAY + "/user/delete", { headers: adminHeaders, data: { user_id: user.id } }); if (result.status() !== 200) failures.push("user: " + result.status()); }
      for (const team_id of resources.teams.reverse()) { const result = await page.request.post(GATEWAY + "/team/delete", { headers: adminHeaders, data: { team_id } }); if (result.status() !== 200) failures.push("team: " + result.status()); }
      for (const organization_id of resources.organizations.reverse()) { const result = await page.request.delete(GATEWAY + "/organization/delete", { headers: adminHeaders, data: { organization_id } }); if (result.status() !== 200) failures.push("organization: " + result.status()); }
      expect(failures, "周期验收资源必须清理成功").toEqual([]);
    }
  });
}
