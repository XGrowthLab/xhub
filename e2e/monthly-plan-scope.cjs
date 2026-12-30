const assert = require("node:assert/strict");

/** 在已核实的空库验收多次定向发放。env 是 monthly-studio 的真实页面、会话和只在本地生效的计费替身。
 * 从编辑器发布到跨团队到账、申请、审批、扣费及撤权，金额均从同源只读接口核对。失败直接抛错，外层关闭浏览器并销毁独立库。 */
module.exports = async function monthlyPlanScope(env) {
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
    org,
    teams,
    ids,
    url,
    uiPrefix,
    choices,
    tokens,
  } = env;
  const teamsPath = "teams?organization_id=" + org + "&pool=";
  const dialog = (page, title) =>
    page.getByRole("dialog", { name: title, exact: true });
  await act("admin", "enable_monthly", {});
  await api("admin", "/team/member_update", {
    team_id: teams.dev,
    user_id: ids.late,
    role: "admin",
  });
  // 管理员账号也在研发团队内，用或签确认普通团队管理员的隐式权限生效，与组织复核人完全分离。
  const teamFlow = await act("admin", "template", {
    kind: "flow",
    name: "所在团队复核",
    spec: { steps: [{ name: "确认申请", mode: "any", lead: true }] },
  });
  await act("admin", "link", {
    kind: "increase",
    previous: env.single,
    template: teamFlow.id,
  });
  const group = await act("admin", "template", {
    kind: "plan",
    name: "工具使用选项",
    spec: { options: choices.dev, default: "B" },
  });
  // 另建两份未关联的审批模板，使五张卡片复现同一页内单步与多步骤混排，不能改变当前关联。
  for (const count of [2, 3]) {
    await act("admin", "template", {
      kind: "flow",
      name: count === 2 ? "双人分步复核" : "分级审批",
      spec: {
        steps: ["主管初审", "经理复核", "终审"]
          .slice(0, count)
          .map((name, i) => ({
            name,
            mode: "single",
            reviewers: [i === 0 ? ids.lead : i === 1 ? ids.final : ids.late],
          })),
      },
    });
  }
  const admin = await pageAs("admin", "quota-plans");
  const dev = await pageAs("dev");
  const supervisor = await pageAs("late", teamsPath + teams.dev);
  const final = await pageAs("final", "quota-requests");
  await admin.goto(url + uiPrefix + "/platform-permissions");
  await button(admin, "创建角色").waitFor();
  await admin.getByText("人事 · 研发收集", { exact: true }).first().waitFor();
  await shot(admin, "scope-roles");
  const search = admin.getByRole("searchbox", {
    name: "搜索角色、成员、团队或权限",
  });
  assert.equal(
    await search.getAttribute("placeholder"),
    "角色、成员、团队或权限",
  );
  await search.fill("小王");
  await admin.getByText("人事 · 研发收集", { exact: true }).first().waitFor();
  assert.equal(await admin.getByText("团队负责人", { exact: true }).count(), 0);
  await search.fill("no matching roles");
  await admin.getByText("找不到匹配的角色", { exact: true }).waitFor();
  await search.clear();
  await checkTab(admin, "角色与授权", true);
  await button(admin, "审批模板").click();
  await admin.getByRole("combobox", { name: "申请类型" }).waitFor();
  await checkTab(admin, "审批模板", true);
  const enabledFlow = admin.getByRole("combobox", {
    name: "审批流程",
    exact: true,
  });
  assert.equal(
    await enabledFlow.inputValue(),
    env.single,
    "应显示当前已生效流程",
  );
  assert.equal(await button(admin, "保存关联").count(), 0);
  const edits = admin.getByRole("button", { name: "编辑模板", exact: true });
  assert.equal(await edits.count(), 5, "五个审批模板不必翻页查找");
  await admin.evaluate(() => document.fonts.ready);
  const positions = await edits.evaluateAll((buttons) =>
    buttons.map((b) => Math.round(b.getBoundingClientRect().top)),
  );
  assert.equal(positions[0], positions[1], "宽屏前两张审批卡应在同一行");
  assert(
    positions[2] > positions[1] &&
      positions[2] === positions[3] &&
      positions[3] === positions[4],
    "后三张审批卡片放在第二行",
  );
  await shot(admin, "scope-templates");
  await admin.setViewportSize({ width: 390, height: 880 });
  await shot(admin, "scope-templates-mobile");
  const narrow = await edits.evaluateAll((buttons) =>
    buttons.map((b) => Math.round(b.getBoundingClientRect().top)),
  );
  assert.equal(new Set(narrow).size, 5, "窄屏审批卡应各占一行");
  await admin.emulateMedia({ reducedMotion: "reduce" });
  await button(admin, "角色与授权").click();
  await checkTab(admin, "角色与授权", false);
  await shot(admin, "scope-roles-mobile");
  await button(admin, "创建角色").click();
  await admin.getByRole("dialog").waitFor();
  await shot(admin, "scope-roles-editor-mobile");
  await button(admin.getByRole("dialog"), "取消").click();
  await button(admin, "审批模板").click();
  await button(admin, "新建审批模板").click();
  const picker = admin.getByRole("group", { name: "审批人", exact: true });
  await picker
    .getByRole("checkbox", { name: /budget@v2/ })
    .waitFor({ state: "attached" });
  assert(
    await picker.evaluate((el) =>
      [el, ...el.querySelectorAll("label,span,small")].every(
        (node) => !node.clientWidth || node.scrollWidth <= node.clientWidth + 1,
      ),
    ),
    "审批人选择中的长邮箱不能被裁掉",
  );
  await button(admin, "English").click();
  await admin.getByText("Review path preview", { exact: true }).waitFor();
  await shot(admin, "scope-flow-editor-en");
  ok(
    "权限与审批横向切换及动效位置、减弱动效、角色编辑和审批模板中英文窄屏布局",
  );
  await button(admin, "中文").click();
  await admin.setViewportSize({ width: 1440, height: 980 });
  await admin.emulateMedia({ reducedMotion: "no-preference" });
  await admin.goto(url + uiPrefix + "/quota-plans");
  const close = Math.ceil((Date.now() + 32000) / 1000) * 1000;
  const start = close + 6000;
  const firstEnd = start + 90000;
  const otherEnd = start + 35 * 86400000;

  /** 从同一选项组在浏览器两次发布不同的自定义方案。参数是标题、零额度提额开关和到期时刻。
   * 核实北京时区、默认关闭、截止与生效相互独立、跨团队预览和名单指纹，返回发布编号，数据跟随验收库回收。 */
  async function publish(title, enabled, end) {
    await button(admin, "新建方案").click();
    const editor = dialog(admin, "新建方案");
    await editor.getByLabel("问题标题", { exact: true }).fill(title);
    await editor
      .getByLabel("截止时间", { exact: true })
      .fill(editorDate(close));
    await button(editor, "自定义日期").click();
    const issue = editor.getByLabel("发放时间", { exact: true });
    const expires = editor.getByLabel("到期时间", { exact: true });
    assert.equal(
      await issue.inputValue(),
      editorDate(close),
      "第一次自定义仅建议在截止时开始",
    );
    assert.equal(
      await expires.inputValue(),
      "",
      "没选月份时，不能从填报月自动带出到期日",
    );
    assert(await button(editor, "核对并发布").isDisabled());
    await issue.fill(editorDate(start));
    await expires.fill(editorDate(start));
    await editor
      .getByRole("alert")
      .filter({ hasText: "到期须晚于发放" })
      .waitFor();
    await expires.fill(editorDate(end));
    await editor
      .getByRole("combobox", { name: "选择选项组", exact: true })
      .selectOption(group.id);
    const toggle = editor.getByRole("switch", {
      name: "允许网关额度为 0 的员工申请提额",
    });
    assert.equal(await toggle.isChecked(), false);
    if (enabled) await toggle.click();
    assert.equal(
      await editor.getByRole("switch", { name: "允许截止后改选" }).isChecked(),
      false,
    );
    assert.equal(
      await editor
        .getByRole("combobox", { name: "方案改选", exact: true })
        .count(),
      0,
    );
    if (enabled) {
      await issue.scrollIntoViewIfNeeded();
      await shot(admin, "scope-dates");
      await toggle.scrollIntoViewIfNeeded();
      await shot(admin, "scope-flags");
    }
    await editor.getByRole("radio", { name: "指定成员", exact: true }).check();
    for (const who of ["dev", "late", "ops"])
      await editor
        .getByRole("checkbox", { name: new RegExp(who + "@v2") })
        .check();
    const draft = (
      await write(admin, button(editor, "核对并发布"), "/monthly-forms")
    ).form;
    const review = dialog(admin, "核对发布内容");
    const preview = review.getByRole("region", { name: "按默认选项预估" });
    await preview
      .getByRole("row", { name: /研发团队.*2 人.*1,000.*2,000.*3,000/ })
      .waitFor();
    await preview
      .getByRole("row", { name: /运营团队.*1 人.*500.*1,000.*1,500/ })
      .waitFor();
    await preview
      .getByRole("row", { name: /合计.*3 人.*1,500.*3,000.*4,500/ })
      .waitFor();
    await preview.scrollIntoViewIfNeeded();
    if (enabled) await shot(admin, "scope-preview");
    const check = admin.waitForRequest((r) => r.url().endsWith("/publish"));
    await write(admin, button(review, "确认发布"), "/publish");
    assert(
      (await check).postDataJSON().audience_key,
      "发布必须带上预览过的团队名单指纹",
    );
    const live = (await api("admin", "/monthly-forms/" + draft.id)).form;
    assert(live.plan_scoped && live.custom_window);
    assert.equal(live.status, "published");
    assert.equal(!!live.allow_change, false);
    assert.equal(!!live.allow_zero_increase, enabled);
    assert.equal(Date.parse(live.period_start), start);
    assert.equal(Date.parse(live.period_end), end);
    assert.deepEqual(
      live.user_ids.slice().sort(),
      [ids.dev, ids.late, ids.ops].sort(),
    );
    await button(admin, "返回方案列表").click();
    return draft.id;
  }
  const closed = await publish("研发与运营 · 专项工具", false, otherEnd);
  const open = await publish("协作工具 · 短期试用", true, firstEnd);
  const task = (id) =>
    url + uiPrefix + "/monthly-forms?organization_id=" + org + "&form_id=" + id;
  for (const form of [closed, open]) {
    await dev.goto(task(form));
    await dev.getByRole("radio", { name: /C ·/ }).check();
    await write(dev, button(dev, "保存选择"), "/response");
  }
  ok(
    "在纽约时区按北京时间发布两份跨团队方案，默认项预估 3 人合计 4500，短期方案独立开启零额度提额",
  );
  // 已关闭改选的两份方案只能按组织或团队设置提额，不能关联没有机会触发的改选审批。
  await admin.goto(url + uiPrefix + "/platform-permissions");
  await button(admin, "审批模板").click();
  const scopeList = admin.getByRole("combobox", { name: "适用范围" });
  await scopeList.waitFor();
  assert.equal(
    await scopeList
      .getByRole("option", { name: /研发与运营|短期试用/ })
      .count(),
    0,
  );
  await act(
    "admin",
    "link",
    { kind: "change", form: closed, template: teamFlow.id },
    true,
  );
  ok("未开启改选的方案不列入审批范围，接口也不接受额外关联");
  assert(Date.now() < close, "验收环境过慢，未能在填写窗口内完成真实填报");
  await sleep(Math.max(1, close + 1000 - Date.now()));
  assert.equal((await view("late")).wallet.available, 0);
  assert(Date.now() < start, "必须在空档内查询");
  ok("填报截止与实际发放中间不发过渡额度");
  /** 读取特定用户真实发放，最多允许 50 秒调度延迟。返回钱包快照，失败只打印场景信息，不显示会话。 */
  async function active(user) {
    for (let i = 0; i < 100; i++) {
      const w = (await view(user)).wallet;
      if (
        w.mine.filter(
          (line) => line.kind === "plan" && line.state === "applied",
        ).length === 2
      )
        return w;
      await sleep(500);
    }
    throw Error(user + " 未按期收到两份方案");
  }
  const me = await active("dev");
  assert.equal(me.available, 0);
  assert.equal(me.requestable, undefined);
  assert.equal(me.mine.find((line) => line.form === open).can_increase, true);
  assert(!me.mine.find((line) => line.form === closed).can_increase);
  for (const who of ["late", "ops"])
    assert.equal((await active(who)).available, 1000);
  const base = {
    kind: "increase",
    team: teams.dev,
    amount: 300,
    reason: "申请临时网关额度",
  };
  for (const form of [closed, ""])
    await act("dev", "submit", { ...base, form }, true);
  await act("dev", "submit", { ...base, form: open, team: teams.ops }, true);
  await act(
    "late",
    "submit",
    { ...base, kind: "change", option: "A", form: closed },
    true,
  );
  await dev.goto(task(closed));
  await dev
    .getByRole("heading", { name: "研发与运营 · 专项工具", exact: true })
    .first()
    .waitFor();
  await shot(dev, "scope-off");
  assert.equal(await button(dev, "申请提额").count(), 0);
  assert.equal(await button(dev, "申请个人提额").count(), 0);
  await dev.goto(task(open));
  // 两份额度并行时只允许在指定方案卡操作，不得从总余额切到另一团队或通用额度。
  const card = dev.getByRole("region", { name: "协作工具 · 短期试用", exact: true });
  await button(card, "申请提额").waitFor();
  assert.equal(await button(dev, "申请个人提额").count(), 0);
  await shot(dev, "scope-plan-action");
  await button(card, "申请提额").click();
  const ask = dialog(dev, "申请个人提额");
  await ask.waitFor();
  assert.equal(await ask.getByRole("combobox", { name: "申请方案" }).count(), 0);
  await ask.getByText("$1,000", { exact: true }).waitFor();
  await ask.getByRole("spinbutton").fill("1100");
  await ask.getByRole("textbox").fill("试用研发工具");
  await ask
    .getByRole("alert")
    .filter({ hasText: /还差 .*100.*团队管理员/ })
    .waitFor();
  assert(await button(ask, "提交申请").isDisabled());
  await shot(dev, "scope-shortfall");
  await ask.getByRole("spinbutton").fill("300");
  const request = await write(
    dev,
    button(ask, "提交申请"),
    "/cycle-studio",
    "submit",
  );
  /** 用授权的后台实时快照核算某团队方案余额。参数为团队与方案编号，找不到直接失败，函数不写入额度。 */
  async function balance(team, form) {
    const plan = (await view()).pools
      .find((p) => p.team === team)
      ?.plans?.find((p) => p.form === form);
    assert(plan, "未找到本次发布的团队额度");
    return plan;
  }
  assert.equal((await balance(teams.dev, open)).held, 300);
  assert.equal((await balance(teams.dev, open)).available, 700);
  assert.equal((await balance(teams.ops, open)).available, 1000);
  assert.equal((await balance(teams.dev, closed)).available, 1000);
  ok(
    "选 C 后仅本方案允许申请，缺口实时阻止提交，暂占 300 不影响运营或研发的另一份方案",
  );

  /** 按可访问名称核对当前团队四项指标，输入登录页面、期望金额和语言。等待真实快照更新，断言失败时输出不符的字段。仅查页面，外层统一关闭。 */
  async function verifyTotals(page, amounts, english = false) {
    const labels = english
      ? [
          "Total team credits",
          "Allocated",
          "Available to allocate",
          "Actual cost",
        ]
      : ["团队总额度", "已分配", "可分配", "实际消费"];
    for (const [index, name] of labels.entries()) {
      const value = page.getByLabel(name, { exact: true });
      await value.waitFor();
      assert.equal(
        (await value.innerText()).trim(),
        amounts[index] + ".00",
        name + " 与团队账本不符",
      );
    }
  }
  await supervisor.reload();
  const onHold = ["$3,000", "$1,000", "$1,700", "$0"];
  await verifyTotals(supervisor, onHold);
  const due = supervisor.getByRole("region", { name: "按方案查看" });
  await due.getByText("最近到期", { exact: true }).click();
  await due.locator("summary").getByText("$1,500.00", { exact: true }).waitFor();
  // 未绑定时按操作权限也不能显示入口。在团队和方案两处检查，再验证接口同样拒绝。
  assert.equal(await button(supervisor, "申请团队提额").count(),0);
  assert.equal(await due.getByText("为此方案提额",{exact:true}).count(),0);
  assert.equal((await view("late")).request_routes.department,undefined);
  await act("late","submit",{kind:"department",team:teams.dev,form:open,amount:10,reason:"未关联测试"},true);
  await shot(supervisor, "scope-team");
  await supervisor.setViewportSize({ width: 375, height: 880 });
  await supervisor
    .getByLabel("团队总额度", { exact: true })
    .scrollIntoViewIfNeeded();
  await shot(supervisor, "scope-team-mobile");
  await button(supervisor, "English").click();
  await verifyTotals(supervisor, onHold, true);
  await shot(supervisor, "scope-team-en");
  await button(supervisor, "中文").click();
  await verifyTotals(supervisor, onHold);
  const lead = await view("late");
  assert.equal(lead.pools.length, 1);
  assert.equal(lead.pools[0].base, 3000);
  assert.equal(lead.pools[0].available, 1700);
  assert.equal(lead.pools[0].team, teams.dev);
  assert(lead.tickets.find((t) => t.id === request.id)?.can_vote);
  assert(!(await view("ops")).tickets.some((t) => t.id === request.id));
  await supervisor.setViewportSize({ width: 1280, height: 950 });
  await supervisor.goto(url + uiPrefix + "/quota-requests");
  const amount = supervisor.getByLabel("实际批准增加额（美元）");
  await amount.fill("200");
  await supervisor.getByText(/差额 .*100 不会自动补发/).waitFor();
  await supervisor.getByLabel("操作说明（必填）").fill("同意试用");
  await shot(supervisor, "scope-review");
  assert.equal(await button(supervisor, "平台特批").count(), 0);
  await supervisor.setViewportSize({ width: 375, height: 920 });
  await shot(supervisor, "review-mobile");
  await supervisor.setViewportSize({ width: 1280, height: 950 });
  await checkTab(supervisor, "待我审批", true);
  await write(
    supervisor,
    button(supervisor, "批准"),
    "/cycle-studio",
    "approve",
  );
  assert.equal((await view("dev")).wallet.available, 200);
  assert.equal((await balance(teams.dev, open)).held, 0);
  assert.equal((await balance(teams.dev, open)).available, 800);
  assert.equal((await balance(teams.dev, open)).assigned, 700);
  assert.equal((await balance(teams.dev, open)).incoming, 1500);
  assert.equal(
    (await api("dev", "/monthly-forms/" + open)).my_entry.option_id,
    "C",
  );
  ok(
    "团队管理员仅看本团队，审批人部分批准 200，另 100 释放，C 与报销说明不变，回收提醒暂占只算一次",
  );
  await act("admin","link",{kind:"department",template:env.single});
  assert((await view("late")).request_routes.department.includes(teams.dev));
  await supervisor.goto(url + uiPrefix + "/" + teamsPath + teams.dev);
  await verifyTotals(supervisor, ["$3,000", "$1,200", "$1,800", "$0"]);
  await shot(supervisor, "scope-balance");
  ok(
    "团队总额度按生效入账叠加，暂占和部分批准只改变可分配与已分配，中英文和窄屏一致",
  );
  const planButton = button(
    supervisor,
    "为研发团队的协作工具 · 短期试用申请团队提额",
  );
  assert.equal((await planButton.innerText()).trim(), "为此方案提额");
  await planButton.click();
  const apply = dialog(supervisor, "申请团队提额");
  await apply.getByRole("spinbutton").fill("120");
  await apply.getByRole("textbox").fill("补充本次方案");
  await shot(supervisor, "scope-team-request");
  const dept = await write(
    supervisor,
    button(apply, "提交申请"),
    "/cycle-studio",
    "submit",
  );
  assert(!(await view("late")).tickets.find((t) => t.id === dept.id)?.can_vote);
  await final.reload();
  await final.getByLabel("操作说明（必填）").fill("确认补充");
  await write(final, button(final, "批准"), "/cycle-studio", "approve");
  assert.equal((await balance(teams.dev, open)).available, 920);
  assert.equal((await balance(teams.ops, open)).available, 1000);
  assert.equal((await balance(teams.dev, closed)).available, 1000);
  assert.equal((await view("dev")).wallet.available, 200);
  ok("指定上级批准团队提额只补指定方案的可分配余额，不自动给个人补差");
  // 本人默认 B 叠加两份额度，用真实虚拟密钥验证先到期先消费，旧额度和方案外未参与人均不能借用。
  const key = await api("late", "/key/generate", {
    team_id: teams.dev,
    key_alias: "expiry-order",
  });
  tokens.probe = key.key || key.token;
  const r = await api("probe", "/v1/chat/completions", {
    model: "gpt-4o-mini",
    messages: [{ role: "user", content: "Verify earliest expiry charging." }],
    max_tokens: 16,
  });
  assert.equal(r.choices[0].message.content, env.expectedLocalReply);
  for (let i = 0; i < 30 && (await balance(teams.dev, open)).used === 0; i++)
    await sleep(300);
  assert((await balance(teams.dev, open)).used > 0);
  assert.equal((await balance(teams.dev, closed)).used, 0);
  assert.equal((await balance(teams.dev, open)).available, 920);
  const pending = await act("dev", "submit", { ...base, form: open });
  await supervisor.goto(url + uiPrefix + "/quota-requests");
  await button(supervisor, "批准").first().waitFor();
  await api("admin", "/team/member_update", {
    team_id: teams.dev,
    user_id: ids.late,
    role: "member",
  });
  // 撤任前的审批链接仍在屏幕上，写接口必须拒绝它，重载后页面也不许再操作。
  await supervisor.getByLabel("操作说明（必填）").first().fill("核对离任权限");
  const denial = supervisor.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/cycle-studio"),
  );
  await button(supervisor, "批准").first().click();
  assert.equal((await denial).status(), 403);
  assert.equal((await balance(teams.dev, open)).held, 300);
  await supervisor.reload();
  await button(supervisor, "我的申请").waitFor();
  assert.equal(await button(supervisor, "批准").count(), 0);
  assert.equal((await view("late")).pools.length, 0);
  await act(
    "late",
    "submit",
    {
      kind: "department",
      form: open,
      team: teams.dev,
      amount: 120,
      reason: "撤权后重试",
    },
    true,
  );
  ok(
    "叠加方案从最先到期一份扣费，不二次扣可分配。撤任后即使旧页面仍打开也不能审批或申请团队提额",
  );
  /** 仅用选中按钮的可访问名查找导航，检验指示器宽度、位置和减弱动效偏好。
   * 参数是页面、选中项和是否允许动画，返回完成的异步断言。只读取布局，无写入或用户设置的修改。 */
  async function checkTab(page, name, motion) {
    const controls = page.getByRole("button", {
      name,
      exact: true,
      pressed: true,
    });
    await sleep(250);
    const bounds = await controls.evaluate((selected) => {
      const el = selected.parentElement;
      const style = getComputedStyle(el, "::before");
      const rect = el.getBoundingClientRect(),
        buttonRect = selected.getBoundingClientRect();
      const offset =
        style.transform === "none"
          ? 0
          : new DOMMatrixReadOnly(style.transform).m41;
      return {
        width: parseFloat(style.width),
        selectedWidth: buttonRect.width,
        dx:
          offset +
          parseFloat(style.left) +
          el.clientLeft +
          rect.x -
          buttonRect.x,
        duration: parseFloat(style.transitionDuration),
      };
    });
    assert(
      Math.abs(bounds.width - bounds.selectedWidth) < 2 &&
        Math.abs(bounds.dx) < 2,
      "指示背景与当前按钮错位 " + JSON.stringify(bounds),
    );
    assert.equal(bounds.duration > 0, motion, "减弱动态效果设置必须生效");
  }
  // 在临时方案自然到期后检查实际回收，绝不通过修改数据库时钟或删除旧记录模拟发放与到期。
  const observer = await pageAs("lead", teamsPath + teams.dev);
  const teamTotal = observer.getByLabel("团队总额度", { exact: true });
  await teamTotal.filter({ hasText: "$3,120" }).waitFor();
  assert.equal((await view("lead")).pools[0].base, 3120);
  await sleep(Math.max(0, firstEnd + 1200 - Date.now()));
  await teamTotal.filter({ hasText: "$1,500" }).waitFor();
  await verifyTotals(observer, ["$1,500", "$500", "$1,000", "$0"]);
  assert.equal((await view("lead")).pools[0].base, 1500);
  await shot(observer, "scope-team-expired");
  ok(
    "团队提额后总额为 3120，短期方案到期后停留页面自动刷新为 1500，剩余方案独立可用",
  );
  const expired = await view("dev");
  assert.equal(expired.wallet.available, 0);
  assert.equal(
    expired.tickets.find((t) => t.id === pending.id)?.state,
    "expired",
  );
  assert.equal((await view("late")).wallet.available, 500);
  assert.equal((await balance(teams.dev, closed)).available, 1000);
  assert.equal(
    (await view()).pools
      .find((r) => r.team === teams.dev)
      .plans.some((r) => r.form === open),
    false,
  );
  await dev.reload();
  await dev
    .getByText("已过期", { exact: true })
    .filter({ visible: true })
    .first()
    .waitFor();
  await dev
    .getByRole("navigation", { name: "填报任务" })
    .getByRole("button", { name: /协作工具.*已过期/ })
    .waitFor();
  await shot(dev, "scope-expired");
  ok("自然到期后待审自动失效，短期方案收回未用个人与团队余额，长方案继续生效");

  // 恢复负责人后以普通团队身份发起本人的个人提额，在原节点自审。不能直接新增团队额度或获得平台权限。
  await api("admin", "/team/member_update", {
    team_id: teams.dev,
    user_id: ids.late,
    role: "admin",
  });
  await supervisor.goto(task(closed));
  await button(supervisor, "申请提额").click();
  const own = dialog(supervisor, "申请个人提额");
  await own.getByRole("spinbutton").fill("25");
  await own.getByRole("textbox").fill("短期研发验证");
  const ownRequest = await write(
    supervisor,
    button(own, "提交申请"),
    "/cycle-studio",
    "submit",
  );
  await supervisor.goto(url + uiPrefix + "/quota-requests");
  await button(supervisor, "待我审批").click();
  await supervisor.getByText("本人可审批", { exact: true }).waitFor();
  await supervisor
    .getByLabel("操作说明（必填）")
    .fill("本人从当前团队额度申请");
  await shot(supervisor, "lead-self");
  await write(
    supervisor,
    button(supervisor, "批准"),
    "/cycle-studio",
    "approve",
  );
  assert.equal((await view("late")).wallet.available, 525);
  assert.equal((await balance(teams.dev, closed)).available, 975);
  assert.equal(
    (await view("late")).tickets.find((t) => t.id === ownRequest.id).state,
    "applied",
  );
  ok("团队管理员用本人身份提额并自审，可分配额减少 25，个人增加 25");
  // 平台本人申请走已配置的指定复核人，不修改审批人，平台单独特批后仅增加目标方案的团队可分配余额。
  const mine = await act("admin", "submit", {
    kind: "department",
    team: teams.dev,
    form: closed,
    amount: 50,
    reason: "平台复核团队补充",
  });
  await admin.goto(
    url + uiPrefix +
      "/quota-requests?organization_id=" +
      org +
      "&request_id=" +
      mine.id,
  );
  await button(admin, "我的申请").click();
  await button(admin, "平台特批").click();
  const decision = dialog(admin, "平台特批");
  await decision.getByText("这是你本人的申请。").waitFor();
  await button(decision, "直接批准").click();
  await decision.getByLabel("特批原因（必填）").fill("已核对团队预算");
  await shot(admin, "platform-self");
  await write(
    admin,
    button(decision, "确认直接批准"),
    "/cycle-studio",
    "override_approve",
  );
  await decision.waitFor({ state: "hidden" });
  const applied = (await view()).tickets.find((t) => t.id === mine.id);
  assert.equal(applied.state, "applied");
  assert.equal(applied.payload.votes[0].action, "override_approve");
  assert.equal((await balance(teams.dev, closed)).available, 1025);
  assert.equal((await view("late")).wallet.available, 525);
  ok("平台本人团队提额跳过指定复核人，目标团队增加 50，个人不变，特批单独记录");
};
