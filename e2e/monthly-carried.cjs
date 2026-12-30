const assert = require("node:assert/strict");

/** 复现旧表默认 A 只结转个人余额、组织未配置流程的场景。env 提供本地账号、时间和真实页面操作。
 * 验证历史分组、管理分页、空入口、双语授权折叠和检索、团队负责人审批与撤权及零额度到账。失败抛错，外层关闭浏览器并回收隔离数据库。 */
module.exports = async function carriedChange(env) {
  const {
    api,
    act,
    view,
    ok,
    pageAs,
    button,
    write,
    org,
    ids,
    teams,
    plans,
    sleep,
    shot,
  } = env;
  const begin = Math.ceil(Date.now() / 1000) * 1000 + 16000;
  const start = new Date(begin).toISOString(),
    end = new Date(begin + 1800000).toISOString();
  const month = new Date(begin + 28800000).toISOString().slice(0, 7);
  await api(
    "admin",
    "/budget-cycles",
    {
      organization_id: org,
      revision: 0,
      enabled: true,
      from_forms: true,
      add_window: true,
      manual_start: start,
      manual_end: end,
      default_budget: 0,
      overrides: [],
      user_ids: [],
      schedule: { day: 0, hour: 0, minute: 0, timezone: "Asia/Shanghai" },
    },
    "PUT",
  );
  const common = {
    organization_id: org,
    revision: 0,
    studio: true,
    team_ids: [teams.dev],
    user_ids: [ids.dev],
    month,
    timezone: "Asia/Shanghai",
    opens_at: new Date(begin - 3600000).toISOString(),
    closes_at: start,
    period_start: start,
    period_end: end,
    options: [{ id: "A", label: "Survey", amount_usd: null }],
    default_option_id: "A",
  };
  const form = (
    await api("admin", "/monthly-forms", {
      ...common,
      title: "旧周期网关",
      plan_id: plans.dev,
    })
  ).form;
  await api("admin", "/monthly-forms/" + form.id + "/publish", {
    revision: form.revision,
    audience_key: form.audience_key,
  });
  for (let i = 0; i < 5; i++) {
    const other = (
      await api("admin", "/monthly-forms", {
        ...common,
        title: "历史问卷 " + i,
        options: [{ id: "A", label: "Only survey", amount_usd: null }],
      })
    ).form;
    await api("admin", "/monthly-forms/" + other.id + "/publish", {
      revision: other.revision,
      audience_key: other.audience_key,
    });
  }
  await sleep(Math.max(1, begin + 500 - Date.now()));
  for (let i = 0; i < 80; i++) {
    if (
      (await view("dev")).rows.some(
        (r) => r.form === form.id && r.state === "applied",
      )
    )
      break;
    await sleep(500);
  }
  assert(
    (await view("dev")).rows.some(
      (r) => r.form === form.id && r.state === "applied",
    ),
  );
  await act("admin", "enable_monthly", {});
  const snap = await view("dev");
  assert.equal(snap.wallet.available, 1000);
  assert.equal(snap.wallet.mine[0].kind, "carried");
  assert.equal(snap.wallet.requestable, 0);
  const dev = await pageAs(
    "dev",
    "monthly-forms?organization_id=" + org + "&form_id=" + form.id,
  );
  const tasks = dev.getByRole("combobox", { name: "填报任务" });
  await tasks.waitFor();
  assert.equal(await tasks.getByRole("option").count(), 6);
  assert.equal(
    await tasks.evaluate((select) => select.options[5].parentElement.label),
    "历史任务（5）",
  );
  // 已生效方案与历史问卷同在一个菜单中，键盘收起不改变选择，弹层不影响提交状态。
  await dev.getByText("方案剩余", { exact: true }).waitFor();
  await tasks.click();
  await shot(dev, "task-menu");
  await dev.keyboard.press("Escape");
  assert.equal(await tasks.inputValue(), form.id);
  const admin = await pageAs("admin", "quota-plans?organization_id=" + org);
  await admin.getByText("共 6 条 · 第 1 / 2 页", { exact: true }).waitFor();
  assert.equal(await admin.getByRole("button", { name: /历史问卷/ }).count(), 4);
  assert.equal(await admin.getByRole("button", { name: /查看历史方案/ }).count(), 0);
  await button(admin, "下一页").click();
  await admin.getByText("共 6 条 · 第 2 / 2 页", { exact: true }).waitFor();
  assert.equal(await admin.getByRole("button", { name: /历史问卷/ }).count(), 1);
  await shot(admin, "plan-history-page");
  const search = admin.getByRole("searchbox", { name: "搜索方案、月份或团队" });
  await search.fill("旧周期网关");
  await admin.getByRole("button", { name: /旧周期网关/ }).waitFor();
  assert.equal(await button(admin, "下一页").count(), 0);
  await search.clear();
  await button(admin, "English").click();
  await admin.getByText("6 records · Page 1 of 2", { exact: true }).waitFor();
  await button(admin, "Next").click();
  await button(admin, "Previous").click();
  await admin.getByRole("button", { name: /旧周期网关/ }).waitFor();
  await admin.context().close();
  ok("当前方案优先，历史问卷与其共用分页，中英文翻页及跨页检索清空后回到首页");
  assert.equal(await dev.getByText("查看原始答卷").count(), 0);
  assert.equal(await dev.getByText("申请改选").count(), 0);
  assert.equal(await button(dev, "申请个人提额").count(), 0);
  ok(
    "旧表结转 $1,000，无配套团队余额。六项任务归类且无重复答卷、无流程时隐藏入口",
  );
  await api("admin", "/team/member_update", {
    team_id: teams.dev,
    user_id: ids.late,
    role: "admin",
  });
  // 负责人只有团队身份，无单独审批角色。接口必须限于本团队，不得赋予通用审批权限。
  const access = (await api("late", "/monthly-forms/context")).organizations.find((o) => o.id === org);
  assert.deepEqual(access.grants.find((p) => p.action === "quota.change.review")?.team_ids, [teams.dev]);
  assert(!access.permissions.includes("quota.review"));
  // 独立创建七份未分配的单团队角色。展开与搜索只作用于界面，最后从接口核实配置未变。
  for (const [name, team] of [
    ["研发审批", teams.dev], ["运营审批", teams.ops],
    ...Array.from({ length: 5 }, (_, i) => ["部门审批 " + i, teams.dev]),
  ]) {
    await api("admin", "/monthly-roles", {
      organization_id: org, revision: 0, name, grants: [{ action: "quota.review", team_ids: [team] }],
    });
  }
  const rolePath = "/monthly-roles?organization_id=" + org;
  const before = (await api("admin", rolePath)).roles;
  const roles = await pageAs("admin", "platform-permissions");
  await roles.getByText(/团队管理员可直接审批/).waitFor();
  const toggle = roles.getByRole("button", { name: /单团队审批角色/ });
  await toggle.waitFor();
  const reviewRole = roles.getByRole("region", { name: "研发审批", exact: true });
  assert.equal(await reviewRole.count(), 0);
  await shot(roles, "roles-compact");
  await toggle.click();
  await roles.getByText("共 7 条 · 第 1 / 2 页", { exact: true }).waitFor();
  await button(roles, "下一页").click();
  await roles.getByText("共 7 条 · 第 2 / 2 页", { exact: true }).waitFor();
  await button(roles, "上一页").click();
  await toggle.click();
  const filter = roles.getByRole("searchbox", { name: "搜索角色、成员、团队或权限" });
  await filter.fill("研发审批");
  await button(reviewRole, "编辑角色").waitFor();
  await filter.clear();
  await button(roles, "English").click();
  await roles.getByRole("button", { name: /Single-team approval roles/ }).waitFor();
  assert.deepEqual((await api("admin", rolePath)).roles, before);
  ok("仅审批的单团队角色双语折叠、独立分页、搜索可直达，角色和授权保持不变");
  await roles.getByText(/Team admins can review personal increases and plan changes/).waitFor();
  await roles.context().close();
  const flow = await act("admin", "template", {
    kind: "flow",
    name: "改选复核",
    spec: {
      steps: [{ name: "一级部门负责人审批", mode: "single", lead: true }],
    },
  });
  await act("admin", "link", {
    kind: "change",
    team: teams.dev,
    template: flow.id,
  });
  // 夹具创建者也在研发团队。单人节点不应随意挑选两人之一，移除夹具管理员席位后再验证唯一负责人。
  const problem = await act(
    "dev",
    "preview",
    { kind: "change", form: form.id, option: "C" },
    true,
  );
  assert.equal(problem, 409);
  const members = (await api("admin", "/team/info?team_id=" + teams.dev))
    .team_info.members_with_roles;
  const creator = members.find(
    (m) => m.user_id !== ids.late && m.user_id !== ids.dev,
  );
  assert(creator?.user_id, "缺少夹具团队创建者");
  await api("admin", "/team/member_update", {
    team_id: teams.dev,
    user_id: creator.user_id,
    role: "member",
  });
  await dev.reload();
  await dev.getByText("申请改选", { exact: true }).click();
  await dev.getByRole("radio", { name: /仅报销/ }).check();
  await dev.getByLabel("操作说明（必填）").fill("本期仅报销");
  await write(dev, button(dev, "审批路径预览"), "/cycle-studio", "preview");
  await dev.getByText("一级部门负责人审批", { exact: false }).first().waitFor();
  await shot(dev, "carried-choice");
  await write(dev, button(dev, "提交申请"), "/cycle-studio", "submit");
  const ticket = (await view("late")).tickets.find((t) => t.kind === "change" && t.can_vote);
  assert(ticket, "本团队负责人未获得待审批的改选");
  // 卸任后重放已打开的审批页面请求必须失败，恢复本人席位后继续原单。
  // 先恢复夹具创建者，保证团队始终至少有一名管理员。已提交申请的审批人仍然是原负责人。
  await api("admin", "/team/member_update", { team_id: teams.dev, user_id: creator.user_id, role: "admin" });
  const member = { team_id: teams.dev, user_id: ids.late };
  await api("admin", "/team/member_update", { ...member, role: "member" });
  assert(!(await view("late")).tickets.some((t) => t.id === ticket.id));
  const vote = { id: ticket.id, version: 1, reason: "卸任后不可审批" };
  assert.equal(await act("late", "approve", vote, true), 403);
  assert.equal((await view("dev")).wallet.available, 1000);
  await api("admin", "/team/member_update", { ...member, role: "admin" });
  ok("团队管理员无需审批角色，卸任后待办消失，旧请求被拒绝且额度不变");
  assert(!(await view("ops")).tickets.some((t) => t.kind === "change"));
  const lead = await pageAs("late", "quota-requests");
  await lead.getByLabel("操作说明（必填）").fill("确认本期只报销");
  await write(lead, button(lead, "批准"), "/cycle-studio", "approve");
  const result = await view("dev");
  assert.equal(result.wallet.available, 0);
  assert(result.rows.some((r) => r.form === form.id && r.option === "C"));
  assert(
    result.tickets.some((t) => t.kind === "change" && t.state === "applied"),
  );
  await dev.reload();
  await dev.getByText("方案剩余", { exact: true }).waitFor();
  await dev.getByText("已改选", { exact: true }).waitFor();
  assert.equal(await dev.getByText("申请改选", { exact: true }).count(), 0);
  assert.match(
    await tasks.evaluate((select) => select.selectedOptions[0].label),
    /已生效/,
  );
  await shot(dev, "carried-result");
  ok("旧表 A 改 C 不误扣 $500，只有本团队负责人审批，通过后个人额度归零");
};
