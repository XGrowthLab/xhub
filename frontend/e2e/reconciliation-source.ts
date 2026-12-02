import { expect, type Page } from "@playwright/test";

/** 在真实页面创建账单源；参数为页面、来源名称和既有供应商名称，返回保存后的来源 ID。
 * 只写本测试隔离库，调用方负责删除来源；与模型真实调用形成完整 UI/后台/数据面验收。 */
export async function createSource(page: Page, name: string, supplier: string, account: string) {
  await page.getByRole("button", { name: "新增数据源", exact: true }).click();
  await page.getByLabel("名称", { exact: true }).fill(name);
  await page.getByLabel("上游账号标识", { exact: true }).fill(account);
  await page.getByLabel("上游 Key 标识（逗号分隔）", { exact: true }).fill("3");
  await page.getByLabel("账期时区", { exact: true }).fill("UTC");
  await page.getByRole("checkbox", { name: supplier, exact: true }).check();
  const response = page.waitForResponse(
    (res) => res.url().endsWith("/reconciliation/sources") && res.request().method() === "POST",
  );
  await page.getByRole("button", { name: "保存数据源", exact: true }).click();
  const saved = await response;
  expect(saved.status(), await saved.text()).toBe(200);
  const id = (await saved.json()).id as string;
  await openCollection(page, "zh-CN", "file");
  return id;
}

/** 切到采集页签并按需展开文件/计划，保留用户填写的日期和文件；调用方负责测试数据清理。 */
export async function openCollection(page: Page, locale: "zh-CN" | "en" = "zh-CN", section?: "file" | "schedule") {
  await page.getByRole("tab", { name: locale === "en" ? "Collection & schedule" : "采集与计划", exact: true }).click();
  if (section) {
    const fileLabel = locale === "en" ? "Import a billing file" : "导入账单文件";
    const scheduleLabel = locale === "en" ? "Daily collection" : "每日采集";
    const label = section === "file" ? fileLabel : scheduleLabel;
    const summary = page.getByText(label, { exact: true }).and(page.locator("summary"));
    if (!(await summary.evaluate((node) => node.parentElement?.hasAttribute("open")))) await summary.click();
  }
}

/** 按请求标识打开单笔侧栏；先显示全部结果，保持金额相同和范围外证据也可定位，不写账务。 */
export async function openFinding(page: Page, identifier: string, locale: "zh-CN" | "en" = "zh-CN", pricing = false) {
  if (await page.getByRole("dialog").count()) await page.keyboard.press("Escape");
  await page.getByRole("tab", { name: locale === "en" ? "Results" : "核对结果", exact: true }).click();
  await page.getByRole("button", { name: locale === "en" ? /^All\s*\d/ : /^全部\s*\d/ }).click();
  await page
    .getByLabel(locale === "en" ? "Filter by model, request, attempt or supplier" : "筛选模型、请求、尝试或供应商", {
      exact: true,
    })
    .fill(identifier);
  await page
    .getByRole("button", { name: locale === "en" ? "View evidence" : "查看证据", exact: true })
    .first()
    .click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  if (pricing)
    await dialog
      .getByRole("tab", { name: locale === "en" ? "Pricing and usage analysis" : "价格与用量分析", exact: true })
      .click();
  return dialog;
}
