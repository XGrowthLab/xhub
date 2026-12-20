const assert = require("node:assert/strict");

/** 真实浏览器与网关联合验收。参数由 monthly-studio 在已确认为空的专属模式中注入。
 * 所有登录和写入仅使用本轮合成资料，断言不会记录令牌。外层 finally 关闭浏览器，启动脚本销毁本轮模式。 */
module.exports = async function monthlyCredits(env) {
  const {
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
    plans,
    url,
    tokens,
    expectedLocalReply,
  } = env;
  const poolPath = "teams?organization_id=" + org + "&pool=";
  const admin = await pageAs("admin", poolPath + "*");
  const dialog = (page, title) =>
    page.getByRole("dialog", { name: title, exact: true });
  await button(admin, "启用月度额度").click();
  const setup = dialog(admin, "确认启用月度额度");
  await write(
    admin,
    button(setup, "启用月度额度"),
    "/cycle-studio",
    "enable_monthly",
  );
  await button(admin, "发放额度").waitFor();
  assert.equal(await button(admin, "设置预警").count(), 0);
  assert.equal(await admin.getByText("组织额度", { exact: true }).count(), 0);
  assert.equal(await admin.getByText("组织待分配", { exact: true }).count(), 0);
  await shot(admin, "monthly-start");
  assert.equal(await button(admin, "设置基础方案").count(), 0);
  assert.equal(
    (await api("admin", "/user/info?user_id=" + ids.dev)).user_info
      .monthly_credits,
    true,
  );
  const wallet = (await view()).wallet;
  const month = wallet.month;
  const organizationPath = url + "/ui/organizations?org=" + org;
  await admin.goto(organizationPath);
  const alert = admin.getByRole("region", { name: "组织月度预警", exact: true });
  await alert.getByText("未开启", { exact: true }).waitFor();
  await button(alert, "设置预警").click();
  const panel = dialog(admin, "组织月度预警");
  await panel.getByRole("checkbox").check();
  await panel.getByRole("spinbutton").fill("100");
  await write(admin, button(panel, "保存"), "/cycle-studio", "set_warning");
  await panel.waitFor({ state: "hidden" });
  assert.equal((await view()).wallet.warning, 100);
  await alert.getByText("$100", { exact: true }).waitFor();
  await shot(admin, "organization-warning");
  await button(admin, "English").click();
  await button(admin.getByRole("region", { name: "Monthly organization alert" }), "Set alert").waitFor();
  await button(admin, "中文").click();
  await button(alert, "设置预警").waitFor();
  ok("组织概览可设置月度预警并切换语言，团队额度池不显示组织预警和待分配金额");
  // 同一人本身担任团队和组织审批人。保留下一位指定复核人，验证自审不能略过后续步骤。
  await api("admin", "/team/member_update", {
    team_id: teams.dev,
    user_id: ids.late,
    role: "admin",
  });
  await api("admin", "/organization/member_add", {
    organization_id: org,
    member: { user_email: accounts.late.email, role: "org_admin" },
  });
  const orgFlow = await act("admin", "template", {
    kind: "flow",
    name: "组织提额审批",
    spec: {
      steps: [
        { name: "部门核准", mode: "single", org_admin: true },
        { name: "复核", mode: "single", reviewers: [ids.final] },
      ],
    },
  });
  const personal = await act("admin", "template", {
    kind: "flow",
    name: "部门内分配",
    spec: { steps: [{ name: "核对用途", mode: "any", lead: true }] },
  });
  await act("admin", "link", {
    previous: env.single,
    template: orgFlow.id,
    kind: "department",
  });
  await act("admin", "link", {
    previous: env.single,
    template: personal.id,
    kind: "increase",
  });
  await grant("只读用量", ["cycle.read"], ["finance"], [teams.dev]);
  const lead = await pageAs("late", poolPath + teams.dev);
  await button(lead, "申请团队提额").click();
  const first = dialog(lead, "申请团队提额");
  await first.getByRole("spinbutton").fill("100");
  await first.getByRole("textbox").fill("启动额度");
  await first.getByText("本人可审批").waitFor();
  await shot(lead, "first-request");
  const request = await write(
    lead,
    button(first, "提交申请"),
    "/cycle-studio",
    "submit",
  );
  await lead.getByRole("link", { name: "查看本次申请" }).click();
  await lead.getByRole("button", { name: "我的申请", pressed: true }).waitFor();
  assert.equal(new URL(lead.url()).searchParams.get("request_id"), request.id);
  await lead.getByText("达到组织月度预警值").waitFor();
  await shot(lead, "review-self");
  /** 提交一笔可见审批单，输入为本人页或待办页和决定；等待服务端回执，审批历史由外层测试库回收。 */
  async function vote(page, approve = true) {
    await page
      .getByLabel("操作说明（必填）")
      .filter({ visible: true })
      .first()
      .fill(approve ? "符合使用要求" : "请核对金额");
    return write(
      page,
      button(page, approve ? "批准" : "拒绝")
        .filter({ visible: true })
        .first(),
      "/cycle-studio",
      approve ? "approve" : "reject",
    );
  }
  /** 从实时工作区读取研发可分配额，仅对照后台计算结果。接口失败时抛错，不直接读取表。 */
  async function balance() {
    return (await view()).pools.find((p) => p.team === teams.dev).available;
  }
  await vote(lead);
  assert.equal(await balance(), 0);
  const final = await pageAs("final", "quota-requests");
  await vote(final);
  assert.equal(await balance(), 100);
  assert.equal((await view()).wallet.totals[0].added, 100);
  ok(
    "零余额团队申请第一笔，申请人按组织流程自审，月度预警未阻断，复核后一次到账",
  );
  const employee = await pageAs("dev", "monthly-forms", 1280);
  // 在窄屏查看同一账号的团队剩余额度。取消不产生申请，切回中文后继续原有真实提额流程。
  await employee.setViewportSize({ width: 375, height: 840 });
  await button(employee, "申请个人提额").click();
  const compact = dialog(employee, "申请个人提额");
  await compact.getByText("团队剩余可分配额度", { exact: true }).waitFor();
  await compact.getByText("$100", { exact: true }).waitFor();
  assert.equal(
    await compact.getByRole("spinbutton").getAttribute("max"),
    "100",
  );
  await shot(employee, "request-team-balance-mobile");
  await button(compact, "取消").click();
  await button(employee, "English").click();
  await button(employee, "Request personal credits").click();
  const enRequest = dialog(employee, "Request personal credits");
  await enRequest
    .getByText("Team credits left to allocate", { exact: true })
    .waitFor();
  await enRequest.getByText("$100", { exact: true }).waitFor();
  await enRequest.getByRole("spinbutton").fill("101");
  await enRequest
    .getByRole("alert")
    .filter({ hasText: /up to .*100/ })
    .waitFor();
  assert.equal(await button(enRequest, "Submit request").isDisabled(), true);
  await shot(employee, "request-team-balance-en");
  await button(enRequest, "Cancel").click();
  await button(employee, "中文").click();
  await employee.setViewportSize({ width: 1280, height: 980 });
  assert.equal(
    await balance(),
    100,
    "切换语言、超额校验和取消不能提前扣团队余额",
  );
  ok(
    "个人提额窄屏显示团队剩余可分配额度，英文超额拦截与真实余额一致，取消后余额不变",
  );
  /** 通过个人页面在无方案时提出申请。校验团队剩余可分配额度和超额错误后在同一表单修改为有效值，返回申请编号，数据由临时库回收。 */
  async function apply(page, n, tooLarge = false) {
    await button(page, "申请个人提额").click();
    const form = dialog(page, "申请个人提额");
    if (tooLarge) {
      await form.getByText("团队剩余可分配额度", { exact: true }).waitFor();
      await form.getByText("$100", { exact: true }).waitFor();
      await shot(page, "request-team-balance");
      await form.getByRole("spinbutton").fill("120");
      await form.getByText(/当前最多可申请/).waitFor();
      assert(await button(form, "提交申请").isDisabled());
      await shot(page, "too-large");
    }
    await form.getByRole("spinbutton").fill(String(n));
    await form.getByRole("textbox").fill("项目交付");
    await button(form, "提交申请").waitFor();
    const result = await write(
      page,
      button(form, "提交申请"),
      "/cycle-studio",
      "submit",
    );
    await form.waitFor({ state: "hidden" });
    return result.id;
  }
  const held = await apply(employee, 80, true);
  assert.equal(await balance(), 20);
  const peer = await view("lead");
  assert.equal(peer.pools.find((p) => p.team === teams.dev).available, 20);
  assert.equal(
    peer.tickets.some((t) => t.id === held),
    false,
  );
  assert(!JSON.stringify(peer.pools).includes("pending"));
  assert.equal((await view("dev")).wallet.available, 0);
  await lead.goto(url + "/ui/quota-requests");
  await vote(lead, false);
  // 沙盒的第一个团队同时有创建者和受命负责人。或签只有两位都拒绝才应释放预留。
  assert.equal(await balance(), 20);
  await admin.goto(url + "/ui/quota-requests");
  await vote(admin, false);
  assert.equal(await balance(), 100);
  await employee.reload();
  await apply(employee, 80);
  await lead.reload();
  await vote(lead);
  assert.equal(await balance(), 20);
  assert.equal((await view("dev")).wallet.available, 80);
  await employee.reload();
  await employee.getByText("额度明细", { exact: true }).click();
  await shot(employee, "my-balance");
  ok(
    "无方案员工可申请，超额拦截，预留对无关人员保密，拒绝恢复，批准不重复扣款",
  );
  // 同时验证来源路径。内部再分配不计入当月新增，个人直发保留归属但不再占用团队余额。
  await admin.goto(url + "/ui/" + poolPath + teams.dev);
  await button(admin, "发放额度").waitFor();
  assert.equal(await button(admin, "设置预警").count(), 0);
  await button(admin, "English").click();
  await button(admin, "Issue credits").click();
  const enDialog = dialog(admin, "Issue credits");
  const recipients = enDialog.getByRole("group", { name: "Recipient" });
  await recipients.waitFor();
  assert.deepEqual(await recipients.getByRole("button").allTextContents(), ["Team", "Person"]);
  assert.equal(await enDialog.getByRole("combobox", { name: "Credit source" }).count(), 0);
  await button(recipients, "Person").click();
  const enFunding = enDialog.getByRole("combobox", { name: "Credit source" });
  await enFunding.waitFor();
  assert.deepEqual(await enFunding.getByRole("option").allTextContents(), ["New credits", "Team balance"]);
  await button(enDialog, "Cancel").click();
  await button(admin, "中文").click();
  /** 在发放弹窗选择团队或个人、来源及月份。断言不能给组织入账，达到阈值仍可写入，返回流水号，数据随测试库回收。 */
  async function issue(scope, n, funding = "new", future = false) {
    await button(admin, "发放额度").click();
    const form = dialog(admin, "发放额度");
    const target = form.getByRole("group", { name: "发放对象" });
    await target.waitFor();
    assert.deepEqual(await target.getByRole("button").allTextContents(), ["团队", "个人"]);
    await button(target, scope).click();
    await form
      .getByRole("combobox", { name: "团队", exact: true })
      .selectOption(teams.dev);
    assert.equal(await form.getByRole("option", { name: "组织已有额度" }).count(), 0);
    assert.equal(await form.getByRole("combobox", { name: "额度来源" }).count(), Number(scope === "个人"));
    if (scope === "个人")
      await form
        .getByRole("combobox", { name: "成员", exact: true })
        .selectOption(ids.dev);
    if (funding !== "new")
      await form
        .getByRole("combobox", { name: "额度来源", exact: true })
        .selectOption(funding);
    if (future) await button(form, "下月").click();
    await form.getByRole("spinbutton").fill(String(n));
    await form.getByRole("textbox", { name: "发放事由" }).fill("研发项目");
    assert.equal(
      await form.getByText("达到组织月度预警值").count(),
      Number(funding === "new" && (!future || n >= 100)),
    );
    if (scope === "团队" && !future) await shot(admin, "team-direct");
    if (scope === "个人" && funding === "new")
      await shot(admin, "admin-direct");
    const result = await write(
      admin,
      button(form, future ? "确认预约" : "确认发放"),
      "/cycle-studio",
      "grant",
    );
    await form.waitFor({ state: "hidden" });
    return result.id;
  }
  await issue("团队", 40);
  await issue("个人", 15, "team");
  assert.equal(await balance(), 45);
  await issue("个人", 25);
  assert.equal(await balance(), 45);
  await issue("团队", 125, "new", true);
  const totals = (await view()).wallet.totals;
  assert.deepEqual(
    totals.map((t) => [t.added, t.scheduled]),
    [
      [165, 0],
      [0, 125],
    ],
  );
  assert(totals.every((t) => !("unassigned" in t)));
  await admin.goto(organizationPath);
  await alert.getByText("$165", { exact: true }).waitFor();
  await alert.getByText("已达预警值").waitFor();
  await shot(admin, "organization-reached");
  // 再用实际组织管理员验证入口，团队成员不可改预警的请求由后台回归独立覆盖。
  const orgAdmin = await pageAs("late", "organizations?org=" + org, 390);
  const threshold = orgAdmin.getByRole("region", { name: "组织月度预警", exact: true });
  await threshold.getByText("$165", { exact: true }).waitFor();
  await button(threshold, "设置预警").click();
  const orgDialog = dialog(orgAdmin, "组织月度预警");
  assert.equal(await orgDialog.getByRole("spinbutton").inputValue(), "100");
  await button(orgDialog, "取消").click();
  await shot(orgAdmin, "organization-mobile");
  await orgAdmin.close();
  ok("组织管理员在手机宽度核对到已发金额及预警值，取消设置不改数据");
  await admin.goto(url + "/ui/" + poolPath + teams.dev);
  await button(admin, "成员用量").waitFor();
  await shot(admin, "team-only");
  assert.equal((await view("dev")).wallet.available, 120);
  await button(admin, "发放记录").click();
  await shot(admin, "grant-sources");
  await button(admin, "成员用量").click();
  await admin.getByText(accounts.dev.name).first().click();
  await shot(admin, "member-detail");
  ok(
    "直发团队或个人、团队余额分配及预约次月都能查到，组织预警按生效月只算新增金额",
  );
  // 使用仅有团队申请权的合成经办人，检查申请前、单据提交后和撤回后的隐私边界。由本轮独立数据库维持权限。
  await grant("仅代团队申请", ["pool.request"], ["reader"], [teams.dev]);
  const proxy = await pageAs("reader", poolPath + teams.dev);
  await button(proxy, "申请团队提额").click();
  const ask = dialog(proxy, "申请团队提额");
  await ask.getByRole("spinbutton").fill("30");
  await ask.getByRole("textbox").fill("补充试用");
  const submitted = await write(
    proxy,
    button(ask, "提交申请"),
    "/cycle-studio",
    "submit",
  );
  await proxy.getByRole("link", { name: "查看本次申请" }).click();
  await button(proxy, "撤回").waitFor();
  const submittedState = await view("reader");
  assert.equal(submittedState.pools.length, 0);
  assert.equal(submittedState.wallet.records, undefined);
  const own = submittedState.tickets.find((t) => t.id === submitted.id);
  assert.equal(own.payload.old, 0);
  assert.equal(own.warning, undefined);
  assert.equal(await proxy.getByText("申请时可用", { exact: true }).count(), 0);
  await proxy
    .getByLabel("操作说明（必填）")
    .filter({ visible: true })
    .first()
    .fill("另行安排");
  await write(proxy, button(proxy, "撤回"), "/cycle-studio", "withdraw");
  assert.equal(await balance(), 45);
  ok(
    "单独申请权限可以提交和撤回，不能从工作台或申请单取得余额、成员或预警金额",
  );
  if (process.env.STUDIO_MONTHLY_CREDITS === "receipt") return;
  await checkPlans(env, {
    admin,
    employee,
    lead,
    final,
    issue,
    vote,
    balance,
    month,
    apply,
  });
};

/** 在新月度组织中发布问卷和不同月份的方案，验证任务切换、实名作答、默认、补发及真实网关结算。
 * env 提供隔离浏览器与后台访问器，参与人已在上一阶段获发 120。所有写入仅落入本轮专属测试库，外层负责清理。 */
async function checkPlans(
  env,
  { admin, employee, lead, final, issue, vote, balance, month, apply },
) {
  const {
    api,
    view,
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
    plans,
    url,
    tokens,
    expectedLocalReply,
  } = env;
  // 只更换入口显示名，沿用原链接、页面和新建方案操作。复用真实登录会话并核对语言切换后的标题。
  // 当前页面的面包屑也有同名链接，按同组的个人填报入口定位侧栏，避免依赖两个导航的排列顺序。
  const sidebar = admin.getByRole("navigation").filter({
    has: admin.getByRole("link", { name: /^(我的填报|My submissions)$/ }),
  });
  const plansLink = sidebar.getByRole("link", { name: "预算管理", exact: true });
  await plansLink.waitFor();
  assert.equal(await plansLink.getAttribute("href"), "/ui/quota-plans", "预算管理应沿用已有方案地址");
  await plansLink.click();
  await admin.getByRole("heading", { name: "预算管理", exact: true }).waitFor();
  await button(admin, "新建方案").waitFor();
  assert.equal(await button(admin, "管理周期").count(), 0);
  await button(admin, "管理人员").waitFor();
  await button(admin, "管理选项").waitFor();
  // 在问卷内创建选项应保留草稿；切换到发放时不得将无金额的问卷当成零额度方案。
  await button(admin, "新建方案").click();
  const modal = admin.getByRole("dialog", { name: "新建方案", exact: true });
  await modal.getByRole("radio", { name: "仅收集", exact: true }).check();
  await modal.getByLabel("问题标题", { exact: true }).fill("选择工具");
  await button(modal, "管理选项").click();
  const group = admin.getByRole("dialog", { name: "管理选项", exact: true });
  await button(group, "新建选项组").click();
  const save = button(group, "保存选项组");
  assert(await save.isDisabled());
  await group
    .getByRole("textbox", { name: "选项组名称", exact: true })
    .fill("工具选择");
  assert.equal(await group.getByRole("spinbutton").count(), 0);
  for (const [i, title] of ["代码助手", "文档检索"].entries()) {
    await group
      .getByRole("textbox", { name: "方案名称 " + (i + 1), exact: true })
      .fill(title);
  }
  const made = await write(admin, save, "/cycle-studio");
  assert(made.id);
  await group.waitFor({ state: "hidden" });
  const choose = modal.getByRole("combobox", {
    name: "选择选项组",
    exact: true,
  });
  await choose
    .getByRole("option", { name: "工具选择" })
    .waitFor({ state: "attached" });
  assert.equal(await choose.inputValue(), made.id);
  assert.equal(
    await modal.getByLabel("问题标题", { exact: true }).inputValue(),
    "选择工具",
  );
  await modal.getByRole("radio", { name: "发放额度", exact: true }).check();
  assert.equal(
    await choose.getByRole("option", { name: "工具选择" }).count(),
    0,
  );
  assert.notEqual(await choose.inputValue(), made.id);
  await button(modal, "取消").click();
  await modal.waitFor({ state: "hidden" });
  ok("仅收集可在草稿内新建无金额选项组；改为发放额度后不会误用问卷选项");
  const next = new Date(month + "-01T00:00Z");
  next.setUTCMonth(next.getUTCMonth() + 1);
  const nextMonth = next.toISOString().slice(0, 7);
  /** 按用途、题目和截图开关发布研发团队方案。截止用真实时间，返回服务端快照，不能复用过期月份。数据随隔离库清理。 */
  async function publish(mode, title, capture = true) {
    const survey = mode === "survey";
    await button(admin, "新建方案").click();
    const editor = admin.getByRole("dialog", { name: "新建方案", exact: true });
    await editor.getByLabel("问题标题", { exact: true }).fill(title);
    if (survey) {
      await editor.getByRole("radio", { name: "仅收集", exact: true }).check();
      assert.equal(await button(editor, "本月").count(), 0);
    } else {
      await button(editor, mode === month ? "本月" : "下月").click();
    }
    await editor
      .getByLabel("截止时间", { exact: true })
      .fill(editorDate(Date.now() + (mode === month ? 28000 : 600000)));
    const selector = editor.getByRole("combobox", {
      name: "选择选项组",
      exact: true,
    });
    await selector.selectOption(plans.dev);
    await editor.getByRole("radio", { name: "指定团队", exact: true }).check();
    await editor
      .getByRole("checkbox", { name: "研发团队", exact: true })
      .check();
    // 提额依据当前团队审批，不把单个方案错误地当成提额流程入口。
    assert.equal(
      await editor
        .getByRole("combobox", { name: "个人提额", exact: true })
        .count(),
      0,
    );
    assert.equal(
      await editor
        .getByRole("combobox", { name: "方案改选", exact: true })
        .count(),
      Number(!survey),
    );
    await selector.scrollIntoViewIfNeeded();
    if (capture && mode !== nextMonth)
      await shot(admin, survey ? "survey-options" : "monthly-editor");
    const draft = (
      await write(admin, button(editor, "核对并发布"), "/monthly-forms")
    ).form;
    assert.equal(draft.status, "draft");
    const review = admin.getByRole("dialog", {
      name: "核对发布内容",
      exact: true,
    });
    await review.waitFor();
    if (!survey) await review.getByText("达到组织月度预警值").waitFor();
    if (mode === month) await shot(admin, "monthly-preview");
    await write(admin, button(review, "确认发布"), "/publish");
    await review.waitFor({ state: "hidden" });
    const live = (await api("admin", "/monthly-forms/" + draft.id)).form;
    assert.equal(live.status, "published");
    assert.equal(live.title, title);
    assert.equal(live.default_option_id, "A");
    assert.deepEqual(live.team_ids, [teams.dev]);
    assert.equal(live.user_ids?.length ?? 0, 0);
    assert.equal(!!live.automatic, !survey);
    if (survey) {
      assert(!live.quota_month);
      assert(
        live.options.every(
          (o) =>
            o.amount_usd == null && o.pool_usd == null && !o.reimbursement_text,
        ),
        "问卷通过选项组带入了财务字段",
      );
    } else {
      assert.equal(live.quota_month, mode);
      assert.equal(live.options[1].amount_usd, 500);
      assert.equal(
        Date.parse(live.period_start),
        mode === month
          ? Date.parse(live.closes_at)
          : Date.parse(nextMonth + "-01T00:00+08:00"),
      );
    }
    await admin.getByRole("heading", { name: title, exact: true }).waitFor();
    if (mode === month) await shot(admin, "monthly-detail");
    await button(admin, "返回方案列表").click();
    await button(admin, "新建方案").waitFor();
    return live;
  }
  const survey = await publish("survey", "研发工具意向");
  const live = await publish(month, "研发项目额度");
  await employee.goto(
    url + "/ui/monthly-forms?organization_id=" + org + "&form_id=" + live.id,
  );
  const tasks = employee.getByRole("navigation", { name: "填报任务" });
  await tasks.getByRole("button", { name: /研发项目额度.*待我填写/ }).waitFor();
  assert.equal(await tasks.getByRole("button").count(), 2);
  assert.equal(
    await tasks.getByRole("combobox").count(),
    0,
    "两项任务无需重复显示下拉框",
  );
  await employee.getByRole("radio", { name: /B ·/ }).check();
  await write(employee, button(employee, "保存选择"), "/response");
  const answered = tasks.getByRole("button", { name: /研发项目额度.*已填写/ });
  await answered.waitFor();
  assert.equal(await answered.getAttribute("aria-current"), "page");
  await shot(employee, "employee-pair");
  await employee.setViewportSize({ width: 375, height: 840 });
  await shot(employee, "employee-pair-mobile");
  await employee.setViewportSize({ width: 1280, height: 980 });
  await tasks.getByRole("button", { name: /研发工具意向.*待我填写/ }).click();
  await employee
    .getByRole("heading", { name: "研发工具意向", exact: true })
    .waitFor();
  assert.equal(new URL(employee.url()).searchParams.get("form_id"), survey.id);
  await answered.click();
  // 两份任务沿用同一组选项，切换后应先等到目标答卷再断言，避免读取前一份问卷的同名选项。
  await employee
    .getByRole("heading", { name: "研发项目额度", exact: true })
    .waitFor();
  await employee.getByRole("radio", { name: /B ·/, checked: true }).waitFor();
  assert.equal(await answered.getAttribute("aria-current"), "page");
  assert.equal(new URL(employee.url()).searchParams.get("form_id"), live.id);
  const saved = await api("dev", "/monthly-forms/" + live.id);
  assert.equal(saved.my_entry.source, "self");
  assert.equal(saved.my_entry.option_id, "B");
  assert.equal(
    (await api("dev", "/monthly-forms/" + survey.id)).my_entry.source,
    "unfilled",
  );
  ok("两项任务直接切换，已填进度与保存结果一致，浏览未提交问卷不生成答案");
  await publish(nextMonth, "下月研发计划");
  await employee.reload();
  await tasks.getByRole("button", { name: /下月研发计划.*待我填写/ }).waitFor();
  assert.equal(await tasks.getByRole("button").count(), 3);
  assert.equal(
    await tasks.getByRole("combobox").count(),
    0,
    "三项内不应再显示重复的任务下拉框",
  );
  await employee.getByRole("radio", { name: /B ·/, checked: true }).waitFor();
  assert.equal(await answered.getAttribute("aria-current"), "page");
  await shot(employee, "employee-choice");
  ok(
    "仅收集和额度发放共用选项组，问卷不带金额，预约按月初、本月按填报截止时间发放，新增第三项后刷新保留所选任务",
  );
  const beforeIssue = await view("finance");
  assert(
    !beforeIssue.rows.some((r) => r.form === live.id),
    "单独查看账目时不应读到尚未发放的选择",
  );
  await admin
    .getByRole("button", { name: /研发项目额度.*截止并发放.*到期时间/ })
    .waitFor();
  assert.equal(
    await admin.getByText("截止并发放（北京时间）", { exact: true }).count(),
    1,
    "预约和仅收集方案不应合并截止与发放",
  );
  await shot(admin, "monthly-list");
  await button(admin, "English").click();
  await button(admin, "New plan").waitFor();
  await admin
    .getByRole("button", { name: /研发项目额度.*Due and issued.*Expires at/ })
    .waitFor();
  await admin.getByRole("heading", { name: "Budget management", exact: true }).waitFor();
  await sidebar
    .getByRole("link", { name: "Budget management", exact: true })
    .waitFor();
  await shot(admin, "monthly-list-en");
  await admin.reload();
  await button(admin, "New plan").waitFor();
  await button(admin, "中文").click();
  await button(admin, "新建方案").waitFor();
  // 第四份任务模拟员工积累历史记录；完整列表能打开任意一份，并始终将当前任务留在快捷区。
  const extra = await publish(
    "survey",
    "代码助手与知识检索工具使用意向",
    false,
  );
  await employee.reload();
  const all = tasks.getByRole("combobox", { name: "填报任务", exact: true });
  await all
    .getByRole("option", { name: "全部任务（4）" })
    .waitFor({ state: "attached" });
  assert.equal(await tasks.getByRole("button").count(), 3);
  await all.selectOption(extra.id);
  await employee
    .getByRole("heading", { name: extra.title, exact: true })
    .waitFor();
  const longName = tasks.getByRole("button", {
    name: /代码助手与知识检索工具使用意向.*待我填写/,
  });
  assert.equal(await longName.getAttribute("aria-current"), "page");
  await shot(employee, "tasks-overflow");
  await employee.setViewportSize({ width: 375, height: 840 });
  await tasks.scrollIntoViewIfNeeded();
  await shot(employee, "tasks-overflow-mobile");
  await all.selectOption(live.id);
  await employee
    .getByRole("heading", { name: live.title, exact: true })
    .waitFor();
  await employee.setViewportSize({ width: 1280, height: 980 });
  assert.equal(new URL(employee.url()).searchParams.get("form_id"), live.id);
  assert.equal(
    (await api("dev", "/monthly-forms/" + extra.id)).my_entry.source,
    "unfilled",
  );
  ok("四项任务可从全部列表切换，长名称在窄屏也能访问，切回原任务后无多余提交");
  /** 等待调度器和本地替身真实写入；查询无副作用，失败时只报告业务状态，不回显请求信息。 */
  async function waitForCredit(who, check, label) {
    for (let n = 0; n < 105; n++) {
      const state = await view(who);
      if (check(state.wallet)) return state.wallet;
      await sleep(700);
    }
    throw Error(label);
  }
  const active = await waitForCredit(
    "dev",
    (w) => w.available === 620,
    "员工本人选择 B 未按时到账",
  );
  assert.equal(
    active.mine.filter((line) => line.title === survey.title).length,
    0,
  );
  assert.equal((await view("late")).wallet.available, 1000);
  await joinResearch("joiner");
  await waitForCredit(
    "joiner",
    (w) => w.available === 1000,
    "新入职员工未按默认项全额补发",
  );
  assert.equal(await balance(), 2545);
  const receipts = await view("finance");
  assert.equal(
    receipts.history.filter((h) => h.form === live.id).length,
    4,
    "查账应覆盖授权团队四笔真实回执",
  );
  assert(
    !receipts.rows.some(
      (r) => r.state === "collecting" || r.state === "scheduled",
    ),
    "查账不能透露尚未发放的下月名单",
  );
  ok(
    "到点自动发放，已填按所选到账，未填和截止后首次入组按默认全额到账，未重复发放",
  );
  const issued = await api("dev", "/key/generate", {
    team_id: teams.dev,
    key_alias: "monthly-check",
  });
  tokens.probe = issued.key || issued.token;
  const response = await api("probe", "/v1/chat/completions", {
    model: "gpt-4o-mini",
    messages: [{ role: "user", content: "Check the allocated credits." }],
    max_tokens: 16,
  });
  assert.equal(response.choices[0].message.content, expectedLocalReply);
  const used = await waitForCredit(
    "dev",
    (w) => w.spent > 0,
    "实际调用后消费未到账",
  );
  assert(
    Math.abs(used.available + used.spent - 620) < 1e-7,
    "消费和剩余金额不守恒",
  );
  assert.equal(await balance(), 2545);
  ok(
    "真实虚拟密钥调用本地计费模型，个人消费和剩余分列，团队可分配额度不二次扣减",
  );
  // 员工先用完最早发的个人提额。此时同月方案的主表与来源附表均应为零，避免仅按日期重记消费。
  await admin.goto(
    url + "/ui/quota-plans?organization_id=" + org + "&form_id=" + live.id,
  );
  const [download] = await Promise.all([
    admin.waitForEvent("download"),
    button(admin, "导出用量表（.xlsx）").click(),
  ]);
  assert.equal(await download.failure(), null);
  try {
    const result = require("node:child_process").execFileSync(
      "python3",
      [
        "-c",
        `
import json,sys,zipfile,xml.etree.ElementTree as ET
stats=[]
with zipfile.ZipFile(sys.argv[1]) as book:
    for n in [2,4]:
        sheet=ET.fromstring(book.read(f"xl/worksheets/sheet{n}.xml"))
        rows=[["".join(cell.itertext()) for cell in row] for row in sheet.findall(".//{*}row")]
        fields=rows[0]
        assert "扣款团队" in fields
        stats.append([len(rows)-1]+[sum(float(row[fields.index(key)]) for row in rows[1:]) for key in ["已入账消费（USD）","请求数"]])
print(json.dumps(stats))
`,
        await download.path(),
      ],
      { encoding: "utf8" },
    );
    const [summary, detail] = JSON.parse(result);
    assert(
      summary[0] > 0 && summary[1] === 0 && summary[2] === 0,
      "导出的方案用量包含其他额度消费",
    );
    assert.deepEqual(detail, summary, "期次明细与用量主表不一致");
  } finally {
    await download.delete();
  }
  ok("同月有多笔额度时，导出用量主表、附表只计入当前方案实际扣款");
  await admin.goto(
    url + "/ui/teams?organization_id=" + org + "&pool=" + teams.dev,
  );
  await issue("个人", 2345, "team");
  assert.equal(await balance(), 200);
  await employee.reload();
  await employee.getByText("申请改选", { exact: true }).first().click();
  await employee
    .getByRole("radio", { name: /仅报销/ })
    .filter({ visible: true })
    .last()
    .check();
  await employee.getByText(/改选后团队额度将不足/).waitFor();
  assert(await button(employee, "提交申请").last().isDisabled());
  await shot(employee, "choice-shortfall");
  await env.act(
    "dev",
    "submit",
    { kind: "change", form: live.id, option: "C", reason: "项目调整" },
    true,
  );
  assert.equal(
    (await view("dev")).tickets.some(
      (t) => t.form === live.id && t.kind === "change",
    ),
    false,
  );
  await issue("团队", 800);
  await employee.reload();
  await employee.getByText("申请改选", { exact: true }).first().click();
  await employee
    .getByRole("radio", { name: /公司网关/ })
    .filter({ visible: true })
    .last()
    .check();
  await employee.getByLabel("操作说明（必填）").last().fill("新增研发需求");
  await write(
    employee,
    button(employee, "提交申请").last(),
    "/cycle-studio",
    "submit",
  );
  await final.reload();
  await vote(final);
  assert.equal(await balance(), 500);
  assert.equal(
    (await view("dev")).wallet.mine.find((r) => r.title === live.title)
      .personal,
    1000,
  );
  ok(
    "改选前同时核验团队和个人，余额不足不留单，余额足够经审批后只更新目标方案",
  );
  await employee.reload();
  const pending = await apply(employee, 200);
  assert.equal(await balance(), 300);
  await api("admin", "/team/member_delete", {
    team_id: teams.dev,
    user_id: ids.dev,
  });
  await api("admin", "/team/member_add", {
    team_id: teams.ops,
    member: { user_email: env.accounts.dev.email, role: "member" },
  });
  assert.equal(await balance(), 500);
  const after = await view("dev");
  assert.equal(after.wallet.team, teams.ops);
  assert.equal(after.wallet.requestable, 0);
  assert.equal(after.tickets.find((t) => t.id === pending)?.state, "expired");
  assert(after.wallet.mine.every((r) => r.team === teams.dev));
  const nextKey = await api("dev", "/key/generate", {
    team_id: teams.ops,
    key_alias: "moved-employee",
  });
  tokens.probe = nextKey.key || nextKey.token;
  const moveResponse = await api("probe", "/v1/chat/completions", {
    model: "gpt-4o-mini",
    messages: [{ role: "user", content: "Check credit after team transfer." }],
    max_tokens: 16,
  });
  assert.equal(moveResponse.choices[0].message.content, expectedLocalReply);
  const transferred = await waitForCredit(
    "dev",
    (w) => w.spent > used.spent,
    "转岗后未入账",
  );
  const state = await view();
  assert.equal(state.pools.find((p) => p.team === teams.ops).used ?? 0, 0);
  assert.equal(
    state.pools.find((p) => p.team === teams.dev).used,
    transferred.spent,
  );
  await employee.reload();
  await button(employee, "申请个人提额").click();
  await shot(employee, "transfer-request");
  ok(
    "转岗后旧单失效，原团队可继续分配，使用新团队密钥仍能扣原有余额且费用归原团队",
  );
  // 网关已经进行过消费，批量编辑也必须按用户接口的月度标记阻止修改旧预算，不能把账面投影作为可输入上限。
  await admin.goto(url + "/ui/users");
  const employeeRow = admin
    .getByRole("row")
    .filter({ hasText: env.accounts.dev.email });
  await button(admin, "选择用户").click();
  await employeeRow.getByRole("checkbox").click();
  await button(admin, "批量编辑 1 个用户").click();
  const bulk = admin.getByRole("dialog", {
    name: "批量编辑 1 个用户",
    exact: true,
  });
  await bulk.getByText("月度额度", { exact: true }).waitFor();
  assert.equal(await bulk.getByRole("combobox").count(), 0);
  await button(bulk, "取消").click();
  await button(employeeRow, "打开用户操作").click();
  await admin.getByRole("menuitem", { name: "编辑用户", exact: true }).click();
  await admin.getByLabel("邮箱", { exact: true }).waitFor();
  assert.equal(
    await admin.getByLabel("最高预算（美元）", { exact: true }).count(),
    0,
  );
  await shot(admin, "monthly-user");
  ok("实际用量产生后，用户编辑和批量编辑均不再提供旧额度入口");
  // 仅查看研发用量的财务不能通过切换团队扩大范围，后端也不得返回未授权团队记录。
  const finance = await env.pageAs(
    "finance",
    "teams?organization_id=" + org + "&pool=" + teams.dev,
    390,
  );
  await button(finance, "成员用量").waitFor();
  assert.equal(await button(finance, "发放额度").count(), 0);
  assert.equal(await button(finance, "申请团队提额").count(), 0);
  const limited = await view("finance");
  assert(
    limited.wallet.records.length &&
      limited.wallet.records.every((r) => r.team === teams.dev),
  );
  assert.equal(limited.wallet.totals, undefined);
  assert.equal(limited.pools.length, 0);
  assert.equal(await finance.getByText("可分配", { exact: true }).count(), 0);
  await finance
    .getByText(env.accounts.dev.name, { exact: true })
    .first()
    .waitFor();
  await shot(finance, "finance-mobile");
  await button(finance, "English").click();
  await shot(finance, "finance-mobile-en");
  ok(
    "按团队授权的财务只读成员用量和发放，不能申请、直发或访问组织总额，窄屏中英文正常",
  );
}
