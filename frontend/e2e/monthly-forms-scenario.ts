import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { GATEWAY, UPSTREAM, login, loginAdmin, sessionBearer, stableGoto } from "./helpers";
import { recordPage } from "./report";
import { translate, type Locale } from "../src/i18n/translate";

type Employee = { id: string; email: string; name: string; password: string };
type Resources = { organizations: string[]; teams: string[]; users: Employee[]; keys: string[]; models: string[] };

/** 根据客户端、认证头、路径及可选正文访问真实网关，返回解析后的 JSON，非 200 使测试失败。
 * 此场景只用无正文 GET 核对结果和带正文 POST 创建测试数据，所有资源由场景 finally 及 schema 回收。
 */
async function monthlyRequest(api: APIRequestContext, headers: Record<string, string>, path: string, data?: unknown) {
  const method = data === undefined ? "GET" : "POST";
  const response = await api.fetch(GATEWAY + path, { headers, method, data });
  expect(response.status(), `${method} ${path}: ${await response.text()}`).toBe(200);
  return response.json();
}

/** 把绝对时刻转为表单明确标注的上海当地时间输入；参数为 Date，返回浏览器规范化的 datetime-local 值，整分钟省略零秒，避免填入值与控件读回不一致。 */
function monthlyUTC(value: Date): string {
  return new Date(value.getTime()+8*3600000).toISOString().slice(0, 19).replace(/:00$/, "");
}

/** 解包真实下载的 XLSX 并提取工作表单元格；参数为文件字节，返回 UTF-8 文本，不创建临时数据库或连接外部服务。 */
function monthlyXLSXText(bytes: Buffer): string {
  return execFileSync(
    "python3",
    [
      "-c",
      "import sys,io,zipfile,xml.etree.ElementTree as E\nz=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))\nns={'m':'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}\nfor n in z.namelist():\n if n.startswith('xl/worksheets/') or n=='xl/sharedStrings.xml':\n  root=E.fromstring(z.read(n))\n  for c in root.iter():\n   if c.tag.rsplit('}',1)[-1] in ('t','v') and c.text is not None: print(c.text)",
    ],
    { input: bytes, encoding: "utf8" },
  );
}

/** 读取导出数据表的单元格矩阵；参数为真实下载字节，返回包含表头的行，不执行公式或创建临时文件。 */
function monthlyXLSXRows(bytes: Buffer): string[][] {
  return JSON.parse(
    execFileSync(
      "python3",
      [
        "-c",
        "import sys,io,zipfile,json,xml.etree.ElementTree as E\nz=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))\nn={'m':'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}\nr=E.fromstring(z.read('xl/worksheets/sheet2.xml'))\nprint(json.dumps([[c.findtext('m:is/m:t',default='',namespaces=n) if c.get('t')=='inlineStr' else c.findtext('m:v',default='',namespaces=n) for c in row] for row in r.findall('m:sheetData/m:row',n)]))",
      ],
      { input: bytes, encoding: "utf8" },
    ),
  );
}

/** 等待一次真实保存响应；参数为页面、路由后缀和触发动作，返回 JSON 数据，失败显示接口正文。
 * 表单、答卷和补录 UI 流程共用，不通过静态状态或 mock 判定成功。
 */
async function monthlySave(page: Page, suffix: string, action: () => Promise<void>, method: string) {
  const pending = page.waitForResponse(
    (response) => new URL(response.url()).pathname.endsWith(suffix) && response.request().method() === method,
  );
  await action();
  const response = await pending;
  expect(response.status(), await response.text()).toBe(200);
  return response.json();
}

/** 注册月度填报双语完整流程；参数为界面语言，无返回值。
 * 前置真实网关/PG/浏览器及本地模拟上游，覆盖UI建表发布、员工改选、截止拒绝、授权补录、导出与租户隔离。
 * finally 删除自建员工、团队和组织，runner 负责残余私有 schema；下载由 Playwright 临时目录回收。
 */
export function registerMonthlyFormsScenario(locale: Locale) {
  test.use({ actionTimeout: 15_000 });
  test("monthly forms collect revise supplement and export " + locale, async ({ page }) => {
    test.setTimeout(150_000);
    const tr = (key: string, params?: Record<string, string | number>) =>
      translate(locale, `monthlyForms.${key}`, params);
    const resources: Resources = { organizations: [], teams: [], users: [], keys: [], models: [] };
    const prefix = `monthly-${locale}-${Date.now()}`;
    await loginAdmin(page);
    await page.getByRole("button", { name: locale === "en" ? "English" : "中文", exact: true }).click();
    const adminHeaders = { Authorization: "Bearer " + (await sessionBearer(page)) };

    /** 创建本例组织；参数为后缀，返回ID并立即登记清理，失败不会覆盖已有组织。 */
    const createOrg = async (suffix: string) => {
      const row = await monthlyRequest(page.request, adminHeaders, "/organization/new", {
        organization_alias: prefix + suffix,
      });
      resources.organizations.push(row.organization_id);
      return row.organization_id as string;
    };
    /** 创建本例团队；参数为所属组织和名称，返回ID并登记清理，不使用公司已有数据。 */
    const createTeam = async (organization_id: string, suffix: string) => {
      const row = await monthlyRequest(page.request, adminHeaders, "/team/new", {
        organization_id,
        team_alias: prefix + suffix,
      });
      resources.teams.push(row.team_id);
      return row.team_id as string;
    };
    /** 创建普通员工；参数为团队和后缀，返回真实登录资料。仅传团队避免误授组织管理员，由 finally 清理。 */
    const createEmployee = async (team_id: string, suffix: string) => {
      const employee: Employee = {
        id: "",
        email: `${prefix}-${suffix}@example.invalid`.toLowerCase(),
        name: "原始姓名 " + suffix,
        password: "monthly-forms-e2e-password",
      };
      const input = {
        team_id,
        user_email: employee.email,
        user_alias: employee.name,
        password: employee.password,
        user_role: "internal_user",
        max_budget: 100,
      };
      const row = await monthlyRequest(page.request, adminHeaders, "/user/new", input);
      employee.id = row.user_id;
      resources.users.push(employee);
      return employee;
    };
    /** 在原生下拉框选择当前表单；参数为ID，不修改回答，选择后等待题目加载完成。 */
    const selectForm = async (id: string) => {
      await page.getByRole("combobox", { name: tr("selectForm"), exact: true }).selectOption(id);
    };

    try {
      const organization = await createOrg("-alpha");
      const foreignOrg = await createOrg("-beta");
      const team = await createTeam(organization, "-design");
      const otherTeam = await createTeam(organization, "-finance");
      const foreignTeam = await createTeam(foreignOrg, "-outside");
      const worker = await createEmployee(team, "worker");
      const silent = await createEmployee(team, "silent");
      const finance = await createEmployee(otherTeam, "finance");
      const outsider = await createEmployee(foreignTeam, "outsider");
      const title = "Choose your AI benefit " + prefix;
      const description = "Original 中文说明 must stay unchanged";
      const now = new Date();
      const start = new Date(now.getTime() + 86400000);
      // 在隔离浏览器里选用控制台本身作为网关地址，复现同域部署。经真实 Next 代理和网关读取两种列表，
      // 不拦截请求。下次整页跳转前恢复初始地址，使后续员工路径也覆盖常规的分域或 /gw 配置。
      const previousWorker = await page.evaluate(() => localStorage.getItem("litellm_worker_url"));
      await page.evaluate(() => localStorage.setItem("litellm_worker_url", location.origin));
      try {
        const origin = new URL(page.url()).origin;
        /** 仅监听浏览器实际发出的列表请求，参数标记本人或组织视图。验证响应来源、类型与空列表，
         * 避免同名页面的 200 HTML 被误认为成功。由 Playwright 在场景结束时释放监听器。 */
        const expectList = async (mine: boolean, openView: () => Promise<void>) => {
          const [response] = await Promise.all([
            page.waitForResponse((result) => {
              const url = new URL(result.url());
              return url.pathname.endsWith("/monthly-forms") && url.searchParams.get("mine") === String(mine);
            }),
            openView(),
          ]);
          expect(response.status()).toBe(200);
          expect(response.headers()["content-type"]).toContain("application/json");
          expect(new URL(response.url()).origin).toBe(origin);
          expect(new URL(response.url()).pathname).toBe("/gw/monthly-forms");
          expect((await response.json()).forms).toEqual([]);
        };
        // 管理员从收集页进入，显式切换本人视角再返回，验证两个查询都走同源代理。
        await expectList(false, () => stableGoto(page, "/?page=monthly-forms&source=monthly-bookmark"));
        await expect(page).toHaveURL(/\/ui\/monthly-forms\/?\?source=monthly-bookmark$/);
        await expect(page.getByRole("heading", { name: tr("title"), exact: true })).toBeVisible();
        await page.getByRole("combobox", { name: tr("organization"), exact: true }).selectOption(organization);
        await expectList(true, () => page.getByRole("tab", { name: tr("mine"), exact: true }).click());
        await expect(page.getByText(tr("emptyMine"), { exact: true })).toBeVisible();
        await expectList(false, () => page.getByRole("tab", { name: tr("collection"), exact: true }).click());
        await expect(page.getByText(tr("empty"), { exact: true })).toBeVisible();
      } finally {
        await page.evaluate((old) => {
          if (old === null) localStorage.removeItem("litellm_worker_url");
          else localStorage.setItem("litellm_worker_url", old);
        }, previousWorker);
      }
      await page.getByRole("button", { name: tr("newForm"), exact: true }).click();
      const editor = page.getByRole("dialog", { name: tr("newForm"), exact: true });
      await editor.getByLabel(tr("titleField"), { exact: true }).fill(title);
      await editor.getByLabel(tr("descriptionField"), { exact: true }).fill(description);
      // 独立收集不关联周期，服务端应保存北京时间窗口，并从截止时刻生成归档区间。
      await expect(editor.getByLabel(tr("timezone"), { exact: true })).toHaveCount(0);
      await expect(editor.getByLabel(tr("periodStart"), { exact: true })).toHaveCount(0);
      await editor.getByLabel(tr("opensAt"), { exact: true }).fill(monthlyUTC(new Date(now.getTime() - 86400000)));
      await editor.getByLabel(tr("closesAt"), { exact: true }).fill(monthlyUTC(start));
      await editor.getByRole("radio", { name: tr("optionDefault", { index: 1 }), exact: true }).check();
      await editor.getByLabel(tr("optionLabel", { index: 1 }), { exact: true }).fill("Company gateway");
      await editor.getByLabel(tr("optionLabel", { index: 2 }), { exact: true }).fill("工具报销");
      const draft = (
        await monthlySave(
          page,
          "/monthly-forms",
          () => editor.getByRole("button", { name: tr("saveDraft"), exact: true }).click(),
          "POST",
        )
      ).form;
      expect(new Date(draft.period_start).toISOString().slice(0,19)).toBe(start.toISOString().slice(0,19));
      expect(draft).toMatchObject({ studio: true, linked: false, timezone: "Asia/Shanghai", default_option_id: "company" });
      expect(Date.parse(draft.period_start)).toBe(Date.parse(draft.closes_at));
      await expect(editor).toBeHidden();
      await page.getByRole("button", { name: tr("publish"), exact: true }).click();
      const confirmation = page.getByRole("dialog");
      await expect(confirmation.getByText(tr("previewChoice"), {exact:false})).toBeVisible();
      await expect(confirmation.getByText(tr("planScope",{count:3}))).toBeVisible();
      await monthlySave(
        page,
        `/monthly-forms/${draft.id}/publish`,
        () => confirmation.getByRole("button", { name: tr("publish"), exact: true }).click(),
        "POST",
      );
      const beforeEntries = await monthlyRequest(page.request, adminHeaders, `/monthly-forms/${draft.id}/entries`);
      // 平台管理员不属于这两个新建组织，发布应精确包含本组织三个普通员工。
      expect(beforeEntries.entries.map((entry: { user_id: string }) => entry.user_id).sort()).toEqual(
        [worker.id, silent.id, finance.id].sort(),
      );
      expect(beforeEntries.entries.find((entry: { user_id: string }) => entry.user_id === silent.id)).toMatchObject({
        source: "unfilled",
        option_id: "",
        effective_option_id: "company",
      });

      // 经真实UI创建角色、为每个动作选择范围并授权成员；财务本人所属团队不自动扩大范围。
      await page.getByRole("main").getByRole("link", { name: tr("studio.platform"), exact: true }).click();
      await expect(page).toHaveURL(new RegExp("platform-permissions/?" + "[?]organization_id=" + encodeURIComponent(organization)));
      await page.getByRole("button", { name: tr("createRole"), exact: true }).click();
      const roleEditor = page.getByRole("dialog", { name: tr("createRole"), exact: true });
      await roleEditor.getByLabel(tr("roleName"), { exact: true }).fill("Scoped finance");
      for (const action of ["form.read", "entry.read", "entry.supplement", "entry.export", "usage.export"]) {
        const actionName = tr(`permission.${action.replace(".", "_")}`);
        await roleEditor.getByRole("checkbox", { name: actionName, exact: true }).check();
        const scope = roleEditor.getByRole("group", { name: tr("roleScope", { action: actionName }), exact: true });
        // 新角色默认不授予任何团队。显式授予组织只读，写入和导出仍限设计团队。
        if (["form.read", "entry.read"].includes(action)) {
          await scope.getByRole("radio", { name: tr("allTeams"), exact: true }).check();
        } else {
          await scope.getByRole("radio", { name: tr("specificTeams"), exact: true }).check();
          await scope.getByRole("checkbox", { name: prefix + "-design", exact: true }).check();
        }
      }
      const role = (
        await monthlySave(
          page,
          "/monthly-roles",
          () => roleEditor.getByRole("button", { name: tr("saveRole"), exact: true }).click(),
          "POST",
        )
      ).role;
      await expect(roleEditor).toBeHidden();
      // 从旧书签重新进入平台管理，核实同一组织的真实角色和成员操作仍可用。
      await stableGoto(page, "/?page=platform-permissions&organization_id=" + encodeURIComponent(organization));
      await expect(page).toHaveURL(new RegExp("platform-permissions/?[?]organization_id=" + encodeURIComponent(organization)));
      await page
        .getByRole("region", { name: "Scoped finance", exact: true })
        .getByRole("button", { name: tr("assignMembers"), exact: true })
        .click();
      const members = page.getByRole("dialog", { name: tr("assignMembers"), exact: true });
      await members.getByRole("checkbox", { name: new RegExp(finance.email) }).check();
      await monthlySave(
        page,
        `/monthly-roles/${role.id}/members`,
        () => members.getByRole("button", { name: tr("saveMembers"), exact: true }).click(),
        "PUT",
      );
      await expect(members).toBeHidden();

      await login(page, worker.email, worker.password, locale);
      await expect(page.getByRole("link", { name: tr("title"), exact: true })).toBeVisible();
      await stableGoto(page, "/monthly-forms");
      // 普通员工只查本人权限，不显示角色维护入口。两个语言版本均检查组织管理员申请指引。
      await page.getByText(tr("ownAccess"), {exact:true}).click();
      await expect(page.getByText(tr("ownHelp"), {exact:true})).toBeVisible();
      await expect(page.getByRole("link", { name: tr("studio.platform"), exact: true })).toHaveCount(0);
      await selectForm(draft.id);
      await expect(page.getByText(title, { exact: true })).toBeVisible();
      await expect(page.getByText(description, { exact: true })).toBeVisible();
      await page.getByRole("radio", { name: /工具报销/ }).check();
      await monthlySave(
        page,
        `/monthly-forms/${draft.id}/response`,
        () => page.getByRole("button", { name: tr("saveChoice"), exact: true }).click(),
        "PUT",
      );
      await page.getByRole("radio", { name: /Company gateway/ }).check();
      await monthlySave(
        page,
        `/monthly-forms/${draft.id}/response`,
        () => page.getByRole("button", { name: tr("saveChoice"), exact: true }).click(),
        "PUT",
      );
      const workerHeaders = { Authorization: "Bearer " + (await sessionBearer(page)) };
      const detail = await monthlyRequest(page.request, workerHeaders, `/monthly-forms/${draft.id}`);
      expect(detail.my_entry).toMatchObject({ effective_option_id: "company", source: "self", revision: 2 });
      const workerData = await monthlyRequest(page.request, adminHeaders, `/user/info?user_id=${worker.id}`);
      expect(workerData.user_info.max_budget).toBe(100);
      expect(workerData.user_info.user_alias).toBe(worker.name);
      // 真正切换语言核对动态题目不被翻译，随后切回当前场景语言继续操作。
      await page.getByRole("button", { name: locale === "en" ? "中文" : "English", exact: true }).click();
      await expect(page.getByText(description, { exact: true })).toBeVisible();
      await expect(page.getByRole("radio", { name: /工具报销/ })).toBeVisible();
      await page.getByRole("button", { name: locale === "en" ? "English" : "中文", exact: true }).click();

      const historical = {
        organization_id: organization,
        revision: 0,
        title: title + " historical",
        description,
        month: monthlyUTC(new Date(now.getTime() - 86400000)).slice(0, 7),
        timezone: "Asia/Shanghai",
        options: draft.options,
        default_option_id: draft.default_option_id,
        team_ids: [],
        user_ids: [],
        opens_at: new Date(now.getTime() - 3 * 86400000).toISOString(),
        closes_at: new Date(now.getTime() - 2 * 86400000).toISOString(),
        period_start: new Date(now.getTime() - 86400000).toISOString(),
        period_end: new Date(now.getTime() + 86400000).toISOString(),
      };
      const closed = (await monthlyRequest(page.request, adminHeaders, "/monthly-forms", historical)).form;
      await monthlyRequest(page.request, adminHeaders, `/monthly-forms/${closed.id}/publish`, {
        revision: closed.revision,
      });
      await page.reload();
      await selectForm(closed.id);
      await expect(page.getByText(tr("lockedHint"), { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: tr("saveChoice"), exact: true })).toHaveCount(0);
      await expect(page.getByRole("radio", { name: "Company gateway", exact: true })).toBeDisabled();
      const rejected = await page.request.put(GATEWAY + `/monthly-forms/${closed.id}/response`, {
        headers: workerHeaders,
        data: { option_id: "company", revision: 0 },
      });
      expect(rejected.status()).toBe(409);
      expect((await rejected.json()).error.code).toBe("monthly_closed");

      // 真正产生一笔本地上游账单，使随后由UI下载的用量报表同时包含消费员工和零消费员工。
      const modelName = prefix + "-usage";
      const model = await monthlyRequest(page.request, adminHeaders, "/model/new", {
        model_name: modelName,
        litellm_params: {
          model: modelName,
          custom_llm_provider: "openai",
          api_base: UPSTREAM,
          api_key: "sk-fake",
          input_cost_per_token: 0.01,
          output_cost_per_token: 0.02,
        },
        model_info: {
          transport: "bypass_openai_chat",
          pricing_source: "manual",
          endpoint_types: ["chat"],
          max_input_tokens: 1024,
          max_output_tokens: 128,
          supported_parameters: ["max_tokens"],
        },
      });
      resources.models.push(model.model_info.id);
      const key = await monthlyRequest(page.request, workerHeaders, "/key/generate", {
        key_alias: modelName,
        team_id: team,
        models: [modelName],
      });
      resources.keys.push(key.key);
      const completion = await page.request.post(GATEWAY + "/v1/chat/completions", {
        headers: { Authorization: "Bearer " + key.key },
        data: {
          model: modelName,
          messages: [{ role: "user", content: "Verify the monthly financial usage export." }],
          max_tokens: 8,
        },
      });
      expect(completion.status(), await completion.text()).toBe(200);
      expect((await completion.json()).choices[0].message.content).toBe("e2e-ok");
      const callID = completion.headers()["x-litellm-call-id"];
      expect(callID).toBeTruthy();
      await expect
        .poll(async () =>
          (await page.request.get(GATEWAY + "/spend/logs/ui/" + callID, { headers: adminHeaders })).status(),
        )
        .toBe(200);

      await login(page, finance.email, finance.password, locale);
      await expect(page.getByRole("link", { name: tr("title"), exact: true })).toBeVisible();
      await stableGoto(page, "/monthly-forms");
      await page.getByRole("tab", { name: tr("collection"), exact: true }).click();
      await selectForm(closed.id);
      const employeeRow = page.getByRole("row").filter({ hasText: worker.email });
      await employeeRow.getByRole("button", { name: tr("supplement"), exact: true }).click();
      const correction = page.getByRole("dialog", { name: tr("supplementTitle", { name: worker.name }), exact: true });
      await correction.getByRole("combobox", { name: tr("choice"), exact: true }).selectOption("reimbursement");
      await correction.getByRole("button", { name: tr("saveCorrection"), exact: true }).click();
      await expect(correction.getByRole("alert")).toContainText(tr("validation.reason"));
      await correction.getByLabel(tr("reason"), { exact: true }).fill("Approved correction 原始原因");
      await monthlySave(
        page,
        `/monthly-forms/${closed.id}/entries/${worker.id}`,
        () => correction.getByRole("button", { name: tr("saveCorrection"), exact: true }).click(),
        "PUT",
      );
      await expect(correction).toBeHidden();
      await expect(employeeRow).toContainText("工具报销");
      await expect(employeeRow).toContainText(tr("source.supplement"));
      const saved = await monthlyRequest(page.request, adminHeaders, `/monthly-forms/${closed.id}/entries`);
      expect(saved.entries.find((entry: { user_id: string }) => entry.user_id === worker.id)).toMatchObject({
        source: "supplement",
        reason: "Approved correction 原始原因",
        effective_option_id: "reimbursement",
      });
      for (const action of ["exportChoices", "exportUsage"]) {
        const pending = page.waitForEvent("download");
        await page.getByRole("button", { name: tr(action), exact: true }).click();
        const download = await pending;
        const file = await download.path();
        expect(file).toBeTruthy();
        const bytes = await fs.readFile(file!);
        const workbook = monthlyXLSXText(bytes);
        expect(workbook).toContain(worker.email);
        expect(workbook).toContain(silent.email);
        expect(workbook).toContain("工具报销");
        expect(workbook).not.toContain(finance.email);
        expect(workbook).not.toContain(outsider.email);
        if (action === "exportUsage") {
          const rows = monthlyXLSXRows(bytes);
          const usage = rows.find((row) => row[2] === worker.email)!;
          const unused = rows.find((row) => row[2] === silent.email)!;
          expect(usage.slice(10, 13)).toEqual(["1", "8", "2"]);
          expect(Number(usage[13])).toBeCloseTo(0.12, 8);
          expect(unused.slice(10, 14)).toEqual(["0", "0", "0", "0"]);
        }
      }
      const external = await monthlyRequest(page.request, {}, "/v2/login", {
        username: outsider.email,
        password: outsider.password,
      });
      const denied = await page.request.get(GATEWAY + `/monthly-forms/${closed.id}/entries`, {
        headers: { Authorization: "Bearer " + (external.token || external.key) },
      });
      expect([403, 404]).toContain(denied.status());
      expect(await denied.text()).not.toContain(worker.email);
      recordPage("/monthly-forms", "pass");
    } finally {
      const failures: string[] = [];
      for (const key of resources.keys) {
        const result = await page.request.post(GATEWAY + "/key/delete", {
          headers: adminHeaders,
          data: { keys: [key] },
        });
        if (result.status() !== 200) failures.push(`key: ${result.status()}`);
      }
      for (const id of resources.models) {
        const result = await page.request.post(GATEWAY + "/model/delete", { headers: adminHeaders, data: { id } });
        if (result.status() !== 200) failures.push(`model ${id}: ${result.status()}`);
      }
      for (const user of resources.users.reverse()) {
        const result = await page.request.post(GATEWAY + "/user/delete", {
          headers: adminHeaders,
          data: { user_id: user.id },
        });
        if (result.status() !== 200) failures.push(`user ${user.id}: ${result.status()}`);
      }
      for (const team_id of resources.teams.reverse()) {
        const result = await page.request.post(GATEWAY + "/team/delete", { headers: adminHeaders, data: { team_id } });
        if (result.status() !== 200) failures.push(`team ${team_id}: ${result.status()}`);
      }
      for (const organization_id of resources.organizations.reverse()) {
        const result = await page.request.delete(GATEWAY + "/organization/delete", {
          headers: adminHeaders,
          data: { organization_id },
        });
        if (result.status() !== 200) failures.push(`organization ${organization_id}: ${result.status()}`);
      }
      expect(failures, "月度填报测试资源必须完整清理").toEqual([]);
    }
  });
}
