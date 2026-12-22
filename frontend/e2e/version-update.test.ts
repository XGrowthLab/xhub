import { expect, test, type Page } from "@playwright/test";
import { copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GATEWAY, loginAdmin, sessionBearer, stableGoto } from "./helpers";

/** 访问实际替换的两个 Compose 服务并核对版本，无拦截请求或模拟响应。 */
async function expectRunningVersions(page: Page, version: string) {
  for (const url of [process.env.E2E_VERSION_GATEWAY_URL, process.env.E2E_VERSION_CONSOLE_URL]) {
    expect(url).toBeTruthy();
    const response = await page.request.get(url!);
    expect(response.status()).toBe(200);
    expect(await response.text()).toBe(version);
  }
}

/** 在隔离仓库拒绝控制台摘要时从真实页面升级。核对管理接口、双语提示和未切换的两份镜像，恢复正常清单供后续重试。 */
async function expectPullDenied(page: Page, feed: string, baseVersion: string) {
  copyFileSync(join(dirname(feed), "denied.json"), feed);
  await page.getByRole("button", { name: "检查更新", exact: true }).click();
  await page.getByRole("button", { name: "立即更新", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "确认执行", exact: true }).click();
  const alert = page.getByRole("alert").filter({ hasText: "镜像仓库拒绝拉取控制台镜像" });
  await expect(alert).toBeVisible({ timeout: 30000 });
  await expect(alert).toContainText("Docker 登录凭据");
  await expect(alert).toContainText(`仍在运行 ${baseVersion}`);
  const status = await page.request.get(GATEWAY + "/admin/version-update", {
    headers: { Authorization: "Bearer " + await sessionBearer(page) },
  });
  expect(status.status()).toBe(200);
  const body = await status.json();
  expect(body).toMatchObject({ current: baseVersion, stage: "failed", error: "prepare_failed" });
  expect(body.preparation).toEqual({ service: "console", reason: "registry_auth" });
  await expectRunningVersions(page, baseVersion);
  await page.reload();
  await page.getByRole("button", { name: "English", exact: true }).click();
  await page.getByRole("tab", { name: "Version updates", exact: true }).click();
  const translated = page.getByRole("alert").filter({ hasText: "The registry denied access to the console image" });
  await expect(translated).toContainText(`Still running ${baseVersion}`);
  await expect(translated).not.toContainText("sha256:");
  await page.getByRole("button", { name: "中文", exact: true }).click();
  await page.getByRole("tab", { name: "版本更新", exact: true }).click();
  copyFileSync(join(dirname(feed), "update.json"), feed);
  await page.getByRole("button", { name: "检查更新", exact: true }).click();
  await expect(alert).toBeHidden();
}

/** 真实浏览器经网关及 Unix 执行器切换渠道。验证缓存说明的安全链接、迁移拦截、窄屏布局和拒绝拉取时旧服务保留，修复后可升级和回退，数据库标识不兼容时禁用。
 * 扩展场景核对管理接口、备份确认、取消与实际切换的双语流程，确保不提供跨结构回退。动态清单由本地 Registry 提供。
 * 需要 version_update_fixture.py 运行；脚本负责回收 Compose、镜像和状态文件。
 */
test("version update switches both application images and restores a failed release", async ({ page }) => {
  test.skip(process.env.E2E_VERSION_UPDATE !== "1", "requires independent Compose and release fixtures");
  test.setTimeout(150000);
  const baseVersion = process.env.E2E_VERSION_BASE!;
  expect(baseVersion).toBeTruthy();
  // Node 的直接 HTTP 探针不使用浏览器的测试域名映射，调用执行器同样使用的回环地址。
  const consolePort = process.env.E2E_UI_PORT ?? "3100";
  const consoleLogin = await page.request.get(`http://127.0.0.1:${consolePort}/login`, { maxRedirects: 0 });
  expect(consoleLogin.status()).toBe(200);
  await loginAdmin(page);
  await stableGoto(page, "/admin-panel");
  await page.getByRole("tab", { name: "版本更新", exact: true }).click();
  await expect(page.getByText(baseVersion, { exact: true })).toBeVisible();
  const feed = process.env.E2E_VERSION_FEED!;
  if (process.env.E2E_VERSION_CACHED_NOTES === "1") {
    // 启动后从执行器读取真实缓存。核对跨版本原因与可访问说明，切回正式版清除候选，不操作线上发布。
    const panel = page.getByRole("tabpanel", { name: "版本更新" });
    const update = panel.getByRole("button", { name: "立即更新" });
    await expect(update).toBeDisabled();
    await expect(update).toHaveAccessibleDescription(new RegExp(baseVersion + " 到 v0.1.0-beta.7 的数据库迁移"));
    await panel.getByText("查看发布说明").click();
    await expect(panel.getByRole("link", { name: "查看合并请求 #431" })).toHaveAttribute(
      "href",
      "https://github.com/XGrowthLab/xhub/pull/431",
    );
    await expect(panel.getByRole("link", { name: "查看完整变更" })).toBeVisible();
    await expect(panel.getByText(/Improve billing accuracy/)).toBeVisible();
    await expect(panel).not.toContainText("##");
    await expectRunningVersions(page, baseVersion);
    const shots = process.env.E2E_SHOTS;
    if (shots) await panel.screenshot({ path: join(shots, "version-zh.png"), animations: "disabled" });
    const size = page.viewportSize()!;
    await page.setViewportSize({ width: 390, height: 1560 });
    // 视口收窄时全局侧栏有收起动画，等正文回到稳定宽度后再检查溢出。
    await expect
      .poll(() =>
        panel.evaluate(
          (el) =>
            el.clientWidth >= 260 &&
            el.scrollWidth <= el.clientWidth &&
            el.getBoundingClientRect().right <= window.innerWidth,
        ),
      )
      .toBe(true);
    if (shots) await panel.screenshot({ path: join(shots, "version-mobile.png"), animations: "disabled" });
    await page.setViewportSize(size);
    await panel.getByRole("button", { name: "切换到正式版渠道" }).click();
    await expect(panel.getByText("查看发布说明")).toHaveCount(0);
  }
  await expect(page.getByText("正式版渠道", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "检查更新", exact: true }).click();
  await expect(page.getByText("当前渠道没有更新版本。")).toBeVisible();
  await page.getByRole("button", { name: "切换到测试版渠道", exact: true }).click();
  await expect(page.getByText("测试版渠道", { exact: true })).toBeVisible();
  await expect(page.getByText("当前渠道没有更新版本。")).toBeHidden();
  copyFileSync(join(dirname(feed), "invalid.json"), feed);
  await page.getByRole("button", { name: "检查更新", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "检查更新失败，请检查发布源和运行中的镜像。" })).toBeVisible();
  await expectRunningVersions(page, baseVersion);
  copyFileSync(join(dirname(feed), "update.json"), feed);
  // 直接使用真实执行器批准的来源标签。取消不得换镜像，扩展成功后不提供会忽略新周期规则的回退。
  if (process.env.E2E_VERSION_EXPANSION === "1") {
    await page.getByRole("button", { name: "检查更新", exact: true }).click();
    const apply = page.getByRole("button", { name: "立即更新", exact: true });
    await expect(apply).toHaveAccessibleDescription(/自动补齐数据库结构/);
    // 当前页必须与已校验的清单一致，避免只改按钮样式却仍被执行器拒绝。
    const status = await page.request.get(GATEWAY + "/admin/version-update", {
      headers: { Authorization: "Bearer " + await sessionBearer(page) },
    });
    expect(status.status()).toBe(200);
    expect(await status.json()).toMatchObject({
      current: baseVersion,
      candidate: { version: process.env.E2E_VERSION_TARGET, compatible: true, database_expansion: true },
    });
    await apply.click();
    await expect(page.getByRole("dialog")).toHaveAccessibleDescription(/备份/);
    await page.getByRole("button", { name: "取消", exact: true }).click();
    await expectRunningVersions(page, baseVersion);
    await page.getByRole("button", { name: "English", exact: true }).click();
    await page.getByRole("tab", { name: "Version updates", exact: true }).click();
    const button = page.getByRole("button", { name: "Update now", exact: true });
    await expect(button).toHaveAccessibleDescription(/cannot roll back/);
    await button.click();
    await page.getByRole("dialog").getByRole("button", { name: "Confirm", exact: true }).click();
    const expandedVersion=process.env.E2E_VERSION_TARGET!;
    await expect(page.getByText(`Operation complete. Current version ${expandedVersion}.`, { exact: true })).toBeVisible({ timeout: 30000 });
    await expectRunningVersions(page, expandedVersion);
    await expect(page.getByRole("button", { name: "Roll back", exact: true })).toHaveCount(0);
    return;
  }
  await page.getByRole("button", { name: "检查更新", exact: true }).click();
  await expect(page.getByRole("heading", { name: /可更新到 v0\.1\.0-beta\.5/ })).toBeVisible();
  await expect(page.getByText("测试版", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "切换到正式版渠道", exact: true }).click();
  await expect(page.getByRole("heading", { name: /可更新到 v0\.1\.0-beta\.5/ })).toBeHidden();
  await page.getByRole("button", { name: "切换到测试版渠道", exact: true }).click();
  await expect(page.getByText("测试版渠道", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "检查更新", exact: true }).click();

  // 旧执行器只返回通用错误，保留原有旧版回归，不要求它上报新增字段。
  if (baseVersion === "v0.1.0-beta.4") {
    await expectPullDenied(page, feed, baseVersion);
  }
  const update = page.getByRole("button", { name: "立即更新", exact: true });
  await expect(update).toBeEnabled();
  await update.click();
  const confirmation = page.getByRole("dialog", { name: "更新到 v0.1.0-beta.5" });
  await confirmation.getByRole("button", { name: "取消", exact: true }).click();
  await expect(confirmation).toBeHidden();
  await expectRunningVersions(page, baseVersion);
  await update.click();
  await confirmation.getByRole("button", { name: "确认执行", exact: true }).click();
  await expect(page.getByText("操作完成，当前版本 v0.1.0-beta.5", { exact: true })).toBeVisible({ timeout: 30000 });
  await expectRunningVersions(page, "v0.1.0-beta.5");

  await page.reload();
  await page.getByRole("button", { name: "English", exact: true }).click();
  await page.getByRole("tab", { name: "Version updates", exact: true }).click();
  await expect(page.getByRole("button", { name: "Switch to stable channel", exact: true })).toBeVisible();
  await expect(page.getByText("Operation complete. Current version v0.1.0-beta.5.", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Roll back", exact: true }).click();
  await page.getByRole("dialog", { name: `Roll back to ${baseVersion}` }).getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(page.getByText(`Operation complete. Current version ${baseVersion}.`, { exact: true })).toBeVisible({ timeout: 30000 });
  await expectRunningVersions(page, baseVersion);

  copyFileSync(join(dirname(feed), "incompatible.json"), feed);
  const check = page.getByRole("button", { name: "Check for updates", exact: true });
  await check.click();
  await expect(page.getByRole("heading", { name: /New release v0\.1\.0-beta\.7/ })).toBeVisible();
  await expect(page.getByText(/Automatic migration has not been verified/)).toBeVisible();
  await expect(page.getByRole("button", {name:"Update now"})).toHaveAccessibleDescription(/Back up the database/);
  if (process.env.E2E_SHOTS) {
    await page.getByRole("tabpanel", { name: "Version updates" }).screenshot({
      path: join(process.env.E2E_SHOTS, "version-en.png"), animations: "disabled",
    });
  }
  await expectRunningVersions(page, baseVersion);
  await expect(page.getByRole("button", { name: "Update now", exact: true })).toBeDisabled();

  copyFileSync(join(dirname(feed), "broken.json"), feed);
  await check.click();
  await expect(page.getByRole("heading", { name: /Update to v0\.1\.0-beta\.6 available/ })).toBeVisible();
  await page.getByRole("button", { name: "Update now", exact: true }).click();
  await page.getByRole("dialog", { name: "Update to v0.1.0-beta.6" }).getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(page.getByRole("alert").filter({ hasText: "The new version failed its health checks. The original version was restored." })).toBeVisible({ timeout: 40000 });
  await expectRunningVersions(page, baseVersion);
});
