const { chromium } = require("../frontend/node_modules/playwright");
const fs = require("node:fs"),
  assert = require("node:assert/strict"),
  { randomUUID, randomBytes } = require("node:crypto");
// 新发放规则固定使用独立的临时库和本地模型。历史快照走查不能混用写入模式。
const automatic = process.env.STUDIO_AUTOMATIC === "yes";
// 仓库自带的 e2e/fake_upstream.py 与早期本机替身响应不同，按启动参数严格校验，不能仅凭 HTTP 200 判定计费成功。
const expectedLocalReply =
  process.env.STUDIO_UPSTREAM === "repository" ? "e2e-ok" : "Local reply";
if (automatic)
  assert(
    !process.env.STUDIO_ACTIONS &&
      !process.env.STUDIO_VERIFY &&
      !process.env.STUDIO_EXPERIENCE,
  );
// 本地 Next 开发服务挂在根路径。默认仍验收 /ui 部署，接口与数据库的本机限制保持不变。
const uiPrefix = automatic && process.env.STUDIO_DEV_ROOT === "yes" ? "" : "/ui";
const lab = process.env.STUDIO_LAB,
  // 体验实例只用于登录和只读走查。创建数据的回归用例固定走单独端口和验收库。
  url = automatic
    ? "http://127.0.0.1:33341"
    : process.env.STUDIO_EXPERIENCE === "yes"
      ? "http://127.0.0.1:33121"
      : "http://127.0.0.1:33221",
  schema = process.env.STUDIO_EXPERIENCE === "yes" ? "studio" : "acceptance";
assert(lab && lab.startsWith("/"));
assert(
  schema === "acceptance" ||
    (process.env.STUDIO_VERIFY === "yes" && !process.env.STUDIO_ACTIONS),
  "体验实例禁止通过回归脚本写入数据",
);
const root = lab + "/" + schema,
  config = JSON.parse(fs.readFileSync(root + "/config.yaml"));
const database = new URL(config.general_settings.database_url);
assert.equal(database.host, automatic ? "127.0.0.1:56439" : "127.0.0.1:56412");
assert.equal(database.searchParams.get("search_path"), schema);
assert(
  config.model_list.every(
    (m) =>
      new URL(m.litellm_params.api_base).host ===
      (automatic ? "127.0.0.1:33343" : "127.0.0.1:33123"),
  ),
);
const accounts = {
  admin: { email: "admin", password: config.general_settings.admin_password },
};
const tokens = {},
  ids = {},
  teams = {},
  checks = [],
  screens = [];
let org = "",
  browser;
const sleep = require("node:timers/promises").setTimeout;
/** 仅调用明确的本机同源代理。检查真实响应并拒绝重定向，诊断中不打印口令或令牌。 */
async function api(
  who,
  path,
  body,
  method = body ? "POST" : "GET",
  negative = false,
) {
  const r = await fetch(url + "/gw" + path, {
    method,
    redirect: "error",
    headers: {
      "content-type": "application/json",
      ...(who ? { Authorization: "Bearer " + tokens[who] } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (negative) {
    assert(
      [400, 403, 404, 409, 422, 429].includes(r.status),
      path + " unexpected status " + r.status,
    );
    return r.status;
  }
  if (!r.ok) {
    const x = await r.json().catch(() => ({}));
    throw Error(
      [method, path, r.status, x.error?.code, x.error?.param].join(" "),
    );
  }
  return r.json();
}
/** 以本轮测试身份创建短期会话，成功后只将令牌保留在内存中。 */
async function auth(who) {
  const x = await api(null, "/v2/login", {
    username: accounts[who].email,
    password: accounts[who].password,
  });
  tokens[who] = x.key || x.token;
  assert(tokens[who]);
}
/** 新建专属角色并绑定给给定测试人员，返回撤权时需要的修订号和路径。 */
async function grant(name, actions, users, scope = []) {
  const { role } = await api("admin", "/monthly-roles", {
    organization_id: org,
    name,
    grants: actions.map((action) => ({ action, team_ids: scope })),
    revision: 0,
  });
  const path = "/monthly-roles/" + role.id + "/members";
  const res = await api(
    "admin",
    path,
    {
      organization_id: org,
      revision: role.revision,
      user_ids: users.map((u) => ids[u]),
    },
    "PUT",
  );
  return { path, revision: res.role.revision };
}
/** 调用工作区写接口。每次默认一个新回执，指定回执时可重放。 */
function act(user, action, body, negative = false) {
  return api(
    user,
    "/cycle-studio",
    { organization_id: org, action, receipt: randomUUID(), ...body },
    "POST",
    negative,
  );
}
/** 按真实会话查询当前授权快照，不使用数据库捷径。 */
function view(user = "admin") {
  return api(user, "/cycle-studio?organization_id=" + org);
}
/** 用同源登录页开独立浏览器上下文，禁止第三方网络。所有上下文在本轮结束统一关闭。 */
async function pageAs(user, path = "monthly-forms", width = 1440) {
  const page = await browser.newPage({
    locale: "zh-CN",
    timezoneId: "America/New_York",
    viewport: { width, height: 980 },
  });
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === url
      ? route.continue()
      : route.abort(),
  );
  page.setDefaultTimeout(7000);
  page.on("pageerror", (e) =>
    console.error("pageerror", e.message.slice(0, 130)),
  );
  // 登录失败时只保留本地路由和状态，不记录查询串、会话和口令。
  page.on("response", (res) => {
    if (res.status() >= 400 && new URL(res.url()).pathname.endsWith("/login"))
      console.error("login status", res.status());
  });
  await page.goto(url + uiPrefix + "/login");
  await page.getByLabel("用户名", { exact: true }).fill(accounts[user].email);
  await page.locator("input[name=password]").fill(accounts[user].password);
  await button(page, "登录").click();
  await page
    .waitForURL((u) => !u.pathname.includes("login"), { timeout: 11000 })
    .catch(async (e) => {
      const alert = await page.getByRole("alert").allTextContents();
      console.error(
        "login diagnostic",
        user,
        alert.map((t) => t.slice(0, 90)),
      );
      throw e;
    });
  await page.goto(url + uiPrefix + "/" + path);
  if (path === "monthly-forms")
    await page
      .getByRole("heading", { name: "我的填报", exact: true })
      .waitFor();
  return page;
}
/** 定位中文按钮，避免标题或其他区域的重名误触。 */
function button(p, name) {
  return p.getByRole("button", { name, exact: true });
}
/** 在员工页面切换本人任务。传入浏览器页面和接口返回的表单编号，等待地址定位后结束。
 * 任务多时走完整列表，少量任务按按钮的业务值消除同名歧义。找不到目标就报出编号，不代填或改写答卷。 */
async function chooseSubmission(page, id) {
  const nav = page.getByRole("navigation", { name: "填报任务", exact: true });
  await nav.waitFor();
  const all = nav.getByRole("combobox", { name: "填报任务", exact: true });
  if (await all.count()) {
    await all.selectOption(id);
  } else {
    const buttons = nav.getByRole("button");
    const index = await buttons.evaluateAll(
      (items, formID) => items.findIndex((item) => item.value === formID),
      id,
    );
    assert(index >= 0, "本人任务中缺少表单 " + id);
    await buttons.nth(index).click();
  }
  await page.waitForURL((u) => u.searchParams.get("form_id") === id);
}
/** 按可访问名称切换页签，未授权页面没有对应页签。 */
async function tab(p, name) {
  await p.getByRole("tab", { name, exact: true }).click();
}
/** 从当前页面点开个人或授权角色的侧栏入口。接收登录页和中英文名称，限定导航避免误点同名操作；路由切换后验证新页面标题。 */
async function quotaNavigation(page, name) {
  const nav = page
    .getByRole("navigation")
    .getByRole("link", { name, exact: true });
  await nav.click();
  await page.getByRole("heading", { name, exact: true }).first().waitFor();
}
/** 进入列表中标题匹配的唯一方案。等待标题完成后可核对名单、发布或查发放记录，真实数据随验收库回收。 */
async function inspectPlan(page, title, en = false) {
  if (new URL(page.url()).pathname !== uiPrefix + "/quota-plans")
    await quotaNavigation(page, en ? "Budget management" : "预算管理");
  if (!new URL(page.url()).searchParams.has("form_id"))
    await page.getByRole("button", { name: new RegExp(title) }).click();
  await page.getByRole("heading", { name: title, exact: true }).waitFor();
}
/** 点击指定控件，按路径尾部和可选操作名确认真实写请求，避免把同时发出的趋势查询当成提额回执。
 * 接收页面、控件、接口尾缀及可选动作，返回后端响应数据。请求失败时附上业务错误。 */
async function write(page, control, tail, action) {
  const pending = page.waitForResponse(
    (r) =>
      new URL(r.url()).pathname.endsWith(tail) &&
      ["POST", "PUT"].includes(r.request().method()) &&
      (!action || r.request().postDataJSON()?.action === action),
    { timeout: 8500 },
  );
  const [r] = await Promise.all([pending, control.click()]);
  if (!r.ok())
    throw Error(tail + " " + r.status() + " " + (await r.text()).slice(0, 200));
  return r.json();
}
/** 记录验收点，不保存请求正文。 */
function ok(label) {
  checks.push(label);
  console.log("PASS", label);
}
/** 只截取合成演示数据；检查窄屏不产生整页横向滚动。 */
async function shot(p, name) {
  await p.waitForTimeout(280);
  assert(
    !/(?:monthlyForms|budgetCycles|quotaApprovals)\.[a-zA-Z_]+\./.test(
      await p.locator("body").innerText(),
    ),
    "翻译键泄漏 " + name,
  );
  await p.screenshot({ path: root + "/" + name + ".png" });
  screens.push(name);
  assert(
    await p.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth + 2,
    ),
    "horizontal overflow " + name,
  );
}
/** 建两团队、不同审批和只读身份及预设方案。测试模式由外层脚本销毁整个独立 schema，体验模式保留合成账号。 */
async function seed() {
  await auth("admin");
  assert.equal(
    (await api("admin", "/monthly-forms/context")).organizations.length,
    0,
    "only use an empty test schema",
  );
  org = (
    await api("admin", "/organization/new", {
      organization_alias: "月度体验 · 沙盒",
    })
  ).organization_id;
  for (const [code, name] of Object.entries({
    dev: "研发团队",
    ops: "运营团队",
  }))
    teams[code] = (
      await api("admin", "/team/new", {
        organization_id: org,
        team_alias: name,
      })
    ).team_id;
  for (const [code, team, name] of [
    ["dev", "dev", "小林 · 研发"],
    ["late", "dev", "小陈 · 待确认"],
    ["ops", "ops", "小周 · 运营"],
    ["lead", "ops", "陈主管"],
    ["final", "ops", "郑经理"],
    ["reader", "ops", "小吴"],
    ["hr", "ops", "小王 · 人事"],
    ["finance", "ops", "小张 · 财务"],
    ["grant", "ops", "临时额度员"],
    ["budget", "ops", "许老师 · 额度管理员"],
  ]) {
    const email = code + "@v2.example.invalid",
      password = randomBytes(15).toString("base64url");
    accounts[code] = { email, password, name };
    ids[code] = (
      await api("admin", "/user/new", {
        user_alias: name,
        user_email: email,
        password,
        user_role: "internal_user",
        team_id: teams[team],
      })
    ).user_id;
    await auth(code);
  }
  if (!automatic)
    fs.writeFileSync(
      root + "/accounts.txt",
      Object.entries(accounts)
        .map(([key, o]) => [o.name || key, o.email, o.password].join("\t"))
        .join("\n"),
      { mode: 0o600 },
    );
  await grant("额度管理员", ["cycle.confirm"], ["budget"]);
  await grant("填报 · 个人提额", ["quota.request"], ["dev", "late", "ops"]);
  await grant(
    "人事 · 研发收集",
    [
      "form.read",
      "form.write",
      "form.publish",
      "entry.read",
      "entry.supplement",
      "entry.verify",
    ],
    ["hr"],
    [teams.dev],
  );
  await grant(
    "财务 · 报表",
    ["form.read", "entry.export", "usage.export"],
    ["finance"],
  );
  await grant(
    "团队负责人",
    ["quota.review", "pool.read", "pool.request"],
    ["lead"],
    [teams.dev],
  );
  await grant("仅查看研发填报", ["entry.read"], ["reader"], [teams.dev]);
  await grant("终审人", ["quota.review", "pool.read"], ["final"]);
  const revoke = await grant(
    "发放专员",
    ["cycle.confirm"],
    ["grant"],
    [teams.ops],
  );
  const first = {
      id: "A",
      label: "A · 公司网关",
      amount_usd: 1000,
      note: "用于日常开发",
      pool_usd: 1500,
    },
    second = {
      id: "B",
      label: "B · 网关与报销",
      amount_usd: 500,
      reimbursement_text: "每月可报销 20 美元，需提交凭证",
      pool_usd: 1500,
    },
    third = {
      id: "C",
      label: "C · 仅报销",
      amount_usd: 0,
      reimbursement_text: "按部门报销制度执行",
      pool_usd: 0,
    };
  const choices = {
    dev: [first, second, third],
    ops: [{ ...second, amount_usd: 300 }, third],
  };
  const plans = {};
  for (const team of ["dev", "ops"])
    plans[team] = (
      await act("admin", "template", {
        name: team === "dev" ? "研发通用" : "运营专用",
        kind: "plan",
        spec: { options: choices[team], default: team === "dev" ? "A" : "C" },
      })
    ).id;
  // 只在独立验收库加入一份低计入额的试算模板，检查风险提示。它不会绑定、发布或成为体验库的实际配置。
  plans.risk = (
    await act("admin", "template", {
      name: "容量预警样例",
      kind: "plan",
      spec: { options: [{ ...first, pool_usd: 300 }, third], default: "A" },
    })
  ).id;
  const dual = {
    name: "方案会签",
    mode: "all",
    reviewers: [ids.lead, ids.final],
  };
  const flow = (
    await act("admin", "template", {
      kind: "flow",
      name: "部门会签",
      spec: { steps: [dual] },
    })
  ).id;
  const single = (
    await act("admin", "template", {
      kind: "flow",
      name: "负责人复核",
      spec: {
        steps: [
          {
            name: "确认本期额度",
            mode: "single",
            reviewers: [ids.final],
          },
        ],
      },
    })
  ).id;
  // 定向额度用例先验收无团队流程的入口，再从页面请求前显式绑定。其他夹具仍沿用完整默认关联。
  const scenario = automatic && process.env.STUDIO_MONTHLY_CREDITS;
  const triggers = automatic ? ["increase", "department", "change"] : ["increase", "department", "archive", "change"];
  for (const kind of triggers.filter((kind) => scenario !== "carried" && !(scenario === "scope" && kind === "department")))
    await act("admin", "link", { kind, template: single });
  ok("隔离组织、两团队、最小权限及可复用审批模板");
  return { plans, choices, flow, revoke, single };
}
/** 登入各角色，保存页面走查截图。在本地真实分钟边界执行发放，禁用外部通知。 */
async function run() {
  const { plans, choices, flow, revoke, single } = await seed();
  const admin = await pageAs("admin");
  // 新建非整月的一次性时间窗口，日期变更后必须重新预览。验收库用完即回收，不改体验库。
  const start = Math.ceil((Date.now() + 58000) / 60000) * 60000;
  const input = {
    organization_id: org,
    enabled: true,
    from_forms: true,
    revision: 0,
    user_ids: [],
    overrides: [],
    default_budget: 0,
    schedule: { timezone: "Asia/Shanghai", day: 0, hour: 0, minute: 0 },
    manual_start: new Date(start).toISOString(),
    manual_end: new Date(start + 20 * 86400000).toISOString(),
  };
  await tab(admin, "周期模板");
  await button(admin, "新建周期").click();
  const saveWindow = button(admin, "保存周期");
  assert(await saveWindow.isDisabled());
  await admin
    .getByLabel("生效时间", { exact: true })
    .fill(new Date(start + 28800000).toISOString().slice(0, 16));
  const endField = admin.getByLabel("结束时间", { exact: true });
  await endField.fill(
    new Date(start + 19 * 86400000 + 28800000).toISOString().slice(0, 16),
  );
  await write(admin, button(admin, "预览周期"), "/budget-cycles/preview");
  await endField.fill(
    new Date(start + 20 * 86400000 + 28800000).toISOString().slice(0, 16),
  );
  assert(await saveWindow.isDisabled());
  await write(admin, button(admin, "预览周期"), "/budget-cycles/preview");
  await shot(admin, "00-manual");
  const saved = await write(admin, saveWindow, "/budget-cycles");
  assert.equal(
    Date.parse(saved.policy.manual_end),
    Date.parse(input.manual_end),
  );
  assert.equal(saved.policy.user_ids?.length ?? 0, 0);
  await button(admin, "修改日期").waitFor();
  ok("手动设置非整月时间、变更日期重新预览、保存无固定名单");
  await tab(admin, "信息收集");
  await button(admin, "新建表单").click();
  const dialog = admin.getByRole("dialog");
  await dialog.getByLabel("问题标题").fill("研发 · 本期 AI 方案");
  await dialog.getByText("指定团队", { exact: true }).click();
  await dialog.getByRole("checkbox", { name: "研发团队" }).check();
  // 指定成员必须标出团队，取消最后一人不得默认为全员。页面由测试浏览器上下文清理。
  await dialog.getByRole("searchbox").fill("研发团队");
  const first = dialog.getByRole("checkbox", { name: /小林.*研发团队/ });
  await first.check();
  await first.uncheck();
  assert(await button(dialog, "保存草稿").isDisabled());
  await first.check();
  await dialog.getByRole("searchbox").clear();
  await dialog.getByRole("checkbox", { name: /小陈/ }).check();
  assert.equal(await dialog.getByText("审核确认后按期发放").count(), 0);
  // 存入人员模板后先缩小草稿，再套用模板恢复两人，模板操作本身不保存表单。
  await button(dialog, "另存人员模板").click();
  await dialog.getByLabel("人员模板名称").fill("研发名单");
  const preset = await write(
    admin,
    button(dialog, "保存人员模板"),
    "/cycle-studio",
  );
  await first.uncheck();
  await dialog
    .getByRole("combobox", { name: "套用人员模板" })
    .selectOption(preset.id);
  assert.equal(
    await dialog.getByRole("combobox", { name: "套用人员模板" }).inputValue(),
    preset.id,
  );
  assert(await first.isChecked());
  ok("保存人员模板、调整并恢复指定成员");
  await shot(admin, "01-draft");
  const end = new Date(start - 12000).toISOString();
  await dialog
    .getByLabel("截止时间", { exact: true })
    .fill(new Date(start - 12000 + 8 * 3600000).toISOString().slice(0, 19));
  const draft = (
    await write(admin, button(dialog, "保存草稿"), "/monthly-forms")
  ).form;
  assert(draft.studio && !draft.linked);
  assert.equal(Date.parse(draft.closes_at), Date.parse(end));
  const dev = draft.id;
  await admin
    .getByText("管理草稿关联", { exact: true })
    .click()
    .catch(() => {});
  const combo = admin.getByRole("combobox", { name: "额度选项" });
  if (!(await combo.isVisible()))
    await admin.getByText("管理草稿关联", { exact: true }).click();
  await combo.selectOption(plans.risk);
  await admin.getByText(/研发团队 若本表 2 人.*预计缺少.*1,400/).waitFor();
  assert.equal(await button(admin, "核对部门额度池").count(), 1);
  await combo.selectOption(plans.dev);
  assert.equal(await admin.getByText(/预计缺少/).count(), 0);
  await write(admin, button(admin, "关联所选周期"), "/cycle-studio");
  await admin.getByText("解除关联，保留当前选项").waitFor();
  // 未发布时改期不应偷偷修改旧草稿。管理员按提示确认沿用原方案，仅更新草稿时间。
  await tab(admin, "周期模板");
  await button(admin, "修改日期").click();
  const adjusted = start + 22 * 86400000;
  await endField.fill(new Date(adjusted + 28800000).toISOString().slice(0, 16));
  await write(admin, button(admin, "预览周期"), "/budget-cycles/preview");
  await write(admin, saveWindow, "/budget-cycles");
  await button(admin, "修改日期").waitFor();
  await tab(admin, "信息收集");
  await admin.getByText(/周期已修改。草稿仍使用/).waitFor();
  await write(admin, button(admin, "更新草稿日期"), "/cycle-studio");
  await admin.getByText(/周期已修改。草稿仍使用/).waitFor({ state: "hidden" });
  assert.equal(
    Date.parse((await api("admin", "/monthly-forms/" + dev)).form.period_end),
    adjusted,
  );
  ok("修改未发布周期，沿用原方案单独更新草稿日期");
  // 模板锁定选项后仍应能安全修订说明。已绑定的版本和成员不得意外解绑或扩张。
  await button(admin, "编辑草稿").click();
  await dialog.getByLabel("补充说明").fill("只面向研发，使用已绑定方案");
  await dialog
    .getByRole("combobox", { name: "方案改选", exact: true })
    .selectOption(flow);
  const edited = (
    await write(admin, button(dialog, "保存草稿"), "/monthly-forms/" + dev)
  ).form;
  assert(
    edited.linked && edited.template_id === plans.dev && edited.revision === 4,
  );
  assert.equal(edited.options.length, 3);
  assert.deepEqual(edited.user_ids.slice().sort(), [ids.dev, ids.late].sort());
  await button(admin, "核对并发布").click();
  await shot(admin, "02-audience");
  await write(admin, button(admin.getByRole("dialog"), "确认发布"), "/publish");
  assert(
    (await view()).links.some(
      (l) =>
        l.scope === "form:" + dev &&
        l.trigger === "change" &&
        l.template === flow,
    ),
  );
  ok("编辑草稿时指定改选审批版本，发布后保留");
  const make = {
    organization_id: org,
    studio: true,
    title: "运营 · 本期 AI 方案",
    timezone: "Asia/Shanghai",
    month: end.slice(0, 7),
    opens_at: new Date(Date.now() - 3600000).toISOString(),
    closes_at: end,
    period_start: end,
    period_end: new Date(start + 25 * 86400000).toISOString(),
    options: [{ id: "unlinked", label: "收集原始选项", amount_usd: null }],
    default_option_id: "unlinked",
    revision: 0,
    team_ids: [teams.ops],
    user_ids: [ids.ops],
  };
  const ops = (await api("admin", "/monthly-forms", make)).form.id;
  await act("admin", "bind", { template: plans.ops, form: ops, version: 1 });
  await api("admin", "/monthly-forms/" + ops + "/publish", { revision: 2 });
  if (schema === "acceptance") {
    const clash = (
      await api("admin", "/monthly-forms", {
        ...make,
        title: "冲突测试 · 请勿发布",
      })
    ).form.id;
    await act("admin", "bind", {
      template: plans.dev,
      form: clash,
      version: 1,
    });
    assert.equal(
      (await api("admin", "/monthly-forms/" + clash)).form.clashes.length,
      1,
    );
    await api(
      "admin",
      "/monthly-forms/" + clash + "/publish",
      { revision: 2 },
      "POST",
      true,
    );
  }
  await api(
    "admin",
    "/budget-cycles",
    {
      ...input,
      manual_end: new Date(adjusted).toISOString(),
      revision: 2,
      user_ids: [ids.late],
    },
    "PUT",
    true,
  );
  ok(
    "界面建表、指定成员、方案缺口试算、发布预览、北京时间、两模板关联、冲突和周期防绕过",
  );
  const member = await pageAs("dev"),
    operator = await pageAs("ops", "monthly-forms", 398);
  for (const [p, amount] of [
    [member, 500],
    [operator, 300],
  ]) {
    await p.getByRole("radio", { name: /B ·/ }).check();
    await shot(p, amount === 500 ? "03-member" : "04-mobile");
    await write(p, button(p, "保存选择"), "/response");
    await p.getByText(/选择已保存。当前额度未变/).waitFor();
    await p.reload();
    await p
      .getByRole("status")
      .filter({ hasText: "已选择" })
      .filter({ hasText: "网关与报销" })
      .waitFor();
    assert(
      await p.getByRole("radio", { name: /B ·/ }).isChecked(),
      "刷新后未保留本人选择",
    );
  }
  assert.equal(await operator.getByRole("radio", { name: /A ·/ }).count(), 0);
  assert.equal(await member.getByRole("tab", { name: "信息收集" }).count(), 0);
  await api("dev", "/monthly-forms/" + ops, undefined, "GET", true);
  await api(
    "dev",
    "/monthly-roles?organization_id=" + org,
    undefined,
    "GET",
    true,
  );
  await api("hr", "/monthly-forms/" + ops + "/entries", undefined, "GET", true);
  assert.equal(
    await api(
      "hr",
      "/monthly-forms/" + dev + "/entries/" + ids.late,
      { revision: 0, option_id: "A", reason: "开放中越界补录" },
      "PUT",
      true,
    ),
    409,
  );
  for (const id of [ops, dev])
    await api("admin", "/monthly-forms/" + id + "/lifecycle", {
      action: "close",
      revision: id === dev ? edited.revision + 1 : 3,
      reason: "演练提前截止",
    });
  ok("不同团队填报及员工、HR 越权拒绝");
  const rows = (await view()).rows;
  const scoped = await view("budget");
  assert.equal(scoped.rows.length, 3);
  assert(scoped.rows.every((r) => r.confirm && !r.verify));
  // 管理员可见额度摘要。原始答卷接口仍只允许读取本人，这个账号不在表内，必须精确返回空数组。
  assert.deepEqual(
    (await api("budget", "/monthly-forms/" + dev + "/entries")).entries,
    [],
  );
  assert.deepEqual(
    (await api("dev", "/monthly-forms/" + dev + "/entries")).entries.map(
      (row) => row.user_id,
    ),
    [ids.dev],
  );
  await act(
    "hr",
    "confirm",
    { tokens: [rows[0].token], reason: "未获发放权" },
    true,
  );
  assert.equal(rows.find((r) => r.user === ids.ops).amount, 300);
  assert.equal(rows.find((r) => r.user === ids.dev).amount, 500);
  assert.equal(rows.find((r) => r.user === ids.late).source, "unfilled");
  await act("hr", "verify", {
    tokens: (await view("hr")).rows
      .filter((r) => r.team === teams.dev && !r.auto_default)
      .map((r) => r.token),
    reason: "核实研发实际答卷",
  });
  await act("admin", "verify", {
    tokens: rows.filter((r) => r.team === teams.ops).map((r) => r.token),
    reason: "核对运营",
  });
  await act("admin", "link", { kind: "batch", form: ops, template: single });
  const trial = {
    tokens: [(await view()).rows.find((r) => r.user === ids.ops).token],
    reason: "运营先审再确认",
  };
  await act("admin", "confirm", trial, true);
  await act("admin", "preflight", trial);
  const batchTicket = await act("admin", "submit", {
    ...trial,
    kind: "batch",
    team: teams.ops,
    form: ops,
  });
  await act("final", "approve", {
    id: batchTicket.id,
    reason: "通过批次审核",
    version: 1,
  });
  const fresh = (await view()).rows;
  assert.equal(fresh.find((r) => r.user === ids.ops).batch_review, "approved");
  assert.equal((await view()).history.length, 0);
  ok("批次审核不可越过、审核通过仍不发放");
  assert(
    fresh.find((r) => r.user === ids.late).auto_default,
    "未填应直接取默认，保留未填来源",
  );
  await tab(admin, "预检与发放");
  const grantForm = admin.getByRole("combobox", {
    name: "指定表单",
    exact: true,
  });
  await grantForm.selectOption(dev);
  assert(await admin.getByRole("checkbox", { name: /选择 小林/ }).isChecked());
  assert(await admin.getByRole("checkbox", { name: /选择 小陈/ }).isDisabled());
  await admin
    .locator("section")
    .filter({
      has: admin.getByRole("heading", { name: "批量预检与发放", exact: true }),
    })
    .last()
    .getByLabel("发放备注（选填）")
    .fill("确认本期研发方案");
  await write(admin, button(admin, "批量预检"), "/cycle-studio");
  assert.equal((await view()).history.length, 0);
  const impact = admin.getByRole("region", { name: "本批发放影响" });
  await impact.getByText(/确认后预计/).waitFor();
  await impact
    .getByRole("status")
    .filter({ hasText: /预检通过.*尚未发放/ })
    .waitFor();
  const reason = admin.getByRole("textbox", { name: "发放备注（选填）" });
  assert.equal(await reason.inputValue(), "确认本期研发方案");
  await reason.fill("修订本批说明");
  assert.equal(
    await button(admin, "确认发放").count(),
    0,
    "说明变更后不能沿用预检",
  );
  await reason.fill("确认本期研发方案");
  assert.equal(
    await button(admin, "确认发放").count(),
    0,
    "恢复说明也要重新核对",
  );
  await write(admin, button(admin, "批量预检"), "/cycle-studio");
  await button(admin, "确认发放").scrollIntoViewIfNeeded();
  await shot(admin, "05-preflight");
  await write(admin, button(admin, "确认发放"), "/cycle-studio");
  assert.equal(
    (await view()).history.filter(
      (r) => r.form === dev && r.state === "scheduled",
    ).length,
    2,
    "整表确认后两人同时排期",
  );
  // 已排期后更正一人的默认选择，原回执必须失效；另一人的确认应保留。
  const late = fresh.find((r) => r.user === ids.late);
  // 截止后 HR 仅通过该表唯一的名单办理补录，再用旧预检回执确认，必须被拒绝。
  const staff = await pageAs("hr");
  await tab(staff, "信息收集");
  await staff.getByRole("combobox", { name: /填报任务/ }).selectOption(dev);
  await button(staff, "补录").click();
  const correction = staff.getByRole("dialog");
  await correction.getByRole("combobox").selectOption("A");
  await correction.getByRole("textbox").fill("员工忘填，已核对");
  await write(staff, button(correction, "保存补录"), "/entries/" + ids.late);
  await staff.context().close();
  await act(
    "admin",
    "confirm",
    { tokens: [late.token], reason: "过期预检" },
    true,
  );
  await act("hr", "verify", {
    tokens: [(await view("hr")).rows.find((r) => r.user === ids.late).token],
    reason: "核对补录",
  });
  const batch = {
    tokens: [fresh.find((r) => r.user === ids.ops).token],
    receipt: randomUUID(),
    reason: "运营本期确认",
  };
  await act("grant", "confirm", batch, true);
  batch.previous = (
    await act("grant", "preflight", {
      tokens: batch.tokens,
      reason: batch.reason,
    })
  ).id;
  const one = await act("grant", "confirm", batch);
  assert.equal((await act("grant", "confirm", batch)).id, one.id);
  await api(
    "admin",
    revoke.path,
    { organization_id: org, revision: revoke.revision, user_ids: [] },
    "PUT",
  );
  ok("默认核实、补录使预检作废、批量预检无写款、确认去重、执行前撤权");
  assert(Date.now() < start, "missed start");
  console.log("WAIT", new Date(start).toISOString());
  await sleep(Math.max(0, start - Date.now() + 1200));
  let v;
  for (let i = 0; i < 30; i++) {
    v = await view();
    if (v.rows.some((r) => r.state === "applied")) break;
    await sleep(1000);
  }
  assert.deepEqual(v.rows.map((r) => r.state).sort(), [
    "applied",
    "failed",
    "waiting",
  ]);
  await button(admin, "刷新状态").click();
  await admin.getByText("等待管理员确认", { exact: true }).waitFor();
  await shot(admin, "06-due");
  await grantForm.selectOption(ops);
  await admin.getByRole("checkbox", { name: /选择 小周/ }).check();
  await admin
    .locator("section")
    .filter({
      has: admin.getByRole("heading", { name: "批量预检与发放", exact: true }),
    })
    .last()
    .getByLabel("操作说明（必填）")
    .fill("恢复管理员人工复核");
  await write(admin, button(admin, "重试失败项"), "/cycle-studio");
  await act(
    "admin",
    "retry",
    {
      tokens: [v.rows.find((r) => r.user === ids.ops).token],
      reason: "重复重试",
    },
    true,
  );
  assert.equal(
    (await view()).rows.filter((r) => r.state === "applied").length,
    2,
  );
  const outcome = (await view()).tickets.find(
    (t) => t.id === batchTicket.id,
  ).execution;
  assert(
    outcome &&
      outcome.applied === 1 &&
      outcome.failed === 0 &&
      new Set(outcome.batches).size === 2,
    "原批次及重试不得重复计算成功人数",
  );
  ok("真实时间边界、未确认暂停、失权失败与单独重试");
  await approvals(member, dev, ops);
  await prepareExperience({ dev, ops, make, plans, flow, single });
}
/** 完成验收后模拟下期两套开放表、独立问卷和一笔待审批。验收库回收，只有体验实例保留。所有人均为合成用户，不向任何真实用户发送通知。 */
async function prepareExperience({ dev, ops, make, plans, flow, single }) {
  // 本期生效后不应有隐式续期。管理员明确新建与本期首尾相接、时长不同的下一期。
  const current = await api("admin", "/budget-cycles?organization_id=" + org);
  assert(!(await view()).next);
  const begin = Date.parse(current.policy.manual_end);
  await api(
    "admin",
    "/budget-cycles",
    {
      organization_id: org,
      enabled: true,
      from_forms: true,
      revision: current.policy.revision,
      user_ids: [],
      overrides: [],
      default_budget: 0,
      schedule: { timezone: "Asia/Shanghai", day: 0, hour: 0, minute: 0 },
      manual_start: new Date(begin).toISOString(),
      manual_end: new Date(begin + 23 * 86400000).toISOString(),
    },
    "PUT",
  );
  ok("生效后没有隐式下一期，可另行手动排期");
  const { next, end } = await view();
  assert(
    Date.parse(next) > Date.now() + 86400000 &&
      Date.parse(end) > Date.parse(next),
  );
  const closes = new Date(Date.parse(next) - 86400000).toISOString();
  const upcoming = {
    ...make,
    closes_at: closes,
    period_start: closes,
    period_end: end,
    month: new Date(Date.parse(closes) + 8 * 3600000).toISOString().slice(0, 7),
  };
  const open = {};
  for (const code of ["dev", "ops"]) {
    const rd = code === "dev";
    const draft = {
      ...upcoming,
      title: rd ? "研发 · 下期 AI 方案" : "运营 · 下期 AI 方案",
      team_ids: [teams[code]],
      user_ids: rd ? [ids.dev, ids.late] : [ids.ops],
    };
    const form = (await api("admin", "/monthly-forms", draft)).form.id;
    await act("admin", "bind", {
      template: plans[code],
      form,
      version: 1,
      until: new Date(Date.parse(next) + 12 * 86400000).toISOString(),
    });
    await api("admin", "/monthly-forms/" + form + "/publish", { revision: 2 });
    await act("admin", "link", {
      kind: rd ? "change" : "batch",
      template: rd ? flow : single,
      form,
    });
    open[code] = form;
  }
  const survey = {
    ...upcoming,
    title: "AI 工具意向 · 仅收集",
    team_ids: [teams.dev, teams.ops],
    user_ids: [ids.dev, ids.ops],
    options: [
      { id: "A", label: "代码助手", amount_usd: null },
      { id: "B", label: "文档整理", amount_usd: null },
    ],
    default_option_id: "",
  };
  open.survey = (await api("admin", "/monthly-forms", survey)).form.id;
  await api("admin", "/monthly-forms/" + open.survey + "/publish", {
    revision: 1,
  });
  const ticket = await act("dev", "submit", {
    form: dev,
    kind: "increase",
    amount: 100,
    reason: "本期新增集成测试，申请临时增加额度",
  });
  assert(
    (await view("final")).tickets.some((t) => t.id === ticket.id && t.can_vote),
  );
  const fresh = await view();
  assert.equal(fresh.rows.filter((r) => r.state === "collecting").length, 5);
  assert.equal(fresh.rows.filter((r) => r.state === "waiting").length, 1);
  fs.writeFileSync(
    root + "/sample.json",
    JSON.stringify({
      org,
      ids,
      teams,
      dev,
      ops,
      next,
      end,
      closes,
      open,
      ticket: ticket.id,
    }),
    { mode: 0o600 },
  );
  const admin = await pageAs("admin");
  await tab(admin, "信息收集");
  await admin
    .getByRole("combobox", { name: "填报任务" })
    .selectOption(open.dev);
  await admin
    .getByText(/每月可报销 20 美元/)
    .first()
    .waitFor();
  assert.equal(await admin.getByRole("tab", { name: "团队方案" }).count(), 0);
  await shot(admin, "10-options");
  const employee = await pageAs("ops");
  await chooseSubmission(employee, open.ops);
  await employee
    .getByRole("heading", { name: "运营 · 下期 AI 方案", exact: true })
    .waitFor();
  await shot(employee, "11-ready");
  ok("体验环境保留下期两种开放表、独立问卷、等待确认及一笔待审批");
}
/** 在本人、两位会签人和团队只读账号中核对正式投票与授权范围，校验实际周期账本。 */
async function approvals(member, dev, ops) {
  await member.reload();
  await member.getByText("申请改选或提高额度", { exact: true }).click();
  await member.getByRole("combobox", { name: /改为/ }).selectOption("A");
  await member.getByLabel("操作说明（必填）").fill("需要开发工具");
  await button(member, "审批路径预览").click();
  await member.getByText("部门会签", { exact: true }).waitFor();
  // 普通申请人能核对审批人姓名，不需要组织花名册，点击预览不应产生申请。
  await member
    .getByText(/郑经理/)
    .first()
    .waitFor();
  assert.equal(await member.getByText(/小吴/).count(), 0);
  await shot(member, "44-applicant-route");
  assert.equal(
    (await view("dev")).tickets.filter((t) => t.kind === "change").length,
    0,
  );
  await write(member, button(member, "提交申请"), "/cycle-studio");
  const lead = await pageAs("lead"),
    final = await pageAs("final");
  const reader = await pageAs("reader", "quota-requests");
  assert.equal(await button(reader, "抄送").count(), 0);
  const incoming = (await view("dev")).tickets.find((t) => t.kind === "change");
  assert(
    incoming &&
      !(await view("reader")).tickets.some((t) => t.id === incoming.id),
  );
  await act(
    "reader",
    "approve",
    { id: incoming.id, version: 1, reason: "无审批权" },
    true,
  );
  // 两页先打开同一版申请，确保第二位投票人在版本冲突时需亲自复核。会签一票不足以更新额度。
  await final.getByText(/0\/2 已同意/).waitFor();
  for (const [index, p] of [lead, final].entries()) {
    await tab(p, "申请与审批");
    await p
      .getByLabel("操作说明（必填）")
      .filter({ visible: true })
      .fill("本期认可");
    if (!index) await shot(p, "07-review");
    if (index) {
      const [stale] = await Promise.all([
        p.waitForResponse(
          (r) =>
            r.request().method() === "POST" &&
            new URL(r.url()).pathname.endsWith("/cycle-studio"),
        ),
        button(p, "批准").click(),
      ]);
      assert.equal(stale.status(), 409, "旧会签版本应被拒绝");
      assert.equal((await stale.json()).error.param, "revision");
      await p.getByText(/记录已变化，本次操作未提交/).waitFor();
      await p.getByText(/1\/2 已同意/).waitFor();
      assert.equal(
        await p
          .getByLabel("操作说明（必填）")
          .filter({ visible: true })
          .inputValue(),
        "本期认可",
      );
      assert.equal(
        (await view("dev")).tickets[0].state,
        "pending",
        "旧版冲突不得自动投票",
      );
      await shot(p, "07-conflict");
    }
    await write(p, button(p, "批准"), "/cycle-studio");
    assert.equal(
      (await view("dev")).tickets[0].state,
      index === 0 ? "pending" : "applied",
    );
  }
  const active = (
    await api("admin", "/budget-cycles/periods?organization_id=" + org)
  ).periods;
  assert.equal(active.find((r) => r.user_id === ids.dev).total_budget, 1000);
  assert.equal(active.find((r) => r.user_id === ids.ops).total_budget, 300);
  await act(
    "dev",
    "submit",
    { form: dev, kind: "change", option: "B", reason: "再次改选" },
    true,
  );
  ok("员工改选、指定表单会签、查看权独立、投票写入和每期成功一次");
  const request = await act("dev", "submit", {
    form: dev,
    kind: "increase",
    amount: 800,
    reason: "部门额度不足",
  });
  // 不使用管理员替代真实审批人，校验差额提示、实际投票和额度池结果。该角色上下文由主流程退出时清理。
  await final.reload();
  await final
    .getByRole("tab", { name: "申请与审批", selected: true })
    .waitFor();
  await final.getByRole("spinbutton", { name: /实际批准增加额/ }).fill("500");
  await final.getByText(/差额.*300.*不会自动补发/).waitFor();
  await final
    .getByLabel("操作说明（必填）")
    .filter({ visible: true })
    .fill("先给可用余额");
  // 常见笔记本高度下主操作要在首屏可达，不要求先翻阅流程记录。
  await final.setViewportSize({ width: 1366, height: 768 });
  const decision = button(final, "批准");
  await final.evaluate(() => window.scrollTo(0, 0));
  const rect = await decision.boundingBox();
  assert(
    rect && rect.y >= 0 && rect.y + rect.height <= 768,
    "批准操作不在首屏",
  );
  await shot(final, "07-partial");
  await write(final, button(final, "批准"), "/cycle-studio", "approve");
  const partial = (await view("dev")).tickets.find((t) => t.id === request.id);
  assert.equal(partial.payload.accepted, 500);
  assert.equal(partial.state, "applied");
  const pool = (await view("lead")).pools[0];
  assert.equal(pool.available, 0);
  const extra = await act("lead", "submit", {
    team: teams.dev,
    kind: "department",
    amount: 300,
    reason: "本期部门项目",
  });
  await act("final", "approve", {
    id: extra.id,
    version: 1,
    reason: "批准当期追加",
  });
  assert.equal((await view("lead")).pools[0].available, 300);
  const applied = (await view()).rows.find(
    (r) => r.user === ids.dev && r.form === dev,
  );
  assert(
    applied.granted &&
      applied.answered === "B" &&
      applied.option === "A" &&
      applied.limit === 1500,
  );
  assert.equal(
    (await view("hr")).rows.find((r) => r.user === ids.dev && r.form === dev)
      .limit,
    undefined,
  );
  ok("部门池、个人部分批准、部门本期追加、原答卷与生效上限的授权隔离");
  const access = await pageAs("admin", "platform-permissions");
  await button(access, "审批模板").click();
  await access.getByText("关联审批流程", { exact: true }).waitFor();
  await shot(access, "08-workflows");
  await button(access, "English").click();
  await access.getByText("Workflow assignments", { exact: true }).waitFor();
  await shot(access, "09-en");
  const hr = await pageAs("hr");
  await tab(hr, "信息收集");
  await hr.getByText("员工填报情况", { exact: true }).waitFor();
  assert.equal(await hr.getByRole("button", { name: /导出员工填报明细/ }).count(), 0);
  const finance = await pageAs("finance");
  await tab(finance, "信息收集");
  const [download] = await Promise.all([
    finance.waitForEvent("download"),
    finance.getByRole("button", { name: /导出员工填报明细/ }).click(),
  ]);
  assert(!(await download.failure()));
  assert.equal(await finance.getByRole("button", { name: "补录" }).count(), 0);
  ok("平台权限、模板中英文、财务下载与 HR 界面隔离");
  fs.writeFileSync(
    root + "/sample.json",
    JSON.stringify({ org, ids, teams, dev, ops }),
    { mode: 0o600 },
  );
}
/** 在指定控件真正获得输入后按帧读取原生弹层或折叠区。入参为控件、交互类型和减弱动效偏好；
 * 这些伪元素不会把过渡事件传给 document，直接核实中间帧与最终可见状态，采样在结束或超时后停止。 */
async function measureOpen(control, kind, reduced) {
  await control.evaluate((el, mode) => {
    const picker = mode === "picker";
    const target = picker ? el : el.parentElement;
    const pseudo = picker ? "::picker(select)" : "::details-content";
    el.motionFrames = new Promise((resolve) => {
      const samples = [];
      const started = performance.now();
      function readFrame() {
        const opacity = Number(getComputedStyle(target, pseudo).opacity);
        samples.push(opacity);
        if (opacity === 1 || performance.now() - started > 1200)
          resolve(samples);
        else requestAnimationFrame(readFrame);
      }
      el.addEventListener(
        picker ? "pointerdown" : "keydown",
        () => requestAnimationFrame(readFrame),
        { once: true },
      );
    });
  }, kind);
  if (kind === "picker") await control.click();
  else await control.press("Enter");
  const values = await control.evaluate(async (el) => {
    const result = await el.motionFrames;
    delete el.motionFrames;
    return result;
  });
  assert.equal(values.at(-1), 1, kind + " 未正常显示");
  const intermediate = values.filter((x) => x > 0 && x < 1).length;
  console.log("FRAMES", kind, reduced ? "reduce" : "normal", intermediate);
  assert.equal(intermediate > 0, !reduced, kind + " 过渡与系统偏好不一致");
}
/** 通过真实浏览器观察页签、选单和不折叠选项。参数为已登录的管理员页面及测试表单编号。
 * 以浏览器实际过渡事件和最终状态判断，不依赖定时截图；仅在当前页面监听事件，结束后清除并恢复媒体设置。 */
async function checkMonthlyMotion(p, sample) {
  await p.emulateMedia({ reducedMotion: "no-preference" });
  // 管理员默认已经在信息收集页。先去额度页，确保采样覆盖实际的跨页操作。
  await tab(p, "周期模板");
  await p.getByText("额度生效时间（北京时间）", { exact: true }).waitFor();
  await p.evaluate(() => {
    const events = [];
    const tracker = new AbortController();
    for (const type of ["transitionrun", "animationstart"]) {
      document.addEventListener(
        type,
        (e) => {
          events.push(
            [
              e.target.tagName,
              e.pseudoElement,
              e.propertyName || e.animationName,
            ].join("/"),
          );
        },
        { signal: tracker.signal },
      );
    }
    window.monthlyMotionTest = { events, tracker };
  });
  await tab(p, "信息收集");
  const pick = p.getByRole("combobox", { name: "填报任务" });
  await pick.selectOption(sample.open.ops);
  const summary = p.getByText(/^查看选项（/);
  await p.getByRole("row").filter({ hasText: "小周" }).waitFor();
  const supported = await pick.evaluate((select) => ({
    picker: getComputedStyle(select).appearance === "base-select",
    details:
      CSS.supports("selector(details::details-content)") &&
      CSS.supports("interpolate-size: allow-keywords") &&
      CSS.supports("transition-behavior: allow-discrete"),
  }));
  if (supported.picker) {
    await measureOpen(pick, "picker", false);
    await p.waitForFunction(() => document.querySelector("select:open"));
    await shot(p, "27-picker");
    await p.keyboard.press("Escape");
    await p.waitForFunction(() => !document.querySelector("select:open"));
    assert.equal(
      await pick.inputValue(),
      sample.open.ops,
      "取消下拉不得修改当前期次",
    );
    assert(
      await pick.evaluate((el) => el === document.activeElement),
      "取消后焦点应留在选择器",
    );
  }
  await pick.selectOption(sample.open.survey);
  await p.getByText("文档整理", { exact: true }).first().waitFor();
  assert.equal(await summary.count(), 0);
  // 使用真实菜单项确认，而非直接改 value，避免有动画时选项被遮挡或误触。
  if (supported.picker) {
    await pick.click();
    await p.getByRole("option", { name: /研发 · 下期 AI 方案/ }).click();
    assert.equal(
      await pick.inputValue(),
      sample.open.dev,
      "点选后填报任务没有更新",
    );
    await p.getByRole("row").filter({ hasText: "小陈" }).waitFor();
  }
  const transitions = await p.evaluate(() => [
    ...new Set(window.monthlyMotionTest.events),
  ]);
  console.log("MOTION", JSON.stringify({ supported, transitions }));
  assert(transitions.includes("SPAN//transform"), "切页时选中条没有滑动");
  assert(
    transitions.some((x) => x.endsWith("/monthly-content-in")),
    "切表没有内容进场",
  );
  assert(
    transitions.some((x) => x.endsWith("/monthly-panel-in")),
    "切页没有过渡",
  );

  await p.emulateMedia({ reducedMotion: "reduce" });
  await p.evaluate(() => {
    window.monthlyMotionTest.events.length = 0;
  });
  await tab(p, "周期模板");
  await tab(p, "信息收集");
  await pick.selectOption(sample.open.dev);
  await p.getByRole("row").filter({ hasText: "小陈" }).waitFor();
  if (supported.picker) {
    await measureOpen(pick, "picker", true);
    await p.keyboard.press("Escape");
    assert.equal(
      await pick.inputValue(),
      sample.open.dev,
      "减弱动效时取消选择应保持期次",
    );
  }
  await pick.selectOption(sample.open.survey);
  await p.getByText("文档整理", { exact: true }).first().waitFor();
  assert.equal(await summary.count(), 0);
  const unwanted = await p.evaluate(() => {
    const { events, tracker } = window.monthlyMotionTest;
    tracker.abort();
    delete window.monthlyMotionTest;
    return events.filter(
      (x) =>
        x.includes("monthly-") ||
        x.includes("::details-content") ||
        x === "SPAN//transform",
    );
  });
  assert.deepEqual(unwanted, [], "降低动态效果时仍有月度动画");
  await p.emulateMedia({ reducedMotion: "no-preference" });
  console.log("PASS 页签滑动、菜单取消、选项常显与减少动态效果");
}
/** 管理员只读复现连续切表、查找与切期。传入当前库的样本编号，断言名单、操作、提醒与导出范围；
 * 除登录和下载筛选报表外不提交业务写入。截图供交付走查，关闭浏览器回收下载和独立会话。 */
async function checkReviewUI(sample) {
  const p = await pageAs("admin");
  await checkMonthlyMotion(p, sample);
  const pick = p.getByRole("combobox", { name: "填报任务" });
  const list = p.getByRole("region", { name: "员工填报情况" });
  const row = (who) => list.getByRole("row").filter({ hasText: who });
  for (let n = 0; n < 10; n++) {
    const survey = n % 2 === 1;
    await pick.selectOption(survey ? sample.open.survey : sample.open.dev);
    await row(survey ? "小周" : "小陈").waitFor();
    assert.equal(await list.count(), 1);
    assert.equal(await list.getByRole("table").count(), 1);
    assert.equal(await row(survey ? "小陈" : "小周").count(), 0);
    for (const name of ["补录", "批量预检", "确认发放", "前往预检与发放"])
      assert.equal(await button(p, name).count(), 0, name);
    if (survey) {
      assert.equal(
        await p.getByRole("button", { name: /导出额度使用明细/ }).count(),
        0,
      );
      assert(!(await list.innerText()).includes("$1,000"));
    }
  }
  await shot(p, "20-survey");
  await pick.selectOption(sample.open.dev);
  await row("小陈").waitFor();
  // 筛选空结果不能将全员误当成当前导出范围，清空筛选后应恢复原始授权名单。
  await list.getByLabel("搜索姓名、邮箱或团队").fill("no-fixture-match-312");
  await list.getByRole("button", { name: /^本人填写/ }).click();
  await button(list, "清除筛选").waitFor();
  assert.equal(await list.getByLabel(/导出当前筛选/).count(), 0);
  assert.equal(
    await list.getByRole("button", { name: /导出员工填报明细/ }).count(),
    0,
  );
  await button(list, "清除筛选").click();
  await row("小陈").waitFor();
  await list.getByLabel("搜索姓名、邮箱或团队").fill("小林");
  assert.equal(await row("小陈").count(), 0);
  await list.getByLabel(/导出当前筛选（1 人）/).waitFor();
  if (schema === "acceptance") {
    const [res, dl] = await Promise.all([
      p.waitForResponse(
        (r) => r.url().includes("/export?") && r.request().method() === "POST",
      ),
      p.waitForEvent("download"),
      list.getByRole("button", { name: /导出员工填报明细/ }).click(),
    ]);
    assert.deepEqual(res.request().postDataJSON().user_ids, [sample.ids.dev]);
    assert.equal(res.status(), 200);
    assert(!(await dl.failure()));
  }
  await pick.selectOption(sample.open.ops);
  await row("小周").waitFor();
  assert.equal(await list.getByLabel("搜索姓名、邮箱或团队").inputValue(), "");
  // 体验环境可能已被自测填过，按真实答卷校验来源，隔离空库仍必须是未填。
  const opsRow = row("小周");
  await opsRow
    .getByText(schema === "acceptance" ? /^未填$/ : /^(本人填写|未填|补录)$/)
    .waitFor();
  await shot(p, "21-collecting");
  await p.setViewportSize({ width: 390, height: 940 });
  // 窄屏发生换行时，选中条的边界必须随实际按钮重新测量，不能沿用桌面坐标。
  await tab(p, "周期模板");
  await tab(p, "信息收集");
  await row("小周").waitFor();
  const nav = p.getByRole("tablist", { name: "月度填报", exact: true });
  await nav.evaluate(async (list) => {
    await Promise.allSettled(
      list.getAnimations({ subtree: true }).map((a) => a.finished),
    );
  });
  const offset = await nav.evaluate((list) => {
    const selected = list
      .querySelector('[role="tab"][aria-selected="true"]')
      .getBoundingClientRect();
    const indicator = list
      .querySelector('[role="presentation"]')
      .getBoundingClientRect();
    return Math.max(
      ...["left", "right", "top", "bottom"].map((edge) =>
        Math.abs(selected[edge] - indicator[edge]),
      ),
    );
  });
  assert(offset < 2, "窄屏切换后选中条未对齐，偏差 " + offset + "px");
  await row("小周").scrollIntoViewIfNeeded();
  await shot(p, "22-small");
  assert(
    await p.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth + 1,
    ),
  );
  await p.setViewportSize({ width: 1440, height: 980 });
  await pick.selectOption(sample.dev);
  await row("小陈").waitFor();
  await row("小林")
    .getByText(/A · 公司网关/)
    .first()
    .waitFor();
  await row("小林")
    .getByText(/调整后上限.*1,500/)
    .waitFor();
  await row("小林").getByText("已改选", { exact: true }).waitFor();
  await shot(p, "23-closed");
  await list.getByRole("button", { name: /^已补录/ }).click();
  await row("小陈").waitFor();
  assert.equal(await row("小林").count(), 0, "补录筛选不能混入员工答卷");
  await list.getByRole("button", { name: /^本人填写/ }).click();
  await row("小林").waitFor();
  assert.equal(await row("小陈").count(), 0, "员工填写不应计入授权补录");
  await list.getByRole("button", { name: /^全部\s*2$/ }).click();
  await button(list, "前往预检与发放").click();
  const target = p.getByRole("combobox", { name: "指定表单", exact: true });
  await target.waitFor();
  assert.equal(await target.inputValue(), sample.dev);
  await tab(p, "信息收集");
  assert.equal(await pick.inputValue(), sample.dev);
  // 模板库和新建表单共用收集入口，关闭弹窗保持原表；只在额度明细中查账本，独立发放页由表单决定周期。
  await button(p, "新建表单").click();
  await p.getByRole("dialog").waitFor();
  await p.keyboard.press("Escape");
  assert.equal(await pick.inputValue(), sample.dev);
  await tab(p, "预算管理");
  await button(p, "额度选项库").click();
  await p.getByLabel("搜索模板名或选项").fill("研发通用");
  assert.equal(await p.getByText("对比同一周期的方案").count(), 0);
  await shot(p, "30-plans");
  await p.keyboard.press("Escape");
  await tab(p, "预检与发放");
  const period = p.getByRole("combobox", { name: "指定表单", exact: true });
  await period.selectOption(sample.dev);
  assert.equal(
    await p.getByRole("combobox", { name: /额度周期（北京时间）/ }).count(),
    0,
  );
  assert.equal(
    await period.getByRole("option", { name: /全部表单|AI 工具意向/ }).count(),
    0,
  );
  await period.waitFor();
  const selectedPeriod = await period.inputValue();
  await button(p, "额度明细").click();
  const ledger = p.getByRole("dialog").first();
  await ledger
    .getByRole("combobox", { name: /额度周期（北京时间）/ })
    .waitFor();
  await shot(p, "24-period");
  await button(ledger, "导出周期报表").click();
  const modal = p.getByRole("dialog").last();
  const from = await modal.getByLabel("统计开始（北京时间，含）").inputValue();
  const until = await modal
    .getByLabel("统计结束（北京时间，不含）")
    .inputValue();
  assert.equal(new Date(until + "+08:00").getTime(), Date.parse(sample.next));
  assert(Date.parse(from + "+08:00") < Date.now());
  await p.keyboard.press("Escape");
  await p.getByLabel("统计开始（北京时间，含）").waitFor({ state: "hidden" });
  await p.keyboard.press("Escape");
  await p.getByRole("dialog").waitFor({ state: "hidden" });
  assert.equal(await period.inputValue(), selectedPeriod);
  assert.equal(await button(p, "预算管理").count(), 0);
  const board = p
    .locator("section")
    .filter({
      has: p.getByRole("heading", { name: "批量预检与发放", exact: true }),
    })
    .last();
  await board.getByText(/到期仍待确认/).waitFor();
  assert.equal(
    await board.getByRole("checkbox", { name: /选择 小林/ }).count(),
    0,
    "不能再勾选已生效人员",
  );
  // 切换可预检和已发放筛选时检查控件与列头位置稳定，未确认的人不能被已生效筛选误选。仅修改本地筛选。
  const appliedFilter = board.getByRole("button", { name: /^已生效\s*1$/ });
  await appliedFilter.scrollIntoViewIfNeeded();
  // 先等待前一次报表弹窗的关闭动画，避免把弹层焦点恢复误认为筛选引起的跳动。
  await appliedFilter.evaluate(async (el) => {
    await Promise.all(
      el.ownerDocument
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().endTime < 1000)
        .map((a) => a.finished.catch(() => {})),
    );
  });
  const firstPosition = await appliedFilter.boundingBox();
  const personHeading = board.getByRole("columnheader", { name: "成员与团队" });
  const col = await personHeading.boundingBox();
  for (const label of [/^已生效\s*1$/, /^可预检\s*1$/, /^全部\s*2$/]) {
    await board.getByRole("button", { name: label }).click();
    const pos = await appliedFilter.boundingBox();
    console.log(
      "FILTER",
      JSON.stringify({
        firstPosition,
        pos,
        col,
        next: await personHeading.boundingBox(),
        view: await board.boundingBox(),
      }),
    );
    assert(
      Math.abs(firstPosition.x - pos.x) < 2 &&
        Math.abs(firstPosition.y - pos.y) < 2,
      "状态栏切换跳动",
    );
    assert(
      Math.abs(col.x - (await personHeading.boundingBox()).x) < 2 &&
        Math.abs(col.width - (await personHeading.boundingBox()).width) < 2,
      "勾选列跳动",
    );
  }
  const byForm = period;
  await byForm.selectOption(sample.dev);
  const byOption = board.getByRole("combobox", { name: "方案选项" });
  await byOption.selectOption("A");
  assert.equal(
    await board.getByRole("row").filter({ hasText: "小周" }).count(),
    0,
  );
  assert.equal(
    await board.getByRole("row").filter({ hasText: "小陈" }).count(),
    1,
  );
  await byOption.selectOption("");
  // 勾选补录人员只读核实首次选择，待确认金额与已发放分开，体验库不执行预检或确认。
  const lateCheck = board.getByRole("checkbox", { name: /选择 小陈/ });
  await lateCheck.check();
  await board.getByText(/未填写，未选择任何额度/).waitFor();
  await board
    .getByText(/拟发.*1,000/)
    .first()
    .waitFor();
  assert.equal(await button(board, "确认发放").count(), 0);
  await lateCheck.scrollIntoViewIfNeeded();
  await shot(p, "32-supplement");
  await byForm.selectOption(sample.ops);
  assert.equal(await lateCheck.count(), 0);
  assert.equal(await board.getByLabel("操作说明（必填）").count(), 0);
  await tab(p, "发放记录");
  await p
    .getByText(/^已解决 1 人/)
    .first()
    .click();
  await p.getByText("已解决 · 已补发", { exact: true }).waitFor();
  await p.getByText(/后续批次/).scrollIntoViewIfNeeded();
  assert.equal(await p.getByText("尚未解决 1 人").count(), 0);
  await shot(p, "33-history");
  await tab(p, "预检与发放");
  await period.selectOption(sample.ops);
  await board
    .getByRole("combobox", { name: "团队", exact: true })
    .selectOption(sample.teams.ops);
  assert.equal(await board.getByText(/到期仍待确认/).count(), 0);
  assert.equal(
    await board.getByRole("row").filter({ hasText: "小陈" }).count(),
    0,
  );
  await shot(p, "25-grant");
  await period.selectOption(sample.open.dev);
  await board.getByRole("row").filter({ hasText: "小陈" }).waitFor();
  assert.equal(await board.getByText(/到期仍待确认/).count(), 0);
  assert.equal(await button(board, "确认发放").count(), 0);
  await shot(p, "26-next");
  await tab(p, "周期模板");
  await p.getByText("额度生效时间（北京时间）", { exact: true }).waitFor();
  assert.equal(await p.getByRole("tab", { name: "团队方案" }).count(), 0);
  assert.equal(await p.getByText("权限内成员周期", { exact: true }).count(), 0);
  assert.equal(
    await p.getByRole("checkbox", { name: "每月自动续期额度" }).count(),
    0,
  );
  assert.equal(await button(p, "修改日期").count(), 0);
  await shot(p, "34-settings");
  await tab(p, "部门额度池");
  await p.getByRole("group", { name: "额度变化" }).waitFor();
  await button(p, "近 7 天").click();
  await p.getByText(/个时间点/).waitFor();
  await shot(p, "35-trend");
  // 授权管理员按团队、表单查看个人已发与团队计入额；全选视图只读，不能一次编辑所有团队。
  const scopeTeam = p.getByRole("combobox", { name: "团队", exact: true });
  await scopeTeam.selectOption(sample.teams.ops);
  await scopeTeam.selectOption(sample.teams.dev);
  await scopeTeam.selectOption("*");
  await p
    .getByRole("heading", { name: "按表单核对额度", exact: true })
    .waitFor();
  assert.equal(await button(p, "设置基础方案").count(), 0);
  const source = p.getByRole("combobox", { name: "筛选来源表单" });
  await source.selectOption(sample.ops);
  const contributions = p.getByRole("table").filter({ hasText: "团队与表单" });
  await contributions
    .getByRole("row")
    .filter({ hasText: "运营团队" })
    .first()
    .waitFor();
  assert.equal(
    await contributions
      .getByRole("row")
      .filter({ hasText: "研发团队" })
      .count(),
    0,
  );
  await source.selectOption("");
  assert.equal(
    await contributions
      .getByRole("row")
      .filter({ hasText: "研发 · 本期 AI 方案" })
      .count(),
    1,
    "同一团队和表单只显示一行",
  );
  await shot(p, "46-all-pools");
  await scopeTeam.selectOption(sample.teams.dev);
  await button(p, "设置基础方案").click();
  await p
    .getByRole("dialog")
    .getByText(/1,500.*×.*1 人/)
    .first()
    .waitFor();
  await p.keyboard.press("Escape");
  console.log("PASS 全部授权团队、表单归因、部门池公式和只读边界");
  await tab(p, "信息收集");
  await pick.selectOption(sample.open.ops);
  await row("小周").waitFor();
  assert.equal(await pick.inputValue(), sample.open.ops);
  assert.equal(await row("小陈").count(), 0);
  // 切换英文后保留表单原文，核对人员模板、单次排期、草稿用途和默认流程；退出弹窗后不保存页面修改。
  await button(p, "English").click();
  await tab(p, "Budget management");
  await button(p, "New plan").waitFor();
  await button(p, "Allowance options").waitFor();
  await tab(p, "Issuance records");
  await p.getByRole("combobox", { name: "Record type" }).waitFor();
  await tab(p, "Cycle schedule");
  await p
    .getByText("Allowance dates (Beijing time)", { exact: true })
    .waitFor();
  await p.getByText("Dates locked by published forms").waitFor();
  await tab(p, "Information collection");
  await button(p, "Create form").click();
  const editor = p.getByRole("dialog");
  await editor
    .getByRole("combobox", { name: "Apply audience template" })
    .waitFor();
  await editor.getByRole("radio", { name: "Link an allowance cycle" }).check();
  await editor
    .getByRole("option", { name: /研发通用/ })
    .first()
    .waitFor({ state: "attached" });
  assert.equal(
    await editor.getByText("关联额度周期", { exact: true }).count(),
    0,
  );
  await shot(p, "45-form-en");
  await p.keyboard.press("Escape");
  console.log("PASS 英文周期、模板及建表模式，保留中文用户内容");
  await p.context().close();
  console.log("PASS 十次切表、名单与筛选、390px、周期起止和发放范围");
}
/** 体验数据初始化完成后，用独立浏览器会话验证每个岗位的页面和操作边界。
 * 只在本机演示库读预置表单，不保存答卷或动用额度。每个账号完成后关闭上下文。
 */
async function verifyExperience() {
  const sample = JSON.parse(fs.readFileSync(root + "/sample.json", "utf8"));
  await checkReviewUI(sample);
  for (const line of fs
    .readFileSync(root + "/accounts.txt", "utf8")
    .trim()
    .split("\n")) {
    const [, email, password] = line.split("\t");
    const code = email.split("@")[0];
    accounts[code] = { email, password };
    const p = await pageAs(
      code,
      code === "admin" ? "platform-permissions" : "monthly-forms",
    );
    const text = (name) => p.getByText(name, { exact: true }).first();
    const pickForm = async (id) =>
      p.getByRole("combobox", { name: "填报任务" }).selectOption(id);
    if (code === "admin") {
      await button(p, "创建角色").waitFor();
      await text("人事 · 研发收集").waitFor();
      await shot(p, "12-access");
      await p
        .getByText(/^当前组织/)
        .first()
        .waitFor();
      assert.equal(
        await p.getByRole("combobox", { name: "当前组织" }).count(),
        0,
      );
      assert.equal(await button(p, "团队模型（只读）").count(), 0);
      await button(p, "审批模板").click();
      await p.getByLabel("搜索模板名或审批节点").fill("部门会签");
      await text("部门会签").waitFor();
      await p.getByLabel("搜索模板名或审批节点").fill("");
      // 检查模板已移除抄送和金额门槛，修订仍有版本提示。只操作临时编辑区，退出不产生模板版本。
      await button(p, "编辑模板").first().click();
      const name = p.getByLabel("模板名称", { exact: true });
      await p.getByText(/保留原名即可更新/).waitFor();
      await name.fill("临时核对流程");
      await text("名称已更改，将另存为新模板。").waitFor();
      await button(p, "添加审批节点").click();
      assert.equal(
        await p.getByRole("combobox", { name: "抄送时点" }).count(),
        0,
      );
      assert.equal(
        await p.getByRole("combobox", { name: "何时需要此节点" }).count(),
        0,
      );
      await text("待填写节点名称").scrollIntoViewIfNeeded();
      await shot(p, "43-preview");
      await button(p, "取消").click();
      await shot(p, "35-rules");
      assert.equal(await p.getByLabel("试算增加金额（美元）").count(), 0);
      assert.equal(await button(p, "保存关联").count(), 0);
      await text("关联审批流程").waitFor();
      // 预览替换版本时需展示两个不同的节点配置。清除预选，不改变已存在的关联。
      const flow = p.getByRole("combobox", { name: "审批流程", exact: true });
      await flow.selectOption({ label: "部门会签" });
      const difference = p.getByRole("region", { name: "切换前核对流程差异" });
      await difference.getByText(/1 个节点有变化/).waitFor();
      await button(p, "保存关联").waitFor();
      assert(await button(p, "保存关联").isEnabled());
      await difference.scrollIntoViewIfNeeded();
      await shot(p, "19-flow-change");
      await flow.selectOption("");
      await button(p, "English").click();
      await text("Workflow assignments").waitFor();
      assert((await p.locator("body").innerText()).includes("On completion"));
      await shot(p, "18-flow-en");
    } else if (code === "late") {
      await tab(p, "我的填报");
      await button(p, "额度明细").click();
      await p
        .getByRole("dialog")
        .getByText(/等待管理员确认/)
        .first()
        .waitFor();
      assert(!(await p.locator("main").first().innerText()).includes("在途"));
      await shot(p, "13-waiting");
    } else if (["dev", "ops"].includes(code)) {
      await chooseSubmission(p, sample.open[code]);
      await p.getByRole("radio", { name: /B ·/ }).waitFor();
      assert.equal(await p.getByRole("radio").count(), code === "dev" ? 3 : 2);
      await p
        .getByText(code === "dev" ? /500\.00/ : /300\.00/)
        .first()
        .waitFor();
      await shot(p, "11-ready-" + code);
      await chooseSubmission(p, sample.open.survey);
      await text("只记录选择，不发放额度。").waitFor();
      await shot(p, "14-survey-" + code);
    } else if (code === "lead" || code === "budget") {
      await tab(p, code === "lead" ? "部门额度池" : "预检与发放");
      if (code === "lead") {
        await p
          .getByRole("heading", { name: "部门额度池", exact: true })
          .waitFor();
        assert.equal(await button(p, "设置基础方案").count(), 0);
        assert.equal(await button(p, "确认发放").count(), 0);
      } else {
        await text("批量预检与发放").waitFor();
        await p
          .getByText(/到期仍待确认/)
          .first()
          .waitFor();
        assert.equal(await p.getByRole("tab", { name: "周期设置" }).count(), 0);
      }
      await shot(p, "15-" + code);
    } else if (code === "final") {
      if (code === "final") {
        await p
          .getByRole("tab", { name: "申请与审批", selected: true })
          .waitFor();
        await p
          .getByRole("button", { name: "待我审批", pressed: true })
          .waitFor();
      } else await tab(p, "申请与审批");
      await button(p, "待我审批").click();
      await p
        .locator("details summary")
        .filter({ hasText: /小林/ })
        .first()
        .waitFor();
      {
        await button(p, "批准").first().waitFor();
        await text("变动金额").waitFor();
        await text("+$100").waitFor();
        // 调整示例只在当前页面预览，错误金额保持不可批准。最后清空，任何角色都不提交。
        const amount = p
          .getByRole("spinbutton", { name: /实际批准增加额/ })
          .first();
        const note = p
          .getByRole("textbox", { name: "操作说明（必填）" })
          .first();
        await note.fill("仅预览，不提交");
        await amount.fill("50");
        await text("+$50").waitFor();
        await text("$1,550").waitFor();
        await p.getByText(/差额.*50.*不会自动补发/).waitFor();
        assert(await button(p, "批准").first().isEnabled());
        await amount.fill("110");
        await p
          .getByRole("alert")
          .filter({ hasText: /增加额/ })
          .first()
          .waitFor();
        assert(await button(p, "批准").first().isDisabled());
        await note.fill("");
        await amount.fill("");
        await text("+$100").waitFor();
      }
      await shot(p, "16-" + code);
    } else if (code === "hr" || code === "finance") {
      await p.getByRole("tab", { name: "信息收集", selected: true }).waitFor();
      await pickForm(sample.dev);
      if (code === "hr") {
        await text("员工填报情况").waitFor();
        assert.equal(
          await p.getByRole("button", { name: /导出员工填报明细/ }).count(),
          0,
        );
        assert.equal(
          await p.locator("option[value='" + sample.ops + "']").count(),
          0,
        );
        await button(p, "新建表单").waitFor();
      } else {
        await p.getByRole("button", { name: /导出员工填报明细/ }).waitFor();
        assert.equal(await button(p, "新建表单").count(), 0);
        assert.equal(await button(p, "补录").count(), 0);
      }
      await shot(p, "17-" + code);
    } else {
      assert.equal(code, "grant");
      await tab(p, "我的填报");
      await text("暂无分配给你的已发布表单。").waitFor();
      assert.equal(await button(p, "额度明细").count(), 0);
      for (const name of ["预检与发放", "团队方案", "部门额度池"])
        assert.equal(await p.getByRole("tab", { name }).count(), 0);
      assert.equal(await p.getByRole("tab", { name: "信息收集" }).count(), 0);
    }
    assert.equal(await p.getByText("操作未完成", { exact: true }).count(), 0);
    ok("体验角色 · " + code);
    await p.context().close();
  }
  assert.equal(checks.length, 11);
}
/** 在已造好的验收库中继续执行终态测试。参数为本次专用数据的后台编号，要求处于 33221 和 acceptance。
 * 实际拒绝、补发、归档均通过 UI，接口检查财务无审批权和拒绝后的金额。只允许一次性验收库执行，结束由外层销毁该库。 */
async function completeTaskChecks() {
  assert.equal(schema, "acceptance");
  assert.equal(url, "http://127.0.0.1:33221");
  const sample = JSON.parse(fs.readFileSync(root + "/sample.json", "utf8"));
  org = sample.org;
  Object.assign(ids, sample.ids);
  Object.assign(teams, sample.teams);
  for (const line of fs
    .readFileSync(root + "/accounts.txt", "utf8")
    .trim()
    .split("\n")) {
    const [, email, password] = line.split("\t");
    const code = email.split("@")[0];
    accounts[code] = { email, password };
    await auth(code);
  }
  const periods = async () =>
    (await api("admin", "/budget-cycles/periods?organization_id=" + org))
      .periods;
  // 在可销毁库用一次保存完成名单、方案、周期和审批关联。更改人员模板后历史草稿仍保持快照，并验证未授权账号拿不到模板。
  if (process.env.STUDIO_ACTIONS === "templates") {
    const space = await view();
    const people = space.templates.find(
      (t) => t.kind === "audience" && t.name === "研发名单",
    );
    const plan = space.templates.find(
      (t) => t.kind === "plan" && t.name === "研发通用",
    );
    const review = space.templates.find(
      (t) => t.kind === "flow" && t.name === "负责人复核",
    );
    assert(people && plan && review);
    assert(!(await view("dev")).templates?.some((t) => t.kind === "audience"));
    const before = await periods();
    const page = await pageAs("admin");
    await tab(page, "信息收集");
    await button(page, "新建表单").click();
    const d = page.getByRole("dialog");
    await d.getByLabel("问题标题").fill("研发 · 模板冲突验证");
    await d.getByRole("radio", { name: "关联额度周期" }).check();
    await d
      .getByRole("combobox", { name: "套用人员模板" })
      .selectOption(people.id);
    await d
      .getByRole("combobox", { name: "选择选项组", exact: true })
      .selectOption(plan.id);
    await d
      .getByRole("combobox", { name: "发放批次审批", exact: true })
      .selectOption(review.id);
    await d
      .getByLabel("截止时间", { exact: true })
      .fill(
        new Date(Date.parse(sample.next) + 28800000 + 3600000)
          .toISOString()
          .slice(0, 16),
      );
    await d.getByText("填报截止时间不能晚于额度生效时间。").waitFor();
    assert(await button(d, "保存草稿").isDisabled());
    await d
      .getByLabel("截止时间", { exact: true })
      .fill(
        new Date(Date.parse(sample.next) + 28800000 - 3600000)
          .toISOString()
          .slice(0, 16),
      );
    await shot(page, "42-linked");
    const result = (await write(page, button(d, "保存草稿"), "/monthly-forms"))
      .form;
    assert(
      result.linked &&
        result.template_id === plan.id &&
        Date.parse(result.period_start) === Date.parse(sample.next) &&
        Date.parse(result.period_end) === Date.parse(sample.end),
    );
    assert(
      (await view()).links.some(
        (l) =>
          l.trigger === "batch" &&
          l.template === review.id &&
          l.scope === "form:" + result.id,
      ),
    );
    await act("admin", "template", {
      kind: "audience",
      name: people.name,
      version: people.version,
      spec: { team_ids: [teams.dev], user_ids: [ids.dev] },
    });
    const read = (await api("admin", "/monthly-forms/" + result.id)).form;
    assert.deepEqual(read.user_ids.slice().sort(), [ids.dev, ids.late].sort());
    await api(
      "admin",
      "/monthly-forms/" + result.id + "/publish",
      { revision: read.revision },
      "POST",
      true,
    );
    assert.deepEqual(await periods(), before);
    await page.context().close();
    ok(
      "建表直接选名单、方案和发放审批，窗口校验、名单版本隔离、越权与重复发布拦截，余额不变",
    );
    return;
  }
  // 使用上一步已修订的人员模板，测试自动刷新版本后新方案不会包含先前已移出的人员。测试结束按隔离库整体回收。
  if (process.env.STUDIO_ACTIONS === "multi") {
    const space = await view();
    const people = space.templates.find(
      (t) => t.kind === "audience" && t.name === "研发名单",
    );
    const plan = space.templates.find(
      (t) => t.kind === "plan" && t.name === "研发通用",
    );
    const review = space.templates.find(
      (t) => t.kind === "flow" && t.name === "负责人复核",
    );
    assert(people && plan && review);
    assert(!(await view("dev")).templates?.some((t) => t.kind === "audience"));
    const before = await periods();
    const page = await pageAs("admin");
    const d = page.getByRole("dialog");
    // 在现有已发布期次之后手动新增另一期。通过浏览器关联组合模板，保存和刷新后才建表，最后验证发布没有更动个人台账。
    await tab(page, "周期模板");
    await button(page, "新建周期").click();
    const from = page.getByLabel("生效时间", { exact: true });
    const suggested = await from.inputValue();
    await from.fill(
      new Date(Date.parse(sample.end) + 28800000 - 60000)
        .toISOString()
        .slice(0, 16),
    );
    await page.getByText(/优先扣最早到期/).waitFor();
    assert(await button(page, "预览周期").isEnabled());
    await from.fill(suggested);
    await write(page, button(page, "预览周期"), "/budget-cycles/preview");
    await write(page, button(page, "保存周期"), "/budget-cycles");
    const periodsView = (await view()).windows;
    assert.equal(periodsView.length, 2);
    assert.equal(Date.parse(periodsView[0].start), Date.parse(sample.next));
    const second = periodsView[1];
    assert.equal(Date.parse(second.start), Date.parse(sample.end));
    await page.getByText("02", { exact: true }).waitFor();
    await shot(page, "47-manual-periods");
    assert.deepEqual(
      people.spec.user_ids,
      [ids.dev],
      "新方案应使用已修订的名单",
    );
    await tab(page, "预算管理");
    await button(page, "新建方案").click();
    await d.getByLabel("方案名称", { exact: true }).fill("跨期研发");
    await d.getByLabel("问题标题").fill("研发 · 多期发放验收");
    await d.getByRole("radio", { name: "关联额度周期" }).check();
    const windowSelect = d.getByRole("combobox", {
      name: "额度周期（北京时间）",
    });
    assert.equal(await windowSelect.inputValue(), "");
    await windowSelect.selectOption(second.start + "|" + second.end);
    await d
      .getByRole("combobox", { name: "套用人员模板" })
      .selectOption(people.id);
    await d
      .getByRole("combobox", { name: "选择选项组", exact: true })
      .selectOption(plan.id);
    await d
      .getByRole("combobox", { name: "发放批次审批", exact: true })
      .selectOption(review.id);
    const prepared = await write(page, button(d, "保存方案"), "/cycle-studio");
    const freshSpace = await view();
    const template = freshSpace.templates.find((t) => t.id === prepared.id);
    assert.equal(template.kind, "bundle");
    assert.equal(template.spec.bundle.approvals.batch.template, review.id);
    assert(!freshSpace.rows.some((r) => r.title === "研发 · 多期发放验收"));
    assert(!(await view("dev")).templates?.some((t) => t.kind === "bundle"));
    await page.getByText("跨期研发", { exact: true }).first().waitFor();
    await shot(page, "48-bundle");
    await page.reload();
    await tab(page, "信息收集");
    await button(page, "新建表单").click();
    await d
      .getByRole("combobox", { name: "套用已有方案" })
      .selectOption(template.id);
    assert.equal(
      await windowSelect.inputValue(),
      second.start + "|" + second.end,
    );
    assert.equal(
      await d.getByLabel("问题标题").inputValue(),
      "研发 · 多期发放验收",
    );
    assert.equal(
      await d
        .getByRole("combobox", { name: "发放批次审批", exact: true })
        .inputValue(),
      review.id,
    );
    const created = (await write(page, button(d, "保存草稿"), "/monthly-forms"))
      .form;
    assert.deepEqual(created.user_ids, [ids.dev]);
    assert.equal(Date.parse(created.period_start), Date.parse(second.start));
    await button(page, "核对并发布").click();
    await write(page, button(d, "确认发布"), "/publish");
    const selected = (await view("dev")).rows.find(
      (r) => r.form === created.id,
    );
    assert(selected && selected.state === "collecting" && !selected.granted);
    assert.deepEqual(await periods(), before);
    ok(
      "两期并存、交叉阻断、组合方案存储和隔离、套用第二期表单并发布，未自动发放",
    );
    await page.context().close();
    return;
  }
  // 只在可整体回收的验收库验证上限来源切换与手动排期锁定，比较前后个人台账，禁止用体验库执行。
  if (process.env.STUDIO_ACTIONS === "policy") {
    const before = await periods();
    const page = await pageAs("admin");
    await tab(page, "部门额度池");
    await page
      .getByRole("combobox", { name: "团队", exact: true })
      .selectOption(teams.dev);
    await page.getByRole("group", { name: "额度变化" }).waitFor();
    await button(page, "设置基础方案").click();
    await page.getByRole("radio", { name: /每期固定/ }).check();
    const amount = page.getByRole("spinbutton", { name: /每期基础额度/ });
    const reason = page.getByRole("textbox", { name: /变更原因/ });
    await amount.fill("10");
    await reason.fill("验收不足上限");
    await page.getByText(/本期至少需要/).waitFor();
    assert(await button(page, "确认变更上限").isDisabled());
    await amount.fill("4000");
    await reason.fill("验收固定部门池");
    await write(page, button(page, "确认变更上限"), "/cycle-studio");
    await page.getByText("每期固定", { exact: true }).waitFor();
    const fixed = (await view()).pools.find((x) => x.team === teams.dev);
    assert.equal(fixed.mode, "fixed");
    assert.equal(fixed.limit, 4000 + fixed.extra);
    await button(page, "设置基础方案").click();
    await page.getByRole("radio", { name: /按方案汇总/ }).check();
    await reason.fill("验收按方案汇总");
    await write(page, button(page, "确认变更上限"), "/cycle-studio");
    await page.getByText("按方案汇总", { exact: true }).waitFor();
    const plan = (await view()).pools.find((x) => x.team === teams.dev);
    assert.equal(plan.mode, "plan");
    assert.equal(plan.limit, plan.derived + plan.extra);
    assert.equal(plan.assigned, fixed.assigned);
    await button(page, "近 90 天").click();
    await page.getByRole("group", { name: "额度变化" }).waitFor();
    await shot(page, "36-policy");
    assert.deepEqual(await periods(), before);
    ok("额度池不足阻止提交，固定与按方案汇总可互换，已批增额保留，个人账不变");
    await tab(page, "周期模板");
    await page.getByText("已发布，日期已锁定").waitFor();
    assert.equal(await button(page, "修改日期").count(), 0);
    assert.equal(
      await page.getByRole("checkbox", { name: "每月自动续期额度" }).count(),
      0,
    );
    const policy = (await api("admin", "/budget-cycles?organization_id=" + org))
      .policy;
    await api(
      "admin",
      "/budget-cycles",
      {
        organization_id: org,
        from_forms: true,
        enabled: true,
        revision: policy.revision,
        manual_start: (await view()).next,
        manual_end: new Date(
          Date.parse((await view()).end) + 60000,
        ).toISOString(),
        schedule: { timezone: "Asia/Shanghai", day: 0, hour: 0, minute: 0 },
        user_ids: [],
        overrides: [],
        default_budget: 0,
      },
      "PUT",
      true,
    );
    await shot(page, "37-locked");
    assert.deepEqual(await periods(), before);
    ok("已发布的日期不可改写，现有账本不变");
    await page.context().close();
    return;
  }
  if (process.env.STUDIO_ACTIONS === "decide") {
    const pending = (await view("final")).tickets.find(
      (t) => t.kind === "increase" && t.can_vote,
    );
    assert(
      pending && pending.payload.delta === 100 && pending.payload.old === 1500,
    );
    const last = await pageAs("final");
    await last
      .getByRole("tab", { name: "申请与审批", selected: true })
      .waitFor();
    await last.getByText("等你处理", { exact: true }).waitFor();
    await last
      .getByRole("textbox", { name: "操作说明（必填）" })
      .fill("本次拒绝，保留原上限");
    await write(last, button(last, "拒绝"), "/cycle-studio");
    assert.equal(
      (await view("dev")).tickets.find((t) => t.id === pending.id).state,
      "rejected",
    );
    assert.equal(
      (await periods()).find((p) => p.user_id === ids.dev).total_budget,
      1500,
    );
    await act(
      "final",
      "approve",
      { id: pending.id, version: pending.revision, reason: "旧票重放" },
      true,
    );
    ok("终审拒绝、旧票拦截、申请人可见结果且原额度不变");
    const issuer = await pageAs("budget");
    await issuer
      .getByRole("tab", { name: "预检与发放", selected: true })
      .waitFor();
    await issuer.getByRole("checkbox", { name: /选择 小陈/ }).check();
    const impact = issuer.getByRole("region", { name: "本批发放影响" });
    await impact.getByText(/本期已于/).waitFor();
    await issuer
      .getByRole("textbox", { name: "发放备注（选填）" })
      .fill("到期补发测试");
    await write(issuer, button(issuer, "批量预检"), "/cycle-studio");
    await button(issuer, "确认发放").waitFor();
    await impact.getByText(/本期已于.*复核并补发/).waitFor();
    await impact
      .getByRole("status")
      .filter({ hasText: /预检通过.*尚未发放/ })
      .waitFor();
    assert.equal(
      (await view("late")).rows.find((r) => r.form === sample.dev).state,
      "waiting",
    );
    await shot(issuer, "38-catchup");
    await write(issuer, button(issuer, "确认发放"), "/cycle-studio");
    const row = (await view("late")).rows.find((r) => r.form === sample.dev);
    assert(row.granted && row.own.total === 1000 && row.state === "applied");
    assert.equal(
      (await view()).history.filter(
        (r) => r.user === ids.late && r.state === "applied",
      ).length,
      1,
    );
    const employee = await pageAs("late");
    await chooseSubmission(employee, sample.dev);
    await employee.getByText("已生效", { exact: true }).first().waitFor();
    await shot(employee, "39-issued");
    ok("专员补发、小陈本人查看、后台实发一次且未填不按零元记账");
    return;
  }
  assert.equal(process.env.STUDIO_ACTIONS, "survey");
  const id = sample.open.survey;
  const before = await periods(),
    history = (await view()).history;
  const participant = await pageAs("dev", "monthly-forms", 390);
  await chooseSubmission(participant, id);
  await participant.getByRole("radio", { name: "代码助手" }).check();
  await write(participant, button(participant, "保存选择"), "/response");
  await participant.getByText(/选择已保存。这份问卷不影响额度/).waitFor();
  await shot(participant, "40-survey");
  const tpl = await act("admin", "template", {
    kind: "flow",
    name: "问卷归档与财务知悉",
    spec: {
      steps: [
        {
          name: "归档校验",
          mode: "single",
          reviewers: [ids.final],
        },
      ],
    },
  });
  await act("admin", "link", { kind: "archive", form: id, template: tpl.id });
  const form = (await api("admin", "/monthly-forms/" + id)).form;
  await api("admin", "/monthly-forms/" + id + "/lifecycle", {
    action: "close",
    revision: form.revision,
    reason: "测试独立问卷截止",
  });
  const manager = await pageAs("admin");
  await manager.getByRole("combobox", { name: "填报任务" }).selectOption(id);
  const group = manager
    .getByText(/提交 研发团队 全部 1 人的归档审批/)
    .locator("..");
  await group.getByLabel("操作说明（必填）").fill("内部归档原因仅审批人可见");
  await button(group, "提交归档审批").click();
  const req = await write(
    manager,
    button(group, "确认整组送审"),
    "/cycle-studio",
  );
  assert(!(await view("finance")).tickets.some((t) => t.id === req.id));
  const f = await pageAs("finance", "quota-requests");
  assert.equal(await button(f, "抄送").count(), 0);
  assert.equal(await button(f, "批准").count(), 0);
  assert(
    !(await f.locator("body").innerText()).includes("内部归档原因仅审批人可见"),
  );
  await shot(f, "41-finance");
  for (const action of ["approve", "reject"]) {
    assert.equal(
      await act(
        "finance",
        action,
        { id: req.id, version: 1, reason: "财务无投票权限" },
        true,
      ),
      403,
    );
  }
  const last = await pageAs("final");
  await last
    .getByText(/归档校验/)
    .first()
    .waitFor();
  await last
    .getByRole("textbox", { name: "操作说明（必填）" })
    .filter({ visible: true })
    .fill("本团队归档");
  await write(last, button(last, "批准"), "/cycle-studio");
  const after = await view();
  assert.equal(
    after.rows.find((r) => r.form === id && r.user === ids.dev).state,
    "archived",
  );
  assert.notEqual(
    after.rows.find((r) => r.form === id && r.user === ids.ops).state,
    "archived",
  );
  assert.deepEqual(after.history, history);
  assert.deepEqual(await periods(), before);
  ok(
    "独立问卷填报到分团队归档，财务无法读取审批单、审批接口拒绝，额度和批次无变化",
  );
}
/** 使用独立本机网关和空白验收库，覆盖员工填写、未填默认、零额度、叠加、只收集与三类审批。
 * 浏览器以真实角色提交，发放等待系统时钟，台账经授权接口读取。双周期生效时核对模板页省略本期且不影响个人扣款。
 * 同时验证另一团队配置固定额度不借用首个团队的生效时间。页面或账单不符时抛错，由外层关闭浏览器并回收专用库。
 */
async function automaticIssueChecks() {
  const { plans, flow } = await seed();
  const admin = await pageAs("admin");
  const start = Math.ceil((Date.now() + 45000) / 1000) * 1000;
  const cutoff = new Date(start - 10000).toISOString();
  const from = new Date(start).toISOString(),
    until = new Date(start + 16 * 86400000).toISOString();
  await api(
    "admin",
    "/budget-cycles",
    {
      organization_id: org,
      enabled: true,
      from_forms: true,
      add_window: true,
      revision: 0,
      user_ids: [],
      overrides: [],
      default_budget: 0,
      schedule: { timezone: "Asia/Shanghai", day: 0, hour: 0, minute: 0 },
      manual_start: from,
      manual_end: until,
    },
    "PUT",
  );
  // 嵌套短周期在第一批审批验收后启用，不能提前发放。输入使用北京时间，浏览器所在时区故意设为纽约。
  const shortStart = start + 35000,
    shortEnd = start + 70000;
  // datetime-local 在秒为零时会省略秒位。用浏览器规范值填入北京时间，避免整分钟随机触发 Playwright 的无效值错误。
  const beginValue = new Date(shortStart + 28800000)
    .toISOString()
    .slice(0, 19)
    .replace(/:00$/, "");
  const endValue = new Date(shortEnd + 28800000)
    .toISOString()
    .slice(0, 19)
    .replace(/:00$/, "");
  const calendars = await pageAs("admin");
  const short = { start: new Date(shortStart).toISOString(), end: new Date(shortEnd).toISOString() };
  await quotaNavigation(calendars, "预算管理");
  assert.equal(await button(calendars, "管理周期").count(), 0);
  await button(calendars, "新建方案").click();
  await calendars.getByLabel("发放时间", { exact: true }).fill(beginValue);
  await calendars.getByLabel("到期时间", { exact: true }).fill(beginValue);
  await calendars.getByText(/请填写未来的发放时间/).waitFor();
  await calendars.getByLabel("到期时间", { exact: true }).fill(endValue);
  await calendars.keyboard.press("Escape");
  assert.equal((await view()).windows.length, 1);
  ok("拒绝空区间，取消创建不写入新排期");
  const draft = {
    organization_id: org,
    studio: true,
    title: "研发本期",
    timezone: "Asia/Shanghai",
    month: new Date(start + 28800000).toISOString().slice(0, 7),
    opens_at: new Date(Date.now() - 3600000).toISOString(),
    closes_at: cutoff,
    period_start: from,
    period_end: until,
    options: [
      { id: "A", label: "代码助手", amount_usd: null },
      { id: "B", label: "文档整理", amount_usd: null },
    ],
    default_option_id: "A",
    revision: 0,
    team_ids: [teams.dev],
    user_ids: [ids.dev, ids.late],
  };
  const base = (
    await api("admin", "/monthly-forms", {
      ...draft,
      plan_id: plans.dev,
      approvals: { change: { template: flow } },
    })
  ).form;
  assert(base.linked && base.automatic && base.default_option_id === "A");
  await api(
    "hr",
    "/monthly-forms/" + base.id + "/publish",
    { revision: base.revision },
    "POST",
    true,
  );
  await admin.reload();
  await inspectPlan(admin, "研发本期");
  await button(admin, "核对并发布").click();
  const dialog = admin.getByRole("dialog");
  await dialog.getByText(/自动发放.*未填写.*A.*叠加/).waitFor();
  await write(admin, button(dialog, "确认发布"), "/publish");
  ok("无发放权限不可发布额度表，管理员预览默认项后直接发布，无发放审批");
  const member = await pageAs("dev");
  await member.getByRole("radio", { name: /B ·/ }).check();
  await write(member, button(member, "保存选择"), "/response");
  await member.getByText(/已保存选择.*自动发放/).waitFor();
  await member.reload();
  await member
    .getByRole("status")
    .filter({ hasText: "已选择" })
    .filter({ hasText: "网关与报销" })
    .waitFor();
  assert.equal(
    await member.getByRole("link", { name: "预算管理", exact: true }).count(),
    0,
  );
  assert.equal(await button(member, "查看发放记录").count(), 0);
  // publish 以同一时间段和独立名单发布另一份计划或问卷，返回表单编号，验收库整体销毁。
  async function publish(title, team, user, plan, window) {
    const f = (
      await api("admin", "/monthly-forms", {
        ...draft,
        ...(window
          ? {
              direct_window: true,
              period_start: window.start,
              period_end: window.end,
              month: new Date(Date.parse(window.start) + 28800000)
                .toISOString()
                .slice(0, 7),
            }
          : {}),
        title,
        team_ids: [teams[team]],
        user_ids: [ids[user]],
        plan_id: plan,
      })
    ).form;
    await api("admin", "/monthly-forms/" + f.id + "/publish", {
      revision: f.revision,
    });
    return f.id;
  }
  const extra = await publish("研发专项", "dev", "dev", plans.ops);
  const ops = await publish("运营零额默认", "ops", "ops", plans.ops);
  const survey = await publish("独立问卷", "ops", "ops", undefined);
  // 专项用不同的正金额默认项，运营表保留未填的零额度选项。
  const plus = await publish("研发补充", "dev", "dev", plans.dev);
  const bonus = await publish("短期叠加", "dev", "late", plans.dev, short);
  const person = await pageAs("ops", "monthly-forms", 398);
  await chooseSubmission(person, survey);
  await person.getByRole("radio", { name: /文档整理/ }).check();
  await write(person, button(person, "保存选择"), "/response");
  await person.getByText(/这份问卷不影响额度/).waitFor();
  await shot(person, "auto-survey");
  const before = await view();
  assert(Date.now() < Date.parse(cutoff), "创建与填写耗时超过窗口");
  assert.equal(before.history.length, 0);
  assert.equal(before.tickets.length, 0);
  await act(
    "admin",
    "submit",
    { kind: "batch", team: teams.dev, form: base.id, reason: "旧批次审批" },
    true,
  );
  await act(
    "admin",
    "submit",
    { kind: "archive", team: teams.ops, form: survey, reason: "旧归档审批" },
    true,
  );
  await act(
    "admin",
    "confirm",
    {
      tokens: [before.rows.find((r) => r.form === base.id).token],
      reason: "手动发放",
    },
    true,
  );
  await admin.reload();
  await inspectPlan(admin, "研发本期");
  await button(admin, "查看发放记录").click();
  await admin
    .getByText(/自动发放，未填用默认项/)
    .first()
    .waitFor();
  assert.equal(await button(admin, "批量预检").count(), 0);
  await shot(admin, "auto-schedule");
  ok(
    "员工填写并刷新，移动端独立问卷不发放，截止前零发放，接口拒绝手工确认和两种旧审批",
  );
  const access = await pageAs("admin", "platform-permissions");
  await button(access, "审批模板").click();
  const trigger = access.getByRole("combobox", { name: "申请类型" });
  await trigger.waitFor();
  assert.deepEqual(
    (await trigger.getByRole("option").allTextContents()).map((x) => x.trim()),
    ["个人提额", "团队提额", "方案改选"],
  );
  await button(access, "新建审批模板").click();
  assert(
    !/金额达到|报销说明有变化|试算增加金额|抄送/.test(
      await access.locator("main").first().innerText(),
    ),
  );
  await shot(access, "auto-template");
  await button(access, "English").click();
  await access.getByText("Review path preview", { exact: true }).waitFor();
  assert.equal(
    await access.getByText(/Copy timing|Notify recipients|^CC$/i).count(),
    0,
  );
  await shot(access, "auto-template-en");
  ok("审批绑定只剩三项，模板无金额与报销分支，中英文切换无翻译键泄漏");
  await sleep(Math.max(0, Date.parse(cutoff) + 300 - Date.now()));
  if (Date.now() < start) {
    const waiting = await view();
    assert.equal(waiting.history.length, 0);
    assert(
      waiting.rows
        .filter((r) => r.linked)
        .every((r) => r.state === "scheduled"),
    );
    await sleep(start - Date.now() + 900);
  }
  // 等网关自有任务轮询，无人工确认、改时钟或写库。多次读取得到相同发放结果。
  let state;
  for (let i = 0; i < 25; i++) {
    state = await view();
    if (state.history.length >= 5) break;
    await sleep(900);
  }
  assert.equal(state.history.length, 5);
  assert.equal(state.tickets.length, 0);
  assert(
    state.history.every((h) => h.state === "applied" && h.actor === "system"),
    JSON.stringify(state.history.map((h) => [h.state, h.detail])),
  );
  assert.equal(state.history.filter((h) => h.reason === "default").length, 4);
  assert.equal(
    state.history.find((h) => h.form === base.id && h.user === ids.dev).amount,
    500,
  );
  assert.equal(state.history.find((h) => h.form === extra).amount, 0);
  assert.equal(state.history.find((h) => h.form === ops).amount, 0);
  assert.equal(state.history.find((h) => h.form === plus).amount, 1000);
  assert(!state.history.some((h) => h.form === survey));
  assert(state.rows.some((r) => r.form === survey && r.state === "archived"));
  /** 通过组织台账核对指定成员唯一额度周期的上限，不向网关写入额外数据。 */
  async function total(who) {
    const rows = (
      await api("admin", "/budget-cycles/periods?organization_id=" + org)
    ).periods.filter((p) => p.user_id === ids[who]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "active");
    return rows[0].total_budget;
  }
  assert.equal(await total("dev"), 1500);
  assert.equal(await total("late"), 1000);
  assert.equal(await total("ops"), 0);
  await button(admin, "刷新状态").click();
  await admin
    .getByText("系统自动发放", { exact: false })
    .first()
    .waitFor({ state: "attached" });
  await shot(admin, "auto-results");
  await admin.keyboard.press("Escape");
  await button(admin, "English").click();
  if ((await button(admin, "Back to plans").count()) === 0)
    await inspectPlan(admin, "研发本期", true);
  await button(admin, "View grant history").click();
  await admin.getByRole("combobox", { name: "Record type" }).waitFor();
  await shot(admin, "auto-results-en");
  ok(
    "跨真实时间边界，三人五条回执，员工选择 500 加 0 加 1000，未填按 1000 或 0，问卷零发放",
  );
  await member.reload();
  await chooseSubmission(member, base.id);
  await member.getByText("申请改选或提高额度", { exact: true }).click();
  await member.getByRole("combobox", { name: /改为/ }).selectOption("C");
  await member.getByLabel("操作说明（必填）").fill("调整为仅报销");
  await write(member, button(member, "提交申请"), "/cycle-studio");
  const incoming = (await view("dev")).tickets.find((t) => t.kind === "change");
  assert(
    incoming &&
      !(await view("reader")).tickets.some((t) => t.id === incoming.id),
  );
  await act(
    "reader",
    "approve",
    { id: incoming.id, version: 1, reason: "只读角色不能审批" },
    true,
  );
  assert.equal(await total("dev"), 1500);
  const lead = await pageAs("lead");
  await quotaNavigation(lead, "申请与审批");
  await lead
    .getByLabel("操作说明（必填）")
    .filter({ visible: true })
    .fill("本期可改");
  assert.equal(await lead.getByText(/抄送/).count(), 0);
  await shot(lead, "approvals-pending");
  await lead.setViewportSize({ width: 390, height: 844 });
  await shot(lead, "approvals-mobile");
  await lead.setViewportSize({ width: 1440, height: 980 });
  await write(lead, button(lead, "批准"), "/cycle-studio", "approve");
  assert.equal(await total("dev"), 1500);
  const final = await pageAs("final");
  await quotaNavigation(final, "申请与审批");
  await final
    .getByLabel("操作说明（必填）")
    .filter({ visible: true })
    .fill("同意本期改选");
  await write(final, button(final, "批准"), "/cycle-studio");
  assert.equal(await total("dev"), 1000);
  await act(
    "dev",
    "submit",
    { kind: "change", form: base.id, option: "A", reason: "重复改选" },
    true,
  );
  ok("降额改选需双人会签，查看填报不能表决，只改这一张，保留叠加额度");
  const inc = await act("dev", "submit", {
    kind: "increase",
    form: plus,
    amount: 1,
    reason: "申请一美元",
  });
  assert.equal(await total("dev"), 1000);
  await final.reload();
  await final
    .getByLabel("操作说明（必填）")
    .filter({ visible: true })
    .fill("未提供用途");
  await write(final, button(final, "拒绝"), "/cycle-studio");
  assert.equal(
    (await view("dev")).tickets.find((t) => t.id === inc.id).state,
    "rejected",
  );
  assert.equal(await total("dev"), 1000);
  const again = await act("dev", "submit", {
    kind: "increase",
    form: plus,
    amount: 1,
    reason: "补充用途",
  });
  await act("final", "approve", {
    id: again.id,
    version: 1,
    reason: "同意个人提额",
  });
  assert.equal(await total("dev"), 1001);
  ok("个人提额一美元仍需审批，拒绝无变化，另提通过后增加一次");
  const old = (await view("lead")).pools.find(
    (p) => p.team === teams.dev,
  ).extra;
  await quotaNavigation(lead, "团队额度池");
  await lead.getByRole("button", { name: /研发团队/ }).click();
  await button(lead, "申请团队提额").click();
  await lead.getByRole("spinbutton", { name: /申请增加金额/ }).fill("1");
  await lead
    .getByLabel("申请理由（必填）")
    .filter({ visible: true })
    .fill("本期团队增加一美元");
  await write(lead, button(lead, "提交申请"), "/cycle-studio", "submit");
  const pending = (await view("final")).tickets.find(
    (t) => t.kind === "department" && t.state === "pending",
  );
  assert(pending);
  assert.equal(
    (await view("lead")).pools.find((p) => p.team === teams.dev).extra,
    old,
  );
  await act("final", "approve", {
    id: pending.id,
    version: pending.revision,
    reason: "批准团队提额",
  });
  assert.equal(
    (await view("lead")).pools.find((p) => p.team === teams.dev).extra,
    old + 1,
  );
  assert.equal(await total("dev"), 1001);
  assert.equal((await view()).history.length, 5);
  ok("团队一美元申请也须审批，批准只改当期团队池，自动发放记录不重放");
  // 只向配置中固定的本机模型替身请求。由真实网关鉴权和计费，临时密钥随空白验收库回收。
  for (const who of ["dev", "ops"]) {
    const issued = await api(who, "/key/generate", {
      team_id: teams[who],
      key_alias: "auto-" + who,
    });
    tokens.probe = issued.key || issued.token;
    const res = await api(
      "probe",
      "/v1/chat/completions",
      {
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "Check this test allowance." }],
        max_tokens: 16,
      },
      "POST",
      who === "ops",
    );
    if (who === "ops") assert.equal(res, 403);
    else assert.equal(res.choices[0].message.content, expectedLocalReply);
  }
  ok("真实密钥请求，非零额度可调用本地模型替身，零额度网关拒绝");
  // waitLedger 以真实时间轮询两份个人台账，校验发放、计费和到期，无管理写入；超时时只报告状态与金额。
  async function waitLedger(phase, check) {
    let rows = [];
    for (let n = 0; n < 30; n++) {
      rows = (
        await api("admin", "/budget-cycles/periods?organization_id=" + org)
      ).periods.filter((p) => p.user_id === ids.late);
      const rapid = rows.find((p) => Date.parse(p.end_at) === shortEnd);
      const normal = rows.find(
        (p) => Date.parse(p.end_at) === Date.parse(until),
      );
      if (rapid && normal && check(rapid, normal)) return { rapid, normal };
      await sleep(500);
    }
    assert.fail(
      phase + JSON.stringify(rows.map((r) => [r.status, r.spend, r.requests])),
    );
  }
  // probe 使用同一把测试密钥经真实网关调用计价替身。传不同阶段的英文提示避免复用零费用缓存，失败抛错，数据随验收库销毁。
  async function probe(prompt) {
    const answer = await api("probe", "/v1/chat/completions", {
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: prompt }],
      max_tokens: 16,
    });
    assert.equal(answer.choices[0].message.content, expectedLocalReply);
  }
  await sleep(Math.max(0, shortStart - Date.now() + 300));
  await waitLedger(
    "短周期未生效",
    (a, b) => a.status === "active" && b.status === "active",
  );
  const issued = await api("late", "/key/generate", {
    team_id: teams.dev,
    key_alias: "nested-test",
  });
  tokens.probe = issued.key || issued.token;
  const wallet = await pageAs("late");
  await chooseSubmission(wallet, bonus);
  await wallet.getByText("2 个生效周期合计可用").waitFor();
  assert.equal((await view("late")).balance.available, 2000);
  await probe("Check overlapping allowances.");
  const charged = await waitLedger(
    "未优先扣短期",
    (a, b) => a.spend > 0 && a.requests === 1 && b.spend === 0,
  );
  const current = (await view("late")).balance;
  assert.equal(current.available, 2000 - charged.rapid.spend);
  assert.equal(current.first_amount, 1000 - charged.rapid.spend);
  await wallet.reload();
  await wallet.getByText(/优先扣除/).waitFor();
  await shot(wallet, "overlap-live");
  ok(
    "两个不同截止时间的周期叠加为 2000，网关首笔只扣先到期的短期，员工汇总与台账一致",
  );
  // 双周期已生效时确认旧入口在英文界面也不再显示。
  await button(calendars, "English").click();
  await button(calendars, "New plan").waitFor();
  assert.equal(await button(calendars, "Manage periods").count(), 0);
  await sleep(Math.max(0, shortEnd - Date.now() + 300));
  await probe("Check the surviving allowance after expiry.");
  const expired = await waitLedger(
    "到期后未正确切换",
    (a, b) =>
      a.status === "closed" &&
      b.status === "active" &&
      b.requests === 1 &&
      b.spend > 0,
  );
  assert.equal(expired.rapid.spend, charged.rapid.spend);
  assert.equal(expired.normal.total_budget, 1000);
  assert.equal((await view("late")).balance, undefined);
  await wallet.reload();
  await chooseSubmission(wallet, base.id);
  await wallet.getByText("申请改选或提高额度", { exact: true }).waitFor();
  assert.equal(await wallet.getByText(/个生效周期合计可用/).count(), 0);
  await shot(wallet, "overlap-expired");
  assert.equal((await view()).history.length, 6);
  ok(
    "真实等到短期结束，同一把密钥继续使用长期，短期历史和六张发放回执均不重放",
  );

  // 研发长期额度仍有效时，另建空团队预设固定金额。仅在本验收库操作，先核对配置响应，再刷新确认仍未生效。
  const emptyTeam = (
    await api("admin", "/team/new", {
      organization_id: org,
      team_alias: "未发放团队",
    })
  ).team_id;
  const pendingPool = await pageAs(
    "admin",
    "teams?organization_id=" + org + "&pool=" + emptyTeam,
  );
  await button(pendingPool, "设置基础方案").click();
  const poolDialog = pendingPool.getByRole("dialog", { name: /设置基础方案/ });
  await poolDialog.getByRole("radio", { name: /每期固定/ }).check();
  await poolDialog.getByLabel("每期基础额度（美元）").fill("400");
  await poolDialog.getByLabel("变更原因（必填）").fill("仅预设新团队金额");
  await poolDialog.getByText(/当前团队预算暂不改变/).waitFor();
  await write(
    pendingPool,
    button(poolDialog, "确认变更上限"),
    "/cycle-studio",
    "pool_policy",
  );
  await poolDialog.waitFor({ state: "hidden" });
  await pendingPool.reload();
  await pendingPool.getByText(/已设每期上限 \$400，周期开始后生效/).waitFor();
  const pendingPolicy = (await view()).pools.find((p) => p.team === emptyTeam);
  assert.equal(pendingPolicy.fixed, 400);
  assert.equal(pendingPolicy.active, false);
  ok("同组织其他团队有生效额度时，新团队的固定额度只保存配置，不提前生效");
}

/** 将绝对毫秒转成北京时间的编辑控件值。浏览器时区故意不同，不使用本机时区，秒位为零时遵守 datetime-local 规范。 */
function editorDate(ms) {
  return new Date(ms + 28800000).toISOString().slice(0, 19).replace(/:00$/, "");
}
/** 从方案新建窗口填写标题、人员、日期和选项。每份额度方案单独指定发放与到期时间。先查真实发布前状态，确认后返回表单编号。
 * 本函数仅供空白验收库使用；预览与发布之间检查草稿不可见及授权边界，测试结束随整个临时库销毁。 */
async function publishFromPlans(
  page,
  { title, team, person, flow, plan, start, end, captureReview = false, roster },
) {
  const editor = page.getByRole("dialog", { name: "新建方案", exact: true });
  await button(page, "新建方案").click();
  await editor.getByLabel("问题标题", { exact: true }).fill(title);
  if (!plan)
    await editor.getByRole("radio", { name: "仅收集", exact: true }).check();
  await editor
    .getByLabel("截止时间", { exact: true })
    .fill(editorDate(start - 7000));
  if (plan) {
    assert.equal(await button(editor, "管理周期").count(), 0);
    assert(await button(editor, "核对并发布").isDisabled());
    await editor.getByLabel("发放时间", { exact: true }).fill(editorDate(start));
    await editor.getByLabel("到期时间", { exact: true }).fill(editorDate(end));
    await editor
      .getByRole("combobox", { name: "选择选项组", exact: true })
      .selectOption(plan);
  } else {
    await editor.getByLabel("选项 1", { exact: true }).fill("文本整理");
    await editor.getByLabel("选项 2", { exact: true }).fill("代码检查");
  }
  if (roster) {
    await editor
      .getByRole("combobox", { name: "选择人员名单", exact: true })
      .selectOption({ label: roster });
    assert(
      await editor
        .getByRole("checkbox", { name: "研发团队", exact: true })
        .isChecked(),
    );
  } else {
    await editor.getByRole("radio", { name: "指定团队", exact: true }).check();
    await editor
      .getByRole("checkbox", {
        name: team === "dev" ? "研发团队" : "运营团队",
        exact: true,
      })
      .check();
    await editor.getByRole("radio", { name: "指定成员", exact: true }).check();
    await editor
      .getByRole("checkbox", { name: new RegExp(person + "@v2") })
      .check();
  }
  if (flow)
    await editor
      .getByRole("combobox", { name: "方案改选", exact: true })
      .selectOption(flow);
  if (!plan)
    assert.equal(
      await editor
        .getByRole("combobox", { name: "方案改选", exact: true })
        .count(),
      0,
    );
  await button(editor, "核对并发布").scrollIntoViewIfNeeded();
  if (captureReview) await shot(page, "editor-linked");
  const draft = (
    await write(page, button(editor, "核对并发布"), "/monthly-forms")
  ).form;
  assert.equal(draft.status, "draft");
  if (plan) {
    assert.equal(Date.parse(draft.period_start), start);
    assert.equal(Date.parse(draft.period_end), end);
  }
  const review = page.getByRole("dialog", {
    name: "核对发布内容",
    exact: true,
  });
  // 最后一步应让操作者分清何时填报、何时用额。独立问卷不得显示占位周期或自动发放承诺。
  await review.getByText("填报窗口（北京时间）", { exact: true }).waitFor();
  assert.equal(
    await review.getByText("额度生效周期（北京时间）", { exact: true }).count(),
    Number(!!plan),
  );
  assert.equal(
    await review.getByText(/周期开始时自动发放/).count(),
    Number(!!plan),
  );
  await review
    .getByText(roster ? "预计覆盖 3 人" : "预计覆盖 1 人", { exact: true })
    .click();
  await review.getByText(accounts[person].email, { exact: true }).waitFor();
  const detail = (await api("admin", "/monthly-forms/" + draft.id)).form;
  assert.equal(detail.status, "draft");
  assert.deepEqual(detail.team_ids, [teams[team]]);
  assert.deepEqual(detail.user_ids ?? [], roster ? [] : [ids[person]]);
  assert(
    detail.default_option_id &&
      detail.options.some((o) => o.id === detail.default_option_id),
    "两类方案在发布前都应指定有效的默认选项",
  );
  assert.equal(detail.title, title);
  assert.equal(!!detail.linked, !!plan);
  assert.equal(
    (
      await api(person, "/monthly-forms?mine=true&organization_id=" + org)
    ).forms.some((f) => f.id === draft.id),
    false,
  );
  if (captureReview) await shot(page, "review-linked");
  await write(page, button(review, "确认发布"), "/publish");
  await review.waitFor({ state: "hidden" });
  const live = (await api("admin", "/monthly-forms/" + draft.id)).form;
  assert.equal(live.status, "published");
  assert.equal(!!live.automatic, !!plan);
  if (plan) {
    assert.equal(Date.parse(live.period_start), start);
    await page.getByRole("heading", { name: title, exact: true }).waitFor();
    await page
      .locator("dl")
      .getByText("按期自动发放", { exact: true })
      .waitFor();
  }
  if (plan && team === "dev" && title === "研发工具额度") {
    const item = page.getByRole("listitem").filter({hasText:"网关与报销"}).filter({hasText:"网关额度"}).first();
    const name = await item.getByText(/网关与报销/).first().boundingBox();
    const amount = await item.getByText("$500", {exact:true}).first().boundingBox();
    assert(name && amount && amount.y >= name.y + name.height, "网关额度应排在选项名称下方");
    await shot(page, "plan-amount-below");
  }
  assert.equal(await page.getByText(/旧方案 · 人工确认发放/).count(), 0);
  await button(page, "返回方案列表").click();
  await button(page, "新建方案").waitFor();
  return live.id;
}

/** 在本机空白组织的方案窗口创建一组可复用的额度选项，并检查返回原稿、自动选中和取消未发布。
 * 参数为管理员浏览器，保存的模板只在本次隔离数据库有效，结束后随测试库清理。 */
async function createOptionsInsidePlan(page) {
  await button(page, "新建方案").click();
  const editor = page.getByRole("dialog", { name: "新建方案", exact: true });
  await editor.getByLabel("问题标题", { exact: true }).fill("临时核对选项");
  await button(editor, "管理选项").click();
  const library = page.getByRole("dialog", { name: "管理选项", exact: true });
  await button(library, "新建选项组").click();
  const save = button(library, "保存选项组");
  assert(await save.isDisabled());
  await library
    .getByRole("textbox", { name: "选项组名称", exact: true })
    .fill("设计团队额度");
  for (const [index, name] of ["绘图辅助", "仅报销"].entries()) {
    await library
      .getByRole("textbox", { name: "方案名称 " + (index + 1), exact: true })
      .fill(name);
    await library
      .getByRole("spinbutton", { name: "网关额度（美元）", exact: true })
      .nth(index)
      .fill(index === 0 ? "90" : "0");
  }
  const created = await write(page, save, "/cycle-studio");
  assert(created.id);
  await library.waitFor({ state: "hidden" });
  const options = editor.getByRole("combobox", {
    name: "选择选项组",
    exact: true,
  });
  await options
    .getByRole("option", { name: /设计团队额度/ })
    .waitFor({ state: "attached" });
  assert.equal(await options.inputValue(), created.id);
  assert.equal(
    await editor.getByLabel("问题标题", { exact: true }).inputValue(),
    "临时核对选项",
  );
  await button(editor, "取消").click();
  await editor.waitFor({ state: "hidden" });
  assert.equal(
    (await api("admin", "/monthly-forms?organization_id=" + org)).forms.length,
    0,
  );
  ok(
    "新建方案时增加额度选项，空值拦截，保存后自动选中并保留标题。取消草稿只保留选项，无误发布",
  );
}

/** 在独立验收组织创建两份草稿，用真实管理员页面验证确认、取消、并发编辑冲突、删除后不可访问及同组织其他草稿保留。
 * 无参数。两份合成问卷由本例清除，失败后随测试库销毁，不使用生产账号和数据。 */
async function draftRemovalChecks() {
  const now = Date.now();
  const body = {
    studio: true, title: "工具福利意向", timezone: "Asia/Shanghai",
    month: new Date(now + 86400000 + 28800000).toISOString().slice(0, 7),
    opens_at: new Date(now - 3600000).toISOString(), closes_at: new Date(now + 3600000).toISOString(),
    period_start: new Date(now + 86400000).toISOString(),period_end: new Date(now + 172800000).toISOString(),
    options: [{id:"A",label:"代码助手"},{id:"B",label:"文档整理"}],default_option_id:"A",
    team_ids:[teams.dev],user_ids:[],revision:0,
  };
  const target = (await api("admin","/monthly-forms",{...body,organization_id:org})).form;
  const other = (await api("admin","/monthly-forms",{...body,organization_id:org,title:"保留的草稿"})).form;
  const path = "/monthly-forms/" + target.id;
  const page = await pageAs("admin","quota-plans",1039);
  const trigger = button(page,"删除草稿「工具福利意向」");
  await trigger.click();
  const dialog = page.getByRole("alertdialog");
  await dialog.getByText("删除草稿「工具福利意向」？",{exact:true}).waitFor();
  await button(dialog,"取消").click();
  assert.equal((await api("admin",path)).form.status,"draft");
  await button(page,"English").click();
  await button(page,"Delete draft “工具福利意向”").click();
  const updated = (await api("admin",path,{...body,revision:target.revision,title:"新版本意向"},"PUT")).form;
  const conflict = page.waitForResponse(r=>new URL(r.url()).pathname.endsWith(path+"/lifecycle"));
  await button(dialog,"Confirm deletion").click();
  assert.equal((await conflict).status(),409);
  await dialog.getByRole("alert").waitFor();
  assert(await button(dialog,"Confirm deletion").isDisabled());
  await button(dialog,"Cancel").click();
  await button(page,"中文").click();
  await page.reload();
  await button(page,"删除草稿「新版本意向」").click();
  await shot(page,"draft-delete-confirm");
  const result = await write(page,button(dialog,"确认删除"),path+"/lifecycle","delete_draft");
  assert.equal(result.deleted_id,updated.id);
  await page.getByText("草稿已删除。",{exact:true}).waitFor();
  await page.reload();
  await button(page,"删除草稿「保留的草稿」").waitFor();
  assert.equal(await page.getByText("新版本意向",{exact:true}).count(),0);
  assert.equal(await api("admin",path,undefined,"GET",true),404);
  ok("列表取消不删除，英文旧版本请求返回 409，刷新确认后只删除指定草稿，详情返回 404");
  await page.getByRole("button",{name: /保留的草稿.*查看草稿/}).click();
  await button(page,"删除草稿").click();
  await write(page,button(dialog,"确认删除"),"/monthly-forms/"+other.id+"/lifecycle","delete_draft");
  await button(page,"新建方案").waitFor();
  assert.equal((await api("admin","/monthly-forms?organization_id="+org)).forms.length,0);
  await page.context().close();
  ok("草稿详情确认后回到列表，表单列表与实际接口一致");
}

/** 仅在空白验收库执行。管理员在两个语言环境核对手填日期和选项布局，再走员工填写与系统发放。
 * 无参数。失败抛出断言，不模拟网关或审批，浏览器由外层关闭，测试组织随验收库清理。 */
async function directDateChecks() {
  const { plans } = await seed();
  await draftRemovalChecks();
  const page = await pageAs("admin", "quota-plans");
  await button(page, "新建方案").waitFor();
  assert.equal(await button(page, "管理周期").count(), 0);
  await button(page, "English").click();
  await button(page, "New plan").click();
  const editor = page.getByRole("dialog");
  const input = editor.getByLabel("Available from", {exact:true});
  const future = editorDate(Date.now() + 86400000);
  await input.fill(future);
  await editor.getByLabel("Expires at", {exact:true}).fill(future);
  await editor.getByText(/Enter a future issue time/).waitFor();
  await page.keyboard.press("Escape");
  assert.equal((await view()).presets?.length ?? 0, 0);
  await button(page, "中文").click();
  await button(page, "新建方案").waitFor();
  ok("英文空区间报错，取消未新增周期，中文新建不再要求管理周期");
  const start = Math.ceil((Date.now()+35000)/1000)*1000;
  const primary = await publishFromPlans(page, {title:"研发工具额度",team:"dev",person:"dev",plan:plans.dev,start,end:start+86400000});
  const secondary = await publishFromPlans(page, {title:"运营工具额度",team:"ops",person:"ops",plan:plans.ops,start,end:start+172800000});
  const state = await view();
  assert.equal((state.presets ?? []).length,0);
  assert.equal(state.history.length,0);
  ok("两份时间重叠的方案分别保存、核对、发布，员工看不到草稿，无提前发放");
  const dev = await pageAs("dev");
  await dev.getByRole("radio", { name: /网关与报销/ }).check();
  await write(dev, button(dev, "保存选择"), "/response");
  await dev.reload();
  await dev.getByRole("status").filter({hasText:"已选择"}).filter({hasText:"网关与报销"}).waitFor();
  ok("研发员工选择 B 后刷新仍保留");
  await sleep(Math.max(0,start-Date.now()));
  let history=[];
  for (let n=0;n<35;n++){
    history = (await view()).history;
    if(history.length>=2) break;
    await sleep(1000);
  }
  assert.equal(history.length,2);
  assert(history.every(h=>h.actor==="system" && h.state==="applied"));
  assert.equal(history.find(h=>h.form===primary && h.user===ids.dev).amount,500);
  assert.equal(history.find(h=>h.form===secondary && h.user===ids.ops && h.reason==="default").amount,0);
  await dev.reload();
  await dev.getByText(/已生效/).first().waitFor();
  ok("后台按时发放，研发实发 500，运营未填默认 0，员工端可查生效结果");
}

/** 在隔离验收组织中核对员工任务切换、经办人、组织、团队与项目的实际跳转及结果。必须由空白测试库驱动，真实登录、授权和到期发放，无外部调用。
 * 候选身份与发放均由 seed 和后台路由产生；退出浏览器及临时库销毁分别由外层及本机验收脚本负责。 */
async function taskEntryChecks() {
  const { plans, flow } = await seed();
  const page = await pageAs("admin");
  assert.equal(
    await page.getByRole("link", { name: "月度填报", exact: true }).count(),
    0,
  );
  await quotaNavigation(page, "预算管理");
  await button(page, "新建方案").waitFor();
  await shot(page, "plan-empty");
  await createOptionsInsidePlan(page);
  const start = Math.ceil((Date.now() + 65000) / 1000) * 1000,
    end = start + 86400000;
  const primary = await publishFromPlans(page, {
    title: "研发工具额度",
    team: "dev",
    person: "dev",
    plan: plans.dev,
    flow,
    captureReview: true,
    start,
    end,
  });
  const secondary = await publishFromPlans(page, {
    title: "运营工具额度",
    team: "ops",
    person: "ops",
    plan: plans.ops,
    start,
    end,
  });
  const survey = await publishFromPlans(page, {
    title: "团队工具意向",
    team: "dev",
    person: "dev",
    start,
    end,
  });
  for (const name of ["研发工具额度", "运营工具额度", "团队工具意向"]) {
    const card = page.getByRole("button", { name: new RegExp(name) });
    await card.getByText("填写中", { exact: true }).waitFor({ timeout: 4000 });
  }
  await shot(page, "plan-index");
  const state = await view();
  assert.equal((state.presets ?? []).length, 0);
  assert(
    state.links.some(
      (rule) =>
        rule.scope === "form:" + primary &&
        rule.trigger === "change" &&
        rule.template === flow,
    ),
  );
  assert.equal(state.history.length, 0);
  ok(
    "从侧栏新建方案，逐份指定发放时间，两个团队和独立问卷均按实际名单预览后发布，改选流程归属正确",
  );
  const dev = await pageAs("dev"),
    ops = await pageAs("ops", "monthly-forms", 390);
  assert.deepEqual(
    new Set(
      (
        await api("dev", "/monthly-forms?mine=true&organization_id=" + org)
      ).forms.map((f) => f.id),
    ),
    new Set([primary, survey]),
  );
  await chooseSubmission(dev, primary);
  await dev.getByText("按期自动发放", { exact: true }).waitFor();
  assert.equal(await dev.getByText(/旧方案 · 人工确认发放/).count(), 0);
  await dev.getByRole("radio", { name: /B ·/ }).check();
  await write(dev, button(dev, "保存选择"), "/response");
  await dev.getByText(/已保存选择.*自动发放/).waitFor();
  assert.equal(new URL(dev.url()).searchParams.get("form_id"), primary);
  await dev.reload();
  await dev
    .getByRole("status")
    .filter({ hasText: "已选择" })
    .filter({ hasText: "网关与报销" })
    .waitFor();
  await dev
    .getByRole("region", { name: "研发工具额度" })
    .getByText("已填写", { exact: true })
    .waitFor();
  await shot(dev, "employee-choice");
  const scopes = (await api("dev", "/monthly-forms/context?view=navigation"))
    .organizations;
  assert(scopes.some((scope) => scope.id === org));
  assert(scopes.every((scope) => !("members" in scope) && !("teams" in scope)));
  await button(dev, "我的额度明细").click();
  const ledger = dev.getByRole("dialog", { name: "我的额度明细", exact: true });
  await ledger.waitFor();
  await ledger.getByText(/加载中/).waitFor({ state: "hidden" });
  assert.equal(await button(ledger, "导出周期报表").count(), 0);
  assert.equal(await ledger.getByText(accounts.ops.email).count(), 0);
  await dev.keyboard.press("Escape");
  await ledger.waitFor({ state: "hidden" });
  // 老组织仍保留个人额度明细。两项任务共用一个切换区，不再有第二组跳转按钮。
  const tasks = dev.getByRole("navigation", { name: "填报任务", exact: true });
  assert.equal(await tasks.getByRole("button").count(), 2);
  assert.equal(await tasks.getByRole("combobox").count(), 0);
  const answered = tasks.getByRole("button", { name: /研发工具额度.*已填写/ });
  assert.equal(await answered.getAttribute("aria-current"), "page");
  const pending = tasks.getByRole("button", { name: /团队工具意向.*待我填写/ });
  await pending.waitFor();
  const desktop = dev.viewportSize();
  await dev.setViewportSize({ width: 375, height: 850 });
  await shot(dev, "tasks-phone");
  await button(dev, "English").click();
  const englishTasks = dev.getByRole("navigation", { name: "Submission task" });
  await englishTasks
    .getByRole("button", { name: /研发工具额度.*Submitted/ })
    .waitFor();
  await englishTasks
    .getByRole("button", { name: /团队工具意向.*To do/ })
    .waitFor();
  await shot(dev, "tasks-phone-en");
  await button(dev, "中文").click();
  await dev.setViewportSize(desktop);
  await pending.press("Enter");
  await dev.getByRole("radio", { name: /代码检查/ }).waitFor();
  assert.equal(new URL(dev.url()).searchParams.get("form_id"), survey);
  assert.equal(await pending.getAttribute("aria-current"), "page");
  ok(
    "本人任务切换支持中英文、手机宽度和键盘操作，保留答卷、访问地址与旧版额度明细",
  );
  await dev.getByRole("radio", { name: /代码检查/ }).check();
  await write(dev, button(dev, "保存选择"), "/response");
  await dev.getByText(/这份问卷不影响额度/).waitFor();
  await ops.getByRole("radio", { name: /B ·/ }).waitFor();
  assert.equal(await ops.getByRole("radio", { name: /A ·/ }).count(), 0);
  await shot(ops, "employee-mobile");
  await api("dev", "/monthly-forms/" + secondary, undefined, "GET", true);
  for (const denied of [
    "quota-plans",
    "teams?pool=" + teams.dev,
    "platform-permissions",
  ]) {
    await dev.goto(url + uiPrefix + "/" + denied);
    await dev
      .getByText("你没有当前组织的管理权限。", { exact: true })
      .waitFor();
    assert.equal(
      await dev.getByRole("button", { name: "新建方案" }).count(),
      0,
    );
  }
  ok(
    "员工端仅见自己的方案，运营端没有研发选项。选择已保存，问卷只记录答复，员工直达管理页和跨团队接口均拒绝",
  );
  const hr = await pageAs("hr");
  await quotaNavigation(hr, "预算管理");
  await hr.getByRole("button", { name: /研发工具额度/ }).waitFor();
  assert.equal(
    await hr.getByRole("button", { name: /运营工具额度/ }).count(),
    0,
  );
  await inspectPlan(hr, "研发工具额度");
  await hr.getByText("员工填报情况", { exact: true }).waitFor();
  assert.equal(await button(hr, "查看发放记录").count(), 0);
  assert.equal(await button(hr, "导出员工填报明细（.xlsx）").count(), 0);
  await shot(hr, "hr-entry");
  const finance = await pageAs("finance");
  await inspectPlan(finance, "研发工具额度");
  const download = finance.waitForEvent("download");
  await button(finance, "导出员工填报明细（.xlsx）").click();
  assert((await download).suggestedFilename().endsWith(".xlsx"));
  assert.equal(await button(finance, "代改选项").count(), 0);
  assert.equal(await finance.getByText(accounts.dev.email).count(), 0);
  await shot(finance, "finance-entry");
  const lead = await pageAs("lead");
  await lead.goto(
    url + uiPrefix + "/teams?pool=" + teams.ops + "&organization_id=" + org,
  );
  await lead.getByText("你没有当前组织的管理权限。", { exact: true }).waitFor();
  assert.equal(await lead.getByText("研发团队", { exact: true }).count(), 0);
  await button(lead, "全部团队").click();
  await lead.getByRole("button", { name: /研发团队/ }).waitFor();
  assert.equal(await lead.getByRole("button", { name: /运营团队/ }).count(), 0);
  ok(
    "人事受研发团队限制，财务按授权下载实际工作簿，负责人无权链接不回退其他团队，也不能查看运营团队池",
  );
  const project = (
    await api("admin", "/project/new", {
      project_alias: "自动化工具项目",
      team_id: teams.dev,
      max_budget: 120,
    })
  ).project_id;
  assert(project);
  await page.goto(url + uiPrefix + "/organizations?org=" + org);
  const orgPlans = page
    .getByRole("link", { name: "预算管理", exact: true })
    .filter({ visible: true });
  await page.locator("a[href*='quota-plans?organization_id=']").waitFor();
  assert.equal(await orgPlans.count(), 2);
  assert.equal(
    await orgPlans.last().getAttribute("href"),
    uiPrefix + "/quota-plans?organization_id=" + org,
  );
  const accessLink = page
    .getByRole("link", { name: "权限与审批", exact: true })
    .filter({ visible: true })
    .last();
  assert.equal(
    await accessLink.getAttribute("href"),
    uiPrefix + "/platform-permissions?organization_id=" + org,
  );
  await shot(page, "organization-plan");
  await accessLink.click();
  await button(page, "角色与授权").waitFor();
  assert.equal(new URL(page.url()).searchParams.get("organization_id"), org);
  await page.goBack();
  await orgPlans.last().waitFor();

  await orgPlans.last().click();
  await inspectPlan(page, "研发工具额度");
  assert.equal(new URL(page.url()).searchParams.get("form_id"), primary);
  await page.reload();
  await page
    .getByRole("heading", { name: "研发工具额度", exact: true })
    .waitFor();
  await page.goBack();
  await button(page, "新建方案").waitFor();
  await page.goto(url + uiPrefix + "/teams?team=" + teams.dev);
  const pool = page
    .getByRole("main")
    .getByRole("link", { name: "团队额度池", exact: true });
  // 团队页加载完也有同名面包屑。用员工入口限定侧栏，避免将两处导航误判为页面故障。
  await page
    .getByRole("navigation")
    .filter({ has: page.getByRole("link", { name: "我的填报", exact: true }) })
    .getByRole("link", { name: "团队", exact: true })
    .waitFor();
  await pool.waitFor();
  assert.equal(
    await pool.getAttribute("href"),
    uiPrefix + "/teams?organization_id=" + org + "&pool=" + teams.dev,
  );
  await shot(page, "team-overview");
  await pool.click();
  await page.getByRole("combobox", { name: "团队", exact: true }).waitFor();
  await page.goto(url + uiPrefix + "/projects?project=" + project);
  const projectPool = page.getByRole("link", {
    name: "查看所属团队额度池",
    exact: true,
  });
  await projectPool.waitFor();
  assert.equal(
    await projectPool.getAttribute("href"),
    uiPrefix + "/teams?organization_id=" + org + "&pool=" + teams.dev,
  );
  await shot(page, "project-plan");
  await projectPool.click();
  await page.getByRole("combobox", { name: "团队", exact: true }).waitFor();
  await page.goto(url + uiPrefix + "/api-keys");
  await page.getByText("额度与限流说明", { exact: true }).first().click();
  await page.getByRole("link", { name: /^查看我的方案与额度/ }).click();
  await page.getByRole("heading", { name: "我的填报", exact: true }).waitFor();
  ok(
    "组织概览可到当前组织的方案，团队及项目可打开所属团队池，虚拟密钥的说明引导本人进入填报",
  );
  await sleep(Math.max(0, start - Date.now() + 600));
  for (let n = 0; n < 30 && (await view()).history.length < 2; n++)
    await sleep(500);
  const posted = await view();
  assert.deepEqual(
    posted.history.map((r) => [r.form, r.amount, r.state]).sort(),
    [
      [primary, 500, "applied"],
      [secondary, 0, "applied"],
    ].sort(),
  );
  await page.goto(url + uiPrefix + "/users?user=" + ids.dev);
  await button(page, "查看成员方案").click();
  const dialog = page.getByRole("dialog").last();
  await dialog.getByText("研发工具额度", { exact: true }).waitFor();
  assert.equal(
    await dialog.getByText("运营工具额度", { exact: true }).count(),
    0,
  );
  assert.equal(
    await dialog.getByText("团队工具意向", { exact: true }).count(),
    0,
  );
  await shot(page, "member-plan");
  await dialog.getByRole("link", { name: "查看详情" }).click();
  await page
    .getByRole("heading", { name: "研发工具额度", exact: true })
    .waitFor();
  await button(page, "查看发放记录").click();
  const records = page.getByRole("dialog").last();
  await records.getByText(/已生效 1 人/).waitFor();
  assert.equal(await records.getByText(/运营工具额度/).count(), 0);
  const kinds = records.getByRole("combobox", { name: "记录类型" });
  await kinds.selectOption("increase");
  await kinds.selectOption("");
  await records.getByText(/已生效 1 人/).waitFor();
  assert.equal(await records.getByText(/运营工具额度/).count(), 0);
  await shot(page, "plan-history");
  await page.keyboard.press("Escape");
  await page.goto(
    url + uiPrefix + "/teams?organization_id=" + org + "&pool=" + teams.dev,
  );
  await page.getByRole("link", { name: "研发工具额度", exact: true }).waitFor();
  await shot(page, "pool-results");
  ok(
    "实际等到生效，研发按 B 发 500，运营按未填默认项发 0，问卷无发放，成员、团队和发放记录均能追溯对应的方案",
  );
}

/** 在空白验收库验证人员、选项与日期只复制一次。通过页面真实增删改，写接口与已发布对象相互核对。
 * 参数是管理员页面与研发名单名称，所有创建内容只在本轮隔离库，失败由外层保留诊断并回收测试库。 */
async function reviseAndRemovePresets(page, roster) {
  /** 按可访问名称请求删除当前管理弹窗内的目标，验证取消不会执行，再明确确认并等候真实写入。 */
  async function remove(dialog, name, action) {
    const trigger = dialog.getByRole("button", { name });
    await trigger.click();
    const confirm = page.getByRole("alertdialog");
    await button(confirm, "取消").click();
    await trigger.click();
    await write(page, button(confirm, "确认删除"), "/cycle-studio", action);
    await trigger.waitFor({ state: "hidden" });
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
  }
  const dialog = page.getByRole("dialog");
  await button(page, "管理人员").click();
  await remove(dialog, "删除「" + roster + "」", "remove_template");
  await button(page, "管理选项").click();
  await dialog.getByRole("searchbox").fill("研发通用");
  await button(dialog, "编辑").click();
  await dialog.getByLabel("选项组名称").fill("研发新选项");
  await dialog
    .getByRole("spinbutton", { name: "网关额度（美元）", exact: true })
    .first()
    .fill("800");
  await write(page, button(dialog, "保存选项组"), "/cycle-studio", "template");
  await dialog.getByRole("searchbox").fill("");
  await dialog.getByText("研发新选项", { exact: true }).waitFor();
  await dialog
    .getByRole("columnheader", { name: "个人额度" })
    .first()
    .waitFor();
  await dialog
    .getByRole("columnheader", { name: "团队额外额度" })
    .first()
    .waitFor();
  await dialog.getByRole("row", { name: /公司网关.*800.*500/ }).waitFor();
  const changed = (await view()).templates.find((t) => t.name === "研发新选项");
  assert.equal(changed.spec.options[0].pool_usd, 1300, "个人额度改为 800 后，团队额外额度仍为 500");
  await shot(page, "option-groups");
  await remove(dialog, "删除「研发新选项」", "remove_template");
  assert.equal(await button(page, "管理周期").count(), 0);
  const state = await view();
  assert.equal((state.presets ?? []).length, 0);
  assert(
    !state.templates.some((t) =>
      ["研发通用", "研发新选项", roster].includes(t.name),
    ),
  );
}

/** 在本轮空白验收组织新增一位完整研发账号并登录。参数为测试代号，在内存中保存登录身份，
 * 不发送邀请，不连接真实目录，随验收库清理。 */
async function joinResearch(code) {
  const email = code + "@v2.example.invalid",
    password = randomBytes(15).toString("base64url");
  accounts[code] = { email, password, name: code };
  ids[code] = (
    await api("admin", "/user/new", {
      user_alias: code,
      user_email: email,
      password,
      user_role: "internal_user",
      team_id: teams.dev,
    })
  ).user_id;
  await auth(code);
}

/** 验证真实页面下授权、模板复用、代改以及整团队新人。前置为空白测试库和本地网关。
 * 数据随本轮验收库回收，等待真实时间验证原周期原单价，固定名单不扩员，未填不伪造答卷。 */
async function studioUXChecks() {
  const { plans, flow } = await seed();
  const lead = await pageAs("lead");
  await quotaNavigation(lead, "团队额度池");
  await lead.getByText(/有方案生效并计入团队额度后/).waitFor();
  assert(await button(lead, "申请团队提额").isDisabled());
  assert.equal(await lead.getByText("运营团队", { exact: true }).count(), 0);
  await shot(lead, "pool-empty");
  const admin = await pageAs("admin", "quota-plans");
  // 独立验证另一团队的累计上限，不干扰研发方案的生效边界。
  await admin.goto(
    url + uiPrefix + "/teams?organization_id=" + org + "&pool=" + teams.ops,
  );
  await button(admin, "设置基础方案").click();
  const settings = admin.getByRole("dialog", { name: /设置基础方案/ });
  await settings.getByRole("radio", { name: /累计上限/ }).check();
  await settings.getByRole("checkbox", { name: /不设团队累计上限/ }).uncheck();
  await settings
    .getByRole("spinbutton", { name: "累计上限（美元）" })
    .fill("1234");
  await settings.getByLabel("变更原因（必填）").fill("保留运营团队累计上限");
  await shot(admin, "pool-ceiling");
  await write(
    admin,
    button(settings, "确认变更上限"),
    "/cycle-studio",
    "pool_policy",
  );
  await settings.waitFor({ state: "hidden" });
  await admin.reload();
  await admin.getByText("$1,234", { exact: true }).first().waitFor();
  assert.equal(
    (await view()).pool_options.find((p) => p.team === teams.ops).limit,
    1234,
  );
  await api(
    "admin",
    "/team/update",
    { team_id: teams.ops, max_budget: 13 },
    "POST",
    true,
  );
  assert.equal(
    (await view()).pool_options.find((p) => p.team === teams.ops).limit,
    1234,
  );
  await shot(admin, "pool-cumulative");
  ok(
    "管理员在团队额度池单独设置运营累计上限为 1234，刷新后已保存，团队更新接口不能另设上限",
  );
  await quotaNavigation(admin, "预算管理");
  await button(admin, "管理人员").click();
  const people = admin.getByRole("dialog", { name: "管理人员" });
  await button(people, "新建名单").click();
  await people.getByLabel("名单名称", { exact: true }).fill("研发测试");
  assert(await button(people, "保存名单").isDisabled());
  await people.getByRole("checkbox", { name: "研发团队", exact: true }).check();
  await write(admin, button(people, "保存名单"), "/cycle-studio", "template");
  await button(people, "编辑").click();
  const roster = "研发全员";
  await people.getByLabel("名单名称", { exact: true }).fill(roster);
  await shot(admin, "people-editor");
  await write(admin, button(people, "保存名单"), "/cycle-studio", "template");
  await people.getByText(roster, { exact: true }).waitFor();
  await admin.keyboard.press("Escape");
  ok(
    "空团队的负责人能看见提额条件，不能越权看其他团队。管理员新建、编辑全员名单成功",
  );
  const start = Math.ceil((Date.now() + 68000) / 1000) * 1000,
    end = start + 86400000;
  const title = "研发全员福利";
  const form = await publishFromPlans(admin, {
    title,
    team: "dev",
    person: "dev",
    roster,
    plan: plans.dev,
    flow,
    start,
    end,
    captureReview: true,
  });
  const fixed = await publishFromPlans(admin, {
    title: "个人工具意向",
    team: "dev",
    person: "dev",
    start,
    end,
  });
  await reviseAndRemovePresets(admin, roster);
  /** 按方案编号读取发布快照。对比模板删改前后日期和金额，不修改方案。 */
  const getForm = async (id) =>
    (await api("admin", "/monthly-forms/" + id)).form;
  const snapshot = await getForm(form);
  assert.equal(Date.parse(snapshot.period_end), end);
  assert.equal(snapshot.options.find((o) => o.id === "A").amount_usd, 1000);
  assert.deepEqual(snapshot.team_ids, [teams.dev]);
  ok(
    "发布两类方案后修改并删除人员和选项模板，取消操作有效，已发布方案保留原名单、金额与日期",
  );
  const entries = "/monthly-forms/" + form + "/entries";
  const reader = await pageAs("reader");
  await inspectPlan(reader, title);
  await reader
    .getByText(accounts.dev.email, { exact: false })
    .first()
    .waitFor();
  assert.equal(
    await reader
      .getByRole("button", { name: /代改选项|导出|新建方案/ })
      .count(),
    0,
  );
  await shot(reader, "read-only");
  // 首个团队的创建者 admin 是真实团队成员，整队方案一并覆盖。
  assert.equal((await api("reader", entries)).entries.length, 3);
  assert.equal(
    await api(
      "reader",
      entries + "/" + ids.dev,
      { option_id: "B", revision: 0, reason: "只读不可代改" },
      "PUT",
      true,
    ),
    403,
  );
  const hr = await pageAs("hr");
  await inspectPlan(hr, title);
  await button(hr.getByRole("row", { name: /dev@v2/ }), "代改选项").click();
  const edit = hr.getByRole("dialog", { name: /代改选项/ });
  await edit.getByRole("combobox", { name: /更改为/ }).selectOption("B");
  await edit.getByLabel("代改原因").fill("临时选择报销");
  await shot(hr, "correct-dialog");
  await write(hr, button(edit, "保存代改"), "/entries/" + ids.dev);
  /** 按合成员工代号查管理员可见的答卷来源及有效选项；未入组时返回空值。 */
  const entry = async (who) =>
    (await api("admin", entries)).entries.find((e) => e.user_id === ids[who]);
  assert.equal((await entry("dev")).source, "supplement");
  const dev = await pageAs("dev");
  await chooseSubmission(dev, form);
  await dev.getByRole("radio", { name: /A ·/ }).check();
  await write(dev, button(dev, "保存选择"), "/response");
  assert.equal((await entry("dev")).source, "self");
  assert.equal((await entry("dev")).option_id, "A");
  ok(
    "团队只读者能查本团队填报，无导出或代改权限。人事代改后，员工仍能自行重选并覆盖",
  );
  await joinResearch("before");
  /** 按身份读取员工实际可见的已发布方案编号，验证固定名单不因入组而扩大。 */
  const mine = async (who) =>
    (
      await api(who, "/monthly-forms?mine=true&organization_id=" + org)
    ).forms.map((f) => f.id);
  assert.deepEqual(await mine("before"), [form]);
  const newcomer = await pageAs("before", "monthly-forms", 390);
  await newcomer.getByRole("radio", { name: /B ·/ }).check();
  assert.equal(
    await newcomer.getByRole("navigation", { name: "填报任务" }).count(),
    0,
    "只有一个方案时不应重复显示任务选择框",
  );
  await write(newcomer, button(newcomer, "保存选择"), "/response");
  await newcomer
    .getByText(/已保存选择/)
    .first()
    .waitFor();
  await shot(newcomer, "newcomer-mobile");
  assert.equal((await entry("before")).option_id, "B");
  assert.equal((await view()).history.length, 0);
  ok(
    "截止前入组的新人直接用手机填写唯一任务，不进入指定人员的问卷，保存选择未提前发放",
  );
  await sleep(Math.max(0, start - Date.now() + 500));
  await joinResearch("after");
  /** 从授权管理员的周期接口读取个人额度，供入组和定时发放后的轮询核对。 */
  const periods = async () =>
    (await api("admin", "/budget-cycles/periods?organization_id=" + org))
      .periods;
  let rows = [];
  for (let i = 0; i < 25; i++) {
    rows = await periods();
    if (rows.filter((p) => p.status === "active").length === 5) break;
    await sleep(500);
  }
  for (const [code, amount] of [
    ["before", 500],
    ["after", 1000],
    ["dev", 1000],
    ["late", 1000],
  ]) {
    const active = rows.filter(
      (p) => p.status === "active" && p.user_id === ids[code],
    );
    assert.equal(active.length, 1, "每位团队成员只有一笔生效额度 " + code);
    assert.equal(active[0].total_budget, amount);
    assert.equal(Date.parse(active[0].end_at), end);
  }
  assert.deepEqual(await mine("after"), [form]);
  const after = await entry("after");
  assert.equal(after.source, "unfilled");
  assert.equal(after.effective_option_id, "A");
  assert.equal(
    (await api("admin", "/monthly-forms/" + fixed + "/entries")).entries.length,
    1,
  );
  assert.equal((await view()).history.length, 5);
  await lead.reload();
  await lead.getByRole("button", { name: /研发团队/ }).click();
  await button(lead, "申请团队提额").click();
  await lead.getByRole("dialog", { name: "申请团队提额" }).waitFor();
  await shot(lead, "team-raise");
  await lead.keyboard.press("Escape");
  await lead
    .getByText(title, { exact: true })
    .filter({ visible: true })
    .first()
    .waitFor();
  await shot(lead, "pool-read");
  ok(
    "生效后入组只按默认选项补发一次足额 1000。原到期日不变，提交与默认来源分开，负责人可直接发起提额",
  );
  // 同一个研发团队，独立申请权不能被扩大为查看实时余额或历史消费。此处使用未参与额度审批的合成账号。
  await grant("只可申请团队提额", ["pool.request"], ["reader"], [teams.dev]);
  const minimal = await view("reader");
  assert.deepEqual(minimal.pools, []);
  assert.equal(minimal.pool_options, undefined);
  assert.deepEqual(minimal.pool_requests, [
    { team: teams.dev, name: "研发团队", request_block: "" },
  ]);
  assert.equal(
    await act("reader", "pool_history", { team: teams.dev, version: 30 }, true),
    403,
  );
  await reader.reload();
  await quotaNavigation(reader, "团队额度池");
  await reader.getByText(/查看余额和明细需另行授权/).waitFor();
  assert.equal(await reader.getByText("可分配", { exact: true }).count(), 0);
  assert.equal(await button(reader, "设置基础方案").count(), 0);
  await button(reader, "申请团队提额").click();
  await reader.getByRole("dialog", { name: "申请团队提额" }).waitFor();
  await shot(reader, "pool-request-only");
  ok(
    "仅提额权限可以发起申请，团队用量、余额、来源及历史趋势均不可见，趋势接口拒绝访问",
  );
}

/** 升级夹具只运行在空白本机验收 schema，前置阶段连接上一版网关，经旧版接口创建未设默认项的问卷及抄送模板。
 * 复核阶段用新版网关与同一库完成一次补设，检查员工原答、未填口径与权限。两段结束后由外层清理库，不保留员工口令。 */
async function upgradeSurveyCheck(phase) {
  const title = "工具意向调查";
  if (phase === "prepare") {
    await seed();
    const begin = Date.now() + 86400000;
    const data = await api("admin", "/monthly-forms", {
      organization_id: org,
      studio: true,
      title,
      timezone: "Asia/Shanghai",
      opens_at: new Date(Date.now() - 3600000).toISOString(),
      closes_at: new Date(begin - 60000).toISOString(),
      month: new Date(begin + 28800000).toISOString().slice(0, 7),
      period_start: new Date(begin).toISOString(),
      period_end: new Date(begin + 86400000).toISOString(),
      options: [
        { id: "A", label: "代码助手" },
        { id: "B", label: "文档整理" },
      ],
      default_option_id: "",
      revision: 0,
      team_ids: [teams.dev],
      user_ids: [ids.dev, ids.late],
    });
    const path = "/monthly-forms/" + data.form.id;
    await api("admin", path + "/publish", { revision: data.form.revision });
    await api(
      "dev",
      path + "/response",
      { revision: 0, option_id: "B" },
      "PUT",
    );
    await act("admin", "template", {
      kind: "flow",
      name: "升级审批",
      spec: {
        steps: [
          {
            name: "确认",
            mode: "single",
            reviewers: [ids.final],
            cc: [ids.reader],
            notify: "finish",
          },
        ],
      },
    });
    assert.equal((await api("admin", path)).form.default_option_id, "");
    ok(
      "上一版网关已用真实接口创建一名已填、一名未填的旧问卷，并保存含抄送人的审批模板",
    );
    return;
  }
  assert.equal(phase, "verify");
  await auth("admin");
  const orgs = (await api("admin", "/monthly-forms/context")).organizations;
  assert.equal(orgs.length, 1);
  org = orgs[0].id;
  const state = await view();
  const flow = state.templates.find((t) => t.name === "升级审批");
  assert(flow?.spec.steps[0].reviewers.length === 1);
  assert.equal(Object.hasOwn(flow.spec.steps[0], "cc"), false);
  assert.equal(Object.hasOwn(flow.spec.steps[0], "notify"), false);
  const all = (
    await api("admin", "/monthly-forms?organization_id=" + org + "&mine=false")
  ).forms;
  assert.equal(all.length, 1);
  const path = "/monthly-forms/" + all[0].id;
  const page = await pageAs("admin", "quota-plans");
  await inspectPlan(page, title);
  await page.getByRole("button", { name: "代改选项" }).first().waitFor();
  assert.equal(
    await page.getByText(/^未设(?:置)?默认项$/).count(),
    1,
    "旧问卷缺少默认项时，已加载的进度区不应重复提示",
  );
  await button(page, "设置默认选项").click();
  const dialog = page.getByRole("dialog", { name: /设置默认选项/ });
  await dialog.getByLabel("操作原因").fill("为历史问卷选择默认项");
  assert(await button(dialog, "设置默认选项").isDisabled());
  await dialog.getByRole("radio", { name: "代码助手" }).check();
  await shot(page, "assign-default");
  await write(page, button(dialog, "设置默认选项"), "/lifecycle");
  await dialog.waitFor({ state: "hidden" });
  await page.reload();
  await page.getByRole("heading", { name: title }).waitFor();
  await page.getByText(/未填时默认采用/).waitFor();
  assert.equal(await button(page, "设置默认选项").count(), 0);
  const entries = (await api("admin", path + "/entries")).entries;
  assert.equal(entries.length, 2);
  assert.equal(entries.find((e) => e.source === "self").option_id, "B");
  assert.equal(
    entries.find((e) => e.source === "unfilled").effective_option_id,
    "A",
  );
  assert.equal((await view()).history.length, 0);
  await shot(page, "survey-fixed");
  await button(page, "English").click();
  await page.getByRole("button", { name: "Close now" }).waitFor();
  await page.getByText("代码助手", { exact: true }).first().waitFor();
  await shot(page, "survey-en");
  ok(
    "原版升级后保留审批人、移除抄送。管理员在旧问卷补设默认 A，原答 B 与一位未填均保留，不产生额度，切换英文不改题目",
  );
}

/** 启动浏览器，失败时只在本机记录脱敏路径和测试页面；finally 始终退出浏览器。 */
(async () => {
  browser = await chromium.launch({ headless: true });
  try {
    // 自然月用例沿用同一浏览器、合成账号和测试库保护。只在隔离自动化启动时开放写入，统一收尾。
    if (automatic && process.env.STUDIO_MONTHLY_CREDITS) {
      const seeded = await seed();
      const checkCredits = process.env.STUDIO_MONTHLY_CREDITS === "carried"
        ? require("./monthly-carried.cjs")
        : process.env.STUDIO_MONTHLY_CREDITS === "scope" ? require("./monthly-plan-scope.cjs") : require("./monthly-credits.cjs");
      await checkCredits({
        ...seeded,
        uiPrefix,
        api,
        act,
        view,
        pageAs,
        button,
        write,
        ok,
        shot,
        sleep,
        editorDate,
        joinResearch,
        org,
        teams,
        ids,
        accounts,
        grant,
        url,
        tokens,
        expectedLocalReply,
      });
    } else if (automatic && process.env.STUDIO_UPGRADE)
      await upgradeSurveyCheck(process.env.STUDIO_UPGRADE);
    else if (automatic && process.env.STUDIO_UX === "yes")
      await studioUXChecks();
    else if (automatic && process.env.STUDIO_DIRECT_DATES === "yes")
      await directDateChecks();
    else if (automatic && process.env.STUDIO_ENTRYPOINTS === "yes")
      await taskEntryChecks();
    else if (automatic) await automaticIssueChecks();
    else if (process.env.STUDIO_ACTIONS) await completeTaskChecks();
    else if (process.env.STUDIO_VERIFY === "yes") await verifyExperience();
    else await run();
  } catch (e) {
    console.error(
      String(e.message).slice(0, 510),
      e.stack
        ?.split("\n")
        .filter(
          (x) => x.includes("monthly-studio") || x.includes("monthly-credits") || x.includes("monthly-plan-scope") || x.includes("monthly-carried"),
        )
        .slice(-3),
    );
    for (const ctx of browser.contexts()) {
      for (const p of ctx.pages()) {
        if (!p.url().includes("login")) {
          console.error(
            new URL(p.url()).pathname,
            (
              await p
                .locator("body")
                .innerText()
                .catch(() => "")
            ).slice(-420),
          );
          await p
            .screenshot({
              path: root + "/last-" + browser.contexts().indexOf(ctx) + ".png",
            })
            .catch(() => {});
        }
      }
    }
    process.exitCode = 1;
  } finally {
    await browser.close();
    fs.writeFileSync(
      root +
        (process.env.STUDIO_ACTIONS
          ? "/completion.json"
          : process.env.STUDIO_VERIFY === "yes"
            ? "/roles.json"
            : "/result.json"),
      JSON.stringify({ checks, screens }, null, 2),
    );
  }
})();
