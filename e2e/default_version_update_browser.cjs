const assert = require("node:assert/strict");
const { chromium } = require("../frontend/node_modules/playwright");
const { expect } = require("../frontend/node_modules/@playwright/test");

/** 以控制台和网关的隔离地址及可选发布版本运行首装验收，返回完成状态。
 * 使用真实登录、并发模型读取和更新权限检查，任一步失败抛错。只读访问，不写模型，结束关闭浏览器。
 */
async function run(consoleURL, gatewayURL, version) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ locale: "zh-CN" });
    await page.goto(consoleURL + "/ui/login");
    const username = page.getByPlaceholder("请输入用户名");
    await username.fill("admin@xhub.local");
    const password = page.getByPlaceholder("请输入密码");
    await password.fill("admin-pass-1234");
    await password.press("Enter");
    await expect(page.getByRole("link", { name: "管理员设置" })).toBeVisible({ timeout: 20000 });
    await page.goto(consoleURL + "/ui/admin-panel");
    const statusRequest = page.waitForRequest((request) =>
      request.method() === "GET" && new URL(request.url()).pathname.endsWith("/admin/version-update"),
    );
    await page.getByRole("tab", { name: "版本更新", exact: true }).click();
    // 复用这次登录的会话，经同源控制台转发到真实数据面。一次读请求数超过单池上限，
    // 验证排队后仍能完成鉴权并返回模型目录。只记录状态码，不在失败信息中打印凭据或正文。
    const authorization = await (await statusRequest).headerValue("authorization");
    assert.ok(authorization, "管理员登录后未发送会话凭据");
    const modelReads = await Promise.all(Array.from({ length: 32 }, async () => {
      const result = await fetch(new URL("/gw/v1/models", consoleURL), {
        headers: { Authorization: authorization }, redirect: "error", signal: AbortSignal.timeout(15000),
      });
      assert.equal(result.status, 200, "首装并发读取模型目录失败");
      const body = await result.json();
      assert.ok(body.object === "list" && Array.isArray(body.data), "并发模型目录响应不符合协议");
    }));
    const revision = process.env.E2E_BUILD_REVISION;
    const currentBuild = revision ? `main · ${revision.slice(0, 7)}` : "未识别";
    await expect(page.getByText(version || currentBuild, { exact: true })).toBeVisible({ timeout: 20000 });
    if (revision) await expect(page.getByText(currentBuild, { exact: true })).toHaveAttribute("title", revision);
    await expect(page.getByText("正式版渠道", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "切换到测试版渠道", exact: true })).toBeEnabled();
    await page.getByRole("button", { name: "检查更新", exact: true }).click();
    const current = page.getByText("当前渠道没有更新版本。", { exact: true });
    const candidate = page.getByRole("heading", { name: version ? /可更新到 v/ : /渠道最新发布 v/ });
    await expect(current.or(candidate)).toBeVisible({ timeout: 25000 });
    if (!version && await candidate.isVisible()) {
      await expect(page.getByRole("button", { name: "立即更新", exact: true })).toBeDisabled();
    }
    if (revision) {
      await page.getByRole("button", { name: "切换到测试版渠道", exact: true }).click();
      await expect(page.getByText("测试版渠道", { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "检查更新", exact: true }).click();
      await expect(candidate).toBeVisible({ timeout: 25000 });
      const update = page.getByRole("button", { name: "立即更新", exact: true });
      await expect(update).toBeDisabled();
      await expect(update).toHaveAccessibleDescription(/当前部署缺少可回退的发布版本/);
      await expect(page.getByText(/数据库兼容标识不同/)).toHaveCount(0);
      await page.getByRole("button", { name: "切换到正式版渠道", exact: true }).click();
      await expect(page.getByText("正式版渠道", { exact: true })).toBeVisible();
    }
    const unauthorized = await fetch(gatewayURL + "/admin/version-update");
    assert.equal(unauthorized.status, 401);
    await page.getByRole("button", { name: "English", exact: true }).click();
    await page.getByRole("tab", { name: "Version updates", exact: true }).click();
    await expect(page.getByRole("button", { name: "Check for updates", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Switch to beta channel", exact: true })).toBeEnabled();
    console.log(JSON.stringify({ passed: 1, version, revision, authenticatedCheck: true, concurrentModelReads: modelReads.length, anonymousStatus: unauthorized.status, locales: ["zh-CN", "en"] }));
  } finally {
    await browser.close();
  }
}

run(...process.argv.slice(2)).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
