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
    uiPrefix,
    tokens,
    expectedLocalReply,
  } = env;
  // 布局专项沿用真实会话与模版读写，独立运行时不需要创建其他申请和发放。
  if (process.env.STUDIO_MONTHLY_CREDITS === "options") {
    await act("admin", "enable_monthly", {});
    const page = await pageAs("admin", "quota-plans");
    await checkExtraCredits(page, env);
    await checkOptionLayout(page, env);
    return;
  }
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
  const organizationPath = url + uiPrefix + "/organizations?org=" + org;
  await admin.goto(organizationPath);
  // 组织页仅核对本月总额。两种语言都没有阈值设置，旧 API 即使直接调用也不得改变额度。
  await admin.getByText("本月新增发放", { exact: true }).waitFor();
  assert.equal(await button(admin, "设置预警").count(), 0);
  assert.equal((await view()).wallet.warning, undefined);
  await act("admin", "set_warning", { amount: 100 }, true);
  await shot(admin, "organization-summary");
  await button(admin, "English").click();
  await admin.getByText("Issued this month", { exact: true }).waitFor();
  assert.equal(await button(admin, "Set alert").count(), 0);
  await button(admin, "中文").click();
  ok("组织仅有月度汇总，团队与组织页均无预警，旧写入动作已关闭");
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
  // 同一团队有两位负责人。单签匹配多人和另一个节点未授权须同时给出独立原因。
  const brokenTeam = await act("admin", "template", {
    kind: "flow",
    name: "团队提额复核",
    spec: {
      steps: [
        { name: "部门确认", mode: "single", lead: true },
        { name: "费用复核", mode: "all", reviewers: [ids.reader, ids.final] },
      ],
    },
  });
  await act("admin", "link", {
    kind: "department",
    previous: orgFlow.id,
    template: brokenTeam.id,
  });
  const lead = await pageAs("late", poolPath + teams.dev);
  await button(lead, "申请团队提额").click();
  const first = dialog(lead, "申请团队提额");
  await first.getByRole("spinbutton").fill("90");
  await first.getByRole("textbox").fill("核对审批范围");
  const teamFailure = first.getByRole("alert");
  await teamFailure.getByText("第 1 步「部门确认」", { exact: true }).waitFor();
  await teamFailure.getByText(/匹配到 2 人，单人审批/).waitFor();
  await teamFailure.getByText("第 2 步「费用复核」", { exact: true }).waitFor();
  await teamFailure.getByText(/小吴.*缺少「办理分派的审批」权限/).waitFor();
  assert(await button(first, "提交申请").isDisabled());
  await shot(lead, "review-multiple-zh");
  await button(first, "取消").click();
  assert.equal(
    (await view("late")).tickets.length,
    0,
    "多处配置失效时不能写入申请",
  );
  await act("admin", "link", {
    kind: "department",
    previous: brokenTeam.id,
    template: orgFlow.id,
  });
  ok("团队提额预览同时报告单人审批匹配两位负责人、会签中的一位审批人缺少权限");
  await button(lead, "申请团队提额").click();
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
  assert.equal(await lead.getByText("达到组织月度预警值").count(), 0);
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
  ok("零余额团队申请第一笔，申请人按组织流程自审，复核后一次到账");
  const employee = await pageAs("dev", "monthly-forms", 1280);
  // 在窄屏查看同一账号的团队剩余额度。取消不产生申请，切回中文后继续原有真实提额流程。
  await employee.setViewportSize({ width: 375, height: 840 });
  await button(employee, "申请个人提额").click();
  const compact = dialog(employee, "申请个人提额");
  await compact.getByText("可申请额度", { exact: true }).waitFor();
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
  await enRequest.getByText("Available to request", { exact: true }).waitFor();
  await enRequest.getByText("$100", { exact: true }).waitFor();
  await enRequest.getByRole("spinbutton").fill("101");
  await enRequest
    .getByRole("alert")
    .filter({ hasText: /Short by .*1\./ })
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
  /** 无方案时使用独立通用额度，有方案时只从指定方案提交。校验团队剩余可分配额度和超额错误后在同一表单修改为有效值，返回申请编号，数据由临时库回收。 */
  async function apply(page, n, tooLarge = false, formId = "") {
    const source = page.getByRole("region", { name: formId ? "研发项目额度" : "通用额度", exact: true });
    await button(source, formId ? "申请提额" : "申请个人提额").click();
    const form = dialog(page, "申请个人提额");
    await form.waitFor();
    assert.equal(await form.getByRole("combobox", { name: "申请方案" }).count(), 0);
    if (tooLarge) {
      await form.getByText("可申请额度", { exact: true }).waitFor();
      await form.getByText("$100", { exact: true }).waitFor();
      await shot(page, "request-team-balance");
      await form.getByRole("spinbutton").fill("120");
      await form.getByText(/还差 .*20/).waitFor();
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
  // 使用真实申请验证消息的收件人和站内定位。拒绝后再核对申请人的结果，外层测试库统一回收。
  const inbox = "/notifications?type=monthly&limit=100&offset=0";
  const pendingNotice = (await api("late", inbox)).items.filter((r) => r.data.target === held && r.data.event === "review");
  assert.equal(pendingNotice.length, 1, "负责人应收到一条待办");
  assert.equal((await api("lead", inbox)).items.some((r) => r.data.target === held), false, "非审批人不应收到待办");
  assert.equal(await balance(), 20);
  const peer = await view("lead");
  assert.equal(peer.pools.find((p) => p.team === teams.dev).available, 20);
  assert.equal(
    peer.tickets.some((t) => t.id === held),
    false,
  );
  assert(!JSON.stringify(peer.pools).includes("pending"));
  // 通用余额没有对应方案行。只核对已授权的团队汇总，不要求负责人获得具体申请的可见权。
  const poolReader = await pageAs("lead", poolPath + teams.dev);
  assert.equal(
    await poolReader.getByLabel("团队总额度", { exact: true }).innerText(),
    "$100.00",
  );
  assert.equal(
    await poolReader.getByLabel("可分配", { exact: true }).innerText(),
    "$20.00",
  );
  await poolReader.getByText("审批暂占", { exact: true }).waitFor();
  await poolReader.getByText("$80.00", { exact: true }).waitFor();
  assert.equal((await view("dev")).wallet.available, 0);
  await lead.goto(url + uiPrefix + "/message-center");
  await lead.getByRole("heading", {name: "收到新的待审批申请"}).waitFor();
  await lead.getByRole("link", {name: "查看申请与审批",exact: true}).click();
  await lead.waitForURL((u) => u.searchParams.get("request_id") === held);
  await vote(lead, false);
  // 沙盒的第一个团队同时有创建者和受命负责人。或签只有两位都拒绝才应释放预留。
  assert.equal(await balance(), 20);
  await admin.goto(url + uiPrefix + "/quota-requests");
  await vote(admin, false);
  assert.equal(await balance(), 100);
  assert.equal((await api("dev", inbox)).items.filter((r) => r.data.target === held && r.data.event === "rejected").length,1);
  ok("月度待办仅投递审批人，消息中心可进入对应单据，拒绝结果送达申请人");
  await poolReader.reload();
  assert.equal(
    await poolReader.getByLabel("可分配", { exact: true }).innerText(),
    "$100.00",
  );
  assert.equal(
    await poolReader.getByText("审批暂占", { exact: true }).count(),
    0,
  );
  ok("通用入账 100 在审批时显示暂占 80，拒绝后释放，隐藏申请人明细");
  // 用户见到的三步顺序。第一步与第三步使用同一人，只有中间人的授权在下方被临时设为过期。
  const three = await act("admin", "template", {
    name: "三级提额复核",
    kind: "flow",
    spec: {
      steps: [
        { name: "部门初审", mode: "single", reviewers: [ids.lead] },
        { name: "财务复核", mode: "single", reviewers: [ids.final] },
        { name: "部门确认", mode: "single", reviewers: [ids.lead] },
      ],
    },
  });
  await act("admin", "link", {
    kind: "increase",
    previous: personal.id,
    template: three.id,
  });
  /** 对隔离库中唯一的终审人授权设定到期时间或明确恢复为长期。读取最新版本避免覆盖其他修改，外层回收账号。 */
  async function setReviewerExpiry(expired) {
    const { roles } = await api(
      "admin",
      "/monthly-roles?organization_id=" + org,
    );
    const role = roles.find((r) => r.name === "终审人");
    assert.deepEqual(role.user_ids, [ids.final], "验收只能调整合成的终审账号");
    await api(
      "admin",
      "/monthly-roles/" + role.id + "/members",
      {
        organization_id: org,
        revision: role.revision,
        user_ids: [ids.final],
        member_expiry: { [ids.final]: expired ? "2020-01-01T00:00:00Z" : null },
      },
      "PUT",
    );
  }
  /** 核对真实失败预览。根据业务类型、原节点序号、预期审批人与原因，验证错误码与脱敏结果。
   * 仅读网络响应，不拦截或改写数据。后台未按时应答时由 Playwright 超时并保留诊断。 */
  async function deniedPreview(kind, step, who = "final", reason = "expired") {
    const r = await employee.waitForResponse((response) => {
      const req = response.request();
      if (
        !new URL(response.url()).pathname.endsWith("/cycle-studio") ||
        req.method() !== "POST"
      )
        return false;
      const payload = req.postDataJSON();
      return payload.action === "preview" && payload.kind === kind;
    });
    const { error } = await r.json();
    assert.equal(r.status(), 409, "失效审批人必须拦截预览");
    assert.equal(error.code, "quota_approval_no_approver");
    assert.equal(error.param, "reviewers");
    assert.equal(error.review_path.steps.length, 1);
    const failed = error.review_path.steps[0];
    assert.equal(failed.step, step);
    assert.deepEqual(failed.invalid, [
      { position: 1, name: accounts[who].name, reason },
    ]);
    assert(
      !JSON.stringify(error).includes(ids[who]) &&
        !JSON.stringify(error).includes(accounts[who].email),
      "错误不能披露身份编号或邮箱",
    );
  }
  await setReviewerExpiry(true);
  await employee.reload();
  const beforeFailure = (await view("dev")).tickets.length;
  for (const en of [false, true]) {
    if (en) await button(employee, "English").click();
    await employee.setViewportSize({
      width: en ? 375 : 1280,
      height: en ? 812 : 920,
    });
    const title = en ? "Request personal credits" : "申请个人提额";
    await button(employee, title).click();
    const form = dialog(employee, title);
    await form.getByRole("textbox").fill("项目交付");
    await Promise.all([
      deniedPreview("increase", 2),
      form.getByRole("spinbutton").fill(en ? "75" : "80"),
    ]);
    const notice = form.getByRole("alert");
    await notice
      .getByText(en ? "Step 2 “财务复核”" : "第 2 步「财务复核」", {
        exact: true,
      })
      .waitFor();
    await notice
      .getByText(en ? /郑经理.*expired/ : /郑经理.*授权已到期/)
      .waitFor();
    assert(
      !/代理期限|reviewers|部门初审|部门确认/.test(await notice.innerText()),
      "旧提示或有效节点混入失败提示",
    );
    assert(await button(form, en ? "Submit request" : "提交申请").isDisabled());
    await shot(employee, en ? "review-expired-mobile-en" : "review-expired-zh");
    await button(form, en ? "Cancel" : "取消").click();
  }
  assert.equal((await view("dev")).tickets.length, beforeFailure);
  assert.equal(await balance(), 100, "失败预览不占用余额");
  await button(employee, "中文").click();
  await employee.setViewportSize({ width: 1280, height: 980 });
  await setReviewerExpiry(false);
  await employee.reload();
  ok(
    "三级流程仅定位第 2 步财务复核的郑经理授权到期，中文与英文窄屏均阻止提交，不留单、不占余额",
  );
  // 新申请使用有效的三级流程。平台不占首审席位，验证特批拒绝释放预留，员工不能调用特批接口。
  const denied = await apply(employee, 30);
  assert.equal(await balance(), 70);
  await act(
    "dev",
    "override_reject",
    { id: denied, version: 1, reason: "员工越权" },
    true,
  );
  await admin.goto(url + uiPrefix + "/quota-requests");
  await button(admin, "全部").click();
  await admin.getByLabel("只看审批中").check();
  await button(admin, "平台特批").click();
  const overrideBox = dialog(admin, "平台特批");
  await button(overrideBox, "直接否决").click();
  assert(await button(overrideBox, "确认直接否决").isDisabled());
  await overrideBox.getByLabel("特批原因（必填）").fill("演练紧急退回");
  await shot(admin, "override-reject");
  await write(
    admin,
    button(overrideBox, "确认直接否决"),
    "/cycle-studio",
    "override_reject",
  );
  await overrideBox.waitFor({ state: "hidden" });
  assert.equal(await balance(), 100);
  const refused = (await view("dev")).tickets.find((t) => t.id === denied);
  assert.equal(refused.state, "rejected");
  assert.equal(refused.payload.votes[0].action, "override_reject");
  assert.equal(refused.payload.votes[0].reason, "演练紧急退回");
  await employee.reload();
  ok("平台直接否决三级个人申请，拒绝越权，原因必填，暂占全部释放");
  const approved = await apply(employee, 80);
  const manager = await pageAs("lead", "quota-requests");
  for (const [i, page] of [manager, final, manager].entries()) {
    await page.reload();
    assert.equal(await balance(), 20);
    assert.equal((await view("dev")).wallet.available, 0, "终审前不应到账");
    const liveTicket = (await view("dev")).tickets.find(
      (r) => r.id === approved,
    );
    assert.equal(liveTicket.payload.index, i, "不能跳过首尾同人的独立审批节点");
    assert.equal(liveTicket.state, "pending");
    await vote(page);
  }
  assert.equal(
    (await view("dev")).tickets.find((r) => r.id === approved).state,
    "applied",
  );
  await act("admin", "link", {
    kind: "increase",
    previous: three.id,
    template: personal.id,
  });
  ok("续期后陈主管、郑经理、陈主管逐步批准，终审前未到账，生效仅扣一次");
  assert.equal(await balance(), 20);
  assert.equal((await view("dev")).wallet.available, 80);
  await employee.reload();
  await employee.getByText("额度明细", { exact: true }).click();
  await shot(employee, "my-balance");
  ok(
    "无方案员工可申请，超额拦截，预留对无关人员保密，拒绝恢复，批准不重复扣款",
  );
  // 同时验证来源路径。内部再分配不计入当月新增，个人直发保留归属但不再占用团队余额。
  await admin.goto(url + uiPrefix + "/" + poolPath + teams.dev);
  await button(admin, "发放额度").waitFor();
  assert.equal(await button(admin, "设置预警").count(), 0);
  await button(admin, "English").click();
  await button(admin, "Issue credits").click();
  const enDialog = dialog(admin, "Issue credits");
  const recipients = enDialog.getByRole("group", { name: "Recipient" });
  await recipients.waitFor();
  assert.deepEqual(await recipients.getByRole("button").allTextContents(), [
    "Team",
    "Person",
  ]);
  assert.equal(
    await enDialog.getByRole("combobox", { name: "Credit source" }).count(),
    0,
  );
  await button(recipients, "Person").click();
  const enFunding = enDialog.getByRole("combobox", { name: "Credit source" });
  await enFunding.waitFor();
  assert.deepEqual(await enFunding.getByRole("option").allTextContents(), [
    "New credits",
    "Team balance",
  ]);
  await button(enDialog, "Cancel").click();
  await button(admin, "中文").click();
  /** 在发放弹窗选择团队或个人、来源及月份。断言不能给组织入账，发放不出现预警，返回流水号，数据随测试库回收。 */
  async function issue(scope, n, funding = "new", future = false) {
    await button(admin, "发放额度").click();
    const form = dialog(admin, "发放额度");
    const target = form.getByRole("group", { name: "发放对象" });
    await target.waitFor();
    assert.deepEqual(await target.getByRole("button").allTextContents(), [
      "团队",
      "个人",
    ]);
    await button(target, scope).click();
    await form
      .getByRole("combobox", { name: "团队", exact: true })
      .selectOption(teams.dev);
    assert.equal(
      await form.getByRole("option", { name: "组织已有额度" }).count(),
      0,
    );
    assert.equal(
      await form.getByRole("combobox", { name: "额度来源" }).count(),
      Number(scope === "个人"),
    );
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
    assert.equal(await form.getByText("达到组织月度预警值").count(), 0);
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
  await admin.getByText("$165", { exact: true }).first().waitFor();
  await shot(admin, "organization-total");
  const orgAdmin = await pageAs("late", "organizations?org=" + org, 390);
  await orgAdmin.getByText("$165", { exact: true }).first().waitFor();
  assert.equal(await button(orgAdmin, "设置预警").count(), 0);
  await shot(orgAdmin, "organization-mobile");
  await orgAdmin.close();
  ok("手机宽度组织管理员核对到已发金额，未计入次月预约");
  await admin.goto(url + uiPrefix + "/" + poolPath + teams.dev);
  await button(admin, "成员用量").waitFor();
  await shot(admin, "team-only");
  assert.equal((await view("dev")).wallet.available, 120);
  await button(admin, "发放记录").click();
  await shot(admin, "grant-sources");
  await button(admin, "成员用量").click();
  await admin.getByText(accounts.dev.name).first().click();
  await shot(admin, "member-detail");
  ok(
    "直发团队或个人、团队余额分配及预约次月都能查到，组织汇总按生效月只算新增金额",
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
    setReviewerExpiry,
    deniedPreview,
    manager,
  });
};

/** 用真实选项组验证长文本、默认项与两列金额在桌面及手机上的位置。参数为管理页和隔离验收工具。
 * 放大、缩小后验证原文与金额，最后移除本例选项组并恢复视口。异常由外层回收浏览器及临时库。 */
async function checkOptionLayout(admin, { act, button, view, shot, ok }) {
  const name = "2027 年 1 月全员 AI 工具补贴";
  const labels = [
    "获得公司内部网关统一发放 1000 美元/月额度，无额外报销额度",
    "报销 20 美元/月以内额度，获得公司内部网关统一发放额度 500 美元/月",
    "报销超出 20 美元/月额度，无公司内部网关统一发放的额度",
  ];
  const options = labels.map((label, i) => ({
    id: "ABC"[i], label, amount_usd: [1000, 500, 0][i], pool_usd: [1500, 1500, 0][i],
  }));
  const saved = await act("admin", "template", {
    name, kind: "plan", spec: { default: "A", options },
  });
  const original = admin.viewportSize();
  await admin.reload();
  await button(admin, "管理选项").click();
  const dialog = admin.getByRole("dialog", { name: "管理选项", exact: true });
  const table = dialog.getByRole("table", { name, exact: true });
  await table.waitFor();
  assert((await dialog.getByRole("table").count()) > 1, "需覆盖多组选项");
  await dialog.getByRole("searchbox").fill("2027");
  assert.equal(await dialog.getByRole("table").count(), 1);
  const first = table.getByRole("rowheader").first();
  const personal = table.getByRole("cell").first();
  await first.getByText("默认项", { exact: true }).waitFor();
  for (const text of labels) await table.getByText(text, { exact: true }).waitFor();
  for (const width of [1280, 390]) {
    await admin.setViewportSize({ width, height: 950 });
    await shot(admin, width === 1280 ? "options-desktop" : "options-mobile");
    const frame = await dialog.boundingBox();
    const amounts = await table.boundingBox();
    const choice = await first.boundingBox();
    const number = await personal.boundingBox();
    assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "弹窗横向溢出");
    if (width === 1280) {
      assert(amounts.width > frame.width * 0.8, "单组选项右侧仍有整列空白");
      assert(choice.width > amounts.width * 0.55, "长文案没有利用大部分宽度");
      assert(number.x >= choice.x + choice.width - 1, "桌面金额未分列");
    } else {
      assert(number.y >= choice.y + choice.height - 1, "窄屏金额未移到选项下方");
      assert(await personal.getByText("个人额度", { exact: true }).isVisible());
    }
    assert.equal(await table.getByRole("cell", { name: "$0", exact: true }).count(), 2);
  }
  await admin.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await admin.setViewportSize(original);
  const item = (await view()).templates.find((t) => t.id === saved.id);
  assert.deepEqual(item.spec.options.map((o) => o.label), labels);
  await act("admin", "remove_template", { kind: "plan", id: item.id, version: item.version });
  assert(!(await view()).templates.some((t) => t.id === item.id));
  await admin.reload();
  await button(admin, "新建方案").waitFor();
  ok("长文案选项组筛选后铺满弹窗，手机金额下置，默认项和零值保留，删除后接口无残留");
}

/** 在预算管理中用中英文编辑同一份历史选项组。验证关闭、恢复、零值与错误提示，再通过接口核对合计。
 * 参数为管理员浏览器和隔离验收工具，返回前恢复原有数值供后续实际发布与扣款；失败由外层清理整库。 */
async function checkExtraCredits(
  admin,
  { button, write, view, shot, ok, plans },
) {
  await button(admin, "English").click();
  await button(admin, "Manage options").click();
  const panel = admin.getByRole("dialog", {
    name: "Manage options",
    exact: true,
  });
  await panel.getByRole("searchbox").fill("研发通用");
  await panel
    .getByRole("columnheader", { name: "Extra team credits", exact: true })
    .waitFor();
  await panel.getByRole("row", { name: /公司网关.*1,000.*500/ }).waitFor();
  await button(panel, "Edit").click();
  const toggle = panel.getByRole("checkbox", {
    name: "Add extra credits for the team to allocate",
    exact: true,
  });
  const saved = panel.getByRole("spinbutton", {
    name: "Extra team credits (USD)",
    exact: true,
  });
  assert(await toggle.isChecked(), "原有团队额外发放开关应保持开启");
  for (const [i, value] of ["500", "1000", "0"].entries()) {
    assert.equal(
      await saved.nth(i).inputValue(),
      value,
      "旧计入额应扣除个人部分后回显",
    );
  }
  await saved.first().fill("-1");
  await panel
    .getByRole("alert")
    .getByText("Extra team credits cannot be negative")
    .waitFor();
  assert(await button(panel, "Save option set").isDisabled(), "负数不允许保存");
  await saved.first().fill("500");
  await shot(admin, "team-extra-en");
  await toggle.uncheck();
  assert.equal(await saved.count(), 0);
  await write(
    admin,
    button(panel, "Save option set"),
    "/cycle-studio",
    "template",
  );
  await panel.getByRole("searchbox").waitFor();
  const off = (await view()).templates.find((t) => t.name === "研发通用");
  assert.deepEqual(
    off.spec.options.map((o) => o.amount_usd),
    [1000, 500, 0],
  );
  assert(
    off.spec.options.every((o) => o.pool_usd == null),
    "关闭后不能提交额外金额",
  );
  await admin.keyboard.press("Escape");
  await panel.waitFor({ state: "hidden" });
  await button(admin, "中文").click();
  await button(admin, "管理选项").click();
  const dialog = admin.getByRole("dialog", { name: "管理选项", exact: true });
  await dialog.getByRole("searchbox").fill("研发通用");
  await button(dialog, "编辑").click();
  const enable = dialog.getByRole("checkbox", {
    name: "额外发放团队可分配额度",
    exact: true,
  });
  assert(!(await enable.isChecked()), "关闭额外发放后重新打开应保持关闭");
  await enable.check();
  const extra = dialog.getByRole("spinbutton", {
    name: "团队额外额度（美元）",
    exact: true,
  });
  const save = button(dialog, "保存选项组");
  assert(await save.isDisabled(), "额外金额未填全时不能保存");
  for (const [i, value] of ["500", "1000", "0"].entries())
    await extra.nth(i).fill(value);
  const personal = dialog
    .getByRole("spinbutton", { name: "网关额度（美元）", exact: true })
    .first();
  await personal.fill("800");
  assert.equal(await extra.first().inputValue(), "500");
  await dialog.getByText("个人与团队合计 $1,300", { exact: true }).waitFor();
  await personal.fill("1000");
  await shot(admin, "team-extra-zh");
  await write(admin, save, "/cycle-studio", "template");
  await dialog.getByRole("searchbox").fill("研发通用");
  await dialog
    .getByRole("columnheader", { name: "团队额外额度", exact: true })
    .waitFor();
  await dialog.getByRole("row", { name: /网关与报销.*500.*1,000/ }).waitFor();
  await shot(admin, "team-extra-list");
  const on = (await view()).templates.find((t) => t.name === "研发通用");
  assert.deepEqual(
    on.spec.options.map((o) => o.pool_usd),
    [1500, 1500, 0],
    "只在保存时将个人与额外金额合计一次",
  );
  plans.dev = on.id;
  await admin.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  ok(
    "中英文管理选项可回显历史差额、取消额外发放、拦截负数和空值，重新保存后额度合计保持不变",
  );
}

/** 在新月度组织中发布问卷和不同月份的方案，验证任务切换、实名作答、默认、补发及真实网关结算。
 * env 提供隔离浏览器与后台访问器，参与人已在上一阶段获发 120。复用审批人授权与预览检查来验证改选时再次校验。
 * 所有写入仅落入本轮专属测试库，外层负责清理。 */
async function checkPlans(
  env,
  {
    admin,
    employee,
    lead,
    final,
    issue,
    vote,
    balance,
    month,
    apply,
    setReviewerExpiry,
    deniedPreview,
    manager,
  },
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
    uiPrefix,
    tokens,
    expectedLocalReply,
  } = env;
  // 只更换入口显示名，沿用原链接、页面和新建方案操作。复用真实登录会话并核对语言切换后的标题。
  // 当前页面的面包屑也有同名链接，按同组的个人填报入口定位侧栏，避免依赖两个导航的排列顺序。
  const sidebar = admin.getByRole("navigation").filter({
    has: admin.getByRole("link", { name: /^(我的填报|My submissions)$/ }),
  });
  const plansLink = sidebar.getByRole("link", {
    name: "预算管理",
    exact: true,
  });
  await plansLink.waitFor();
  assert.equal(
    await plansLink.getAttribute("href"),
    uiPrefix + "/quota-plans",
    "预算管理应沿用已有方案地址",
  );
  await plansLink.click();
  await admin.getByRole("heading", { name: "预算管理", exact: true }).waitFor();
  await button(admin, "新建方案").waitFor();
  assert.equal(await button(admin, "管理周期").count(), 0);
  await button(admin, "管理人员").waitFor();
  await button(admin, "管理选项").waitFor();
  await checkExtraCredits(admin, env);
  await checkOptionLayout(admin, env);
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
    // 独立开关都默认关闭。问卷不出现资金配置，此次仅对额度方案开启改选以走后续完整链路。
    const allowChange = editor.getByRole("switch", { name: "允许截止后改选" });
    const allowZero = editor.getByRole("switch", {
      name: "允许网关额度为 0 的员工申请提额",
    });
    if (survey) {
      assert.equal((await allowChange.count()) + (await allowZero.count()), 0);
    } else {
      assert.equal(await allowChange.isChecked(), false);
      assert.equal(await allowZero.isChecked(), false);
      await allowChange.click();
    }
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
    if (!survey) {
      assert.equal(await review.getByText("达到组织月度预警值").count(), 0);
      assert.equal(draft.allow_change, true);
      assert.equal(!!draft.allow_zero_increase, false);
      assert.deepEqual(
        draft.options.map((o) => o.pool_usd),
        [1500, 1500, 0],
        "复用后方案必须沿用正确的合计",
      );
      await review.getByText("选项预览", { exact: true }).waitFor();
      await review.getByText("团队额外额度", { exact: true }).first().waitFor();
    }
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
    url + uiPrefix + "/monthly-forms?organization_id=" + org + "&form_id=" + live.id,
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
  await admin
    .getByRole("heading", { name: "Budget management", exact: true })
    .waitFor();
  await sidebar
    .getByRole("link", { name: "Budget management", exact: true })
    .waitFor();
  await shot(admin, "monthly-list-en");
  await admin.reload();
  await button(admin, "New plan").waitFor();
  await button(admin, "中文").click();
  await button(admin, "新建方案").waitFor();
  // 第四份任务模拟员工积累历史记录；完整列表能打开任意一份，并且每项只出现一次。
  const extra = await publish(
    "survey",
    "代码助手与知识检索工具使用意向",
    false,
  );
  await employee.reload();
  const all = tasks.getByRole("combobox", { name: "填报任务", exact: true });
  await all.getByRole("option").nth(3).waitFor({ state: "attached" });
  assert.equal(await all.getByRole("option").count(), 4);
  assert.equal(await tasks.getByRole("button").count(), 0);
  await all.selectOption(extra.id);
  await employee
    .getByRole("heading", { name: extra.title, exact: true })
    .waitFor();
  assert.equal(await all.inputValue(), extra.id);
  await all.click();
  await shot(employee, "tasks-expanded");
  await employee.keyboard.press("Escape");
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
  const notices = (await api("dev", "/notifications?type=monthly&limit=100&offset=0")).items;
  for (const event of ["published", "issued"]) {
    assert.equal(notices.filter((r) => r.data.event === event && r.data.target === live.id).length, 1);
  }
  ok("员工分别收到一条发布和一条真实到账消息");
  // 直发、个人提额和刚生效的方案形成多页真实流水；翻页只改变可见明细，后台可用额不变。
  assert(active.mine.length > 3, "需至少四笔真实额度");
  await employee.reload();
  await employee.getByText("额度明细", {exact:true}).click();
  const ledger = employee.getByRole("navigation", {name:"分页", exact:true});
  await button(ledger, "下一页").click();
  await ledger.getByText(/第 2 \/ /).waitFor();
  await shot(employee, "wallet-page-two");
  await button(ledger, "上一页").click();
  assert.equal((await view("dev")).wallet.available,620);
  await employee.getByText("额度明细", {exact:true}).click();
  ok("额度明细翻页后可回退，不影响可用额度");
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
    url + uiPrefix + "/quota-plans?organization_id=" + org + "&form_id=" + live.id,
  );
  const [download] = await Promise.all([
    admin.waitForEvent("download"),
    button(admin, "导出额度使用明细（.xlsx）").click(),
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
    url + uiPrefix + "/teams?organization_id=" + org + "&pool=" + teams.dev,
  );
  // 通用再分配不能花掉专项余额；同一方案另一名成员申请并获批后，只剩两百可分配。
  await env.act(
    "admin",
    "grant",
    {
      member: ids.dev,
      team: teams.dev,
      amount: 2345,
      month,
      funding: "team",
      reason: "核对余额隔离",
    },
    true,
  );
  const personal = await env.act("late", "submit", {
    kind: "increase",
    form: live.id,
    amount: 2300,
    reason: "研究用量",
  });
  await lead.goto(url + uiPrefix + "/quota-requests");
  await vote(lead);
  assert.equal(
    (await view("late")).tickets.find((t) => t.id === personal.id).state,
    "applied",
  );
  assert.equal(await balance(), 245);
  assert.equal(
    (await view("dev")).wallet.mine.find((p) => p.form === live.id)
      .plan_available,
    200,
  );
  await employee.reload();
  await employee.getByText("申请改选", { exact: true }).first().click();
  await employee
    .getByRole("radio", { name: /仅报销/ })
    .filter({ visible: true })
    .last()
    .check();
  await employee.getByText(/团队可分配额度还差 .*800/).waitFor();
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
  // 审批给同一份发布补足缺口，通用余额保持不变。
  const teamTicket = await env.act("late", "submit", {
    kind: "department",
    form: live.id,
    team: teams.dev,
    amount: 800,
    reason: "补充本计划可分配额度",
  });
  await lead.reload();
  await vote(lead);
  await final.reload();
  await vote(final);
  assert.equal(
    (await view("late")).tickets.find((t) => t.id === teamTicket.id).state,
    "applied",
  );
  assert.equal(
    (await view("dev")).wallet.mine.find((p) => p.form === live.id)
      .plan_available,
    1000,
  );
  await employee.reload();
  await employee.getByText("申请改选", { exact: true }).first().click();
  await employee
    .getByRole("radio", { name: /公司网关/ })
    .filter({ visible: true })
    .last()
    .check();
  await employee.getByLabel("操作说明（必填）").last().fill("新增研发需求");
  // 即使上一轮预览成功，复核人的资格随后失效也必须隐藏旧路径。查错后无需重填改选理由。
  const preview = button(employee, "审批路径预览").last();
  const changeSubmit = button(employee, "提交申请").last();
  const changePath = await write(employee, preview, "/cycle-studio", "preview");
  assert.equal(changePath.path.length, 1);
  assert.deepEqual(changePath.path[0].approver_names, ["郑经理"]);
  await setReviewerExpiry(true);
  await Promise.all([deniedPreview("change", 1), preview.click()]);
  const changeNotice = employee
    .getByRole("alert")
    .filter({ hasText: /郑经理.*授权已到期/ });
  await changeNotice
    .getByText("第 1 步「确认本期额度」", { exact: true })
    .waitFor();
  assert(await changeSubmit.isDisabled());
  assert.equal(
    await employee.getByText("郑经理", { exact: true }).count(),
    0,
    "新预览失败后不应展示已过期路径",
  );
  await changeNotice.scrollIntoViewIfNeeded();
  await shot(employee, "change-review-expired");
  await setReviewerExpiry(false);
  // 复现旧版三级改选。额度管理员只获发放权，不能仅凭角色名称当成审批人。
  const adminId = (await api("admin", "/user/info")).user_info.user_id;
  assert(adminId, "缺少合成的终审账号");
  const former = await env.act("admin", "template", {
    name: "三级方案改选审批",
    kind: "flow",
    spec: {
      steps: [
        { name: "主管初审", mode: "single", reviewers: [ids.lead] },
        { name: "额度复核", mode: "single", reviewers: [ids.budget] },
        { name: "管理员终审", mode: "single", reviewers: [adminId] },
      ],
    },
  });
  const localRule = (await view()).links.find(
    (link) => link.scope === "form:" + live.id && link.trigger === "change",
  );
  await env.act("admin", "link", {
    kind: "change",
    form: live.id,
    previous: localRule?.template || "",
    template: former.id,
  });
  await Promise.all([
    deniedPreview("change", 2, "budget", "missing_permission"),
    preview.click(),
  ]);
  const denied = employee
    .getByRole("alert")
    .filter({ hasText: /许老师.*缺少「办理分派的审批」权限/ });
  await denied.getByText("第 2 步「额度复核」", { exact: true }).waitFor();
  assert(await changeSubmit.isDisabled());
  await denied.scrollIntoViewIfNeeded();
  await shot(employee, "change-review-issue-zh");
  assert.equal(
    (await view("dev")).tickets.some(
      (t) => t.kind === "change" && t.form === live.id,
    ),
    false,
  );
  ok(
    "旧版三级方案改选按人员与角色复现，准确指出第 2 步额度复核的许老师缺少办理分派的审批权限",
  );
  // 同名修订只应用于后续新申请。用户重查时不切换答卷，验证按最新版重新选人。
  await env.act("admin", "template", {
    name: "三级方案改选审批",
    kind: "flow",
    version: 1,
    spec: {
      steps: [
        { name: "主管初审", mode: "single", reviewers: [ids.lead] },
        { name: "经理复核", mode: "single", reviewers: [ids.final] },
        { name: "主管终审", mode: "single", reviewers: [ids.lead] },
      ],
    },
  });
  const corrected = await write(employee, preview, "/cycle-studio", "preview");
  assert.deepEqual(
    corrected.path.map((step) => step.approver_names),
    [["陈主管"], ["郑经理"], ["陈主管"]],
  );
  await denied.waitFor({ state: "hidden" });
  assert.equal(
    await employee.getByLabel("操作说明（必填）").last().inputValue(),
    "新增研发需求",
  );
  ok(
    "方案改选可主动重查审批路径，失败时移除旧成功路径，修复授权后保留输入继续提交",
  );
  await changeSubmit.scrollIntoViewIfNeeded();
  await shot(employee, "change-review-corrected");
  const changeTicket = await write(
    employee,
    changeSubmit,
    "/cycle-studio",
    "submit",
  );
  for (const [index, reviewer] of [manager, final, manager].entries()) {
    await reviewer.reload();
    const before = await view("dev");
    assert.equal(
      before.tickets.find((t) => t.id === changeTicket.id).payload.index,
      index,
    );
    assert.equal(
      before.wallet.mine.find((r) => r.title === live.title).personal,
      500,
      "终审前不能提前发放改选差额",
    );
    await vote(reviewer);
  }
  assert.equal(
    (await view("dev")).tickets.find((t) => t.id === changeTicket.id).state,
    "applied",
  );
  ok("方案改选修订为陈主管、郑经理、陈主管，按三个独立节点通过后生效");
  assert.equal(await balance(), 545);
  assert.equal(
    (await view("dev")).wallet.mine.find((r) => r.title === live.title)
      .personal,
    1000,
  );
  ok(
    "改选前同时核验团队和个人，余额不足不留单，余额足够经审批后只更新目标方案",
  );
  await employee.reload();
  const pending = await apply(employee, 200, false, live.id);
  assert.equal((await view("dev")).tickets.find((t) => t.id === pending)?.form, live.id);
  assert.equal(await balance(), 345);
  await api("admin", "/team/member_delete", {
    team_id: teams.dev,
    user_id: ids.dev,
  });
  await api("admin", "/team/member_add", {
    team_id: teams.ops,
    member: { user_email: env.accounts.dev.email, role: "member" },
  });
  assert.equal(await balance(), 545);
  const after = await view("dev");
  assert.equal(after.wallet.team, teams.ops);
  assert.equal(after.wallet.requestable, 0);
  assert.equal(
    after.tickets.find((t) => t.id === pending)?.state,
    "transferred",
  );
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
  await employee.getByRole("region", { name: "研发项目额度", exact: true }).waitFor();
  assert.equal(await button(employee, "申请个人提额").count(), 0);
  assert.equal(await button(employee, "申请提额").count(), 0);
  await shot(employee, "transfer-request");
  ok(
    "转岗后旧单失效，原团队可继续分配，使用新团队密钥仍能扣原有余额且费用归原团队",
  );
  // 网关已经进行过消费，批量编辑也必须按用户接口的月度标记阻止修改旧预算，不能把账面投影作为可输入上限。
  await admin.goto(url + uiPrefix + "/users");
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
  // 用前述真实申请核对翻页大小与末页回退，切换标签应清除旧页码，不增加任何申请。
  await admin.goto(url + uiPrefix + "/quota-requests");
  await button(admin, "全部").click();
  const count = (await view()).tickets.length;
  assert(count > 5, "分页验收必须包含超过五份单据");
  await admin.getByText("共 " + count + " 条 · 第 1 / " + Math.ceil(count / 5) + " 页").waitFor();
  await button(admin, "下一页").click();
  await admin.getByText(/第 2 \/ /).waitFor();
  await shot(admin, "approval-page-two");
  await button(admin, "我的申请").click();
  await button(admin, "全部").click();
  assert(await button(admin, "上一页").isDisabled());
  ok("审批列表每页五项，切换视图回到首页");

}
