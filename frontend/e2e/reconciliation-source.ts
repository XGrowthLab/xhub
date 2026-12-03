import { expect, type Page } from "@playwright/test";

/** 关闭只读采集记录、采集信息或账单侧栏并等待退出；参数为当前页面，无弹窗时直接返回。
 * 切页、切源及切语言前调用，避免弹窗遮挡外层控件；调用方必须先完成编辑保存，不提交或丢弃未保存表单。 */
export async function closeReconciliationDialog(page: Page) {
  const dialog = page.getByRole("dialog");
  if (await dialog.count()) await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
}

/** 在真实页面创建账单源；参数为页面、来源名称和既有供应商名称，返回保存后的来源 ID。
 * 只写本测试隔离库，调用方负责删除来源；与模型真实调用形成完整 UI/后台/数据面验收。 */
export async function createSource(page: Page, name: string, supplier: string, account: string) {
  await page.getByRole("button", { name: "新增数据源", exact: true }).click();
  await page.getByLabel("名称", { exact: true }).fill(name);
  await page.getByLabel("平台用户 ID", { exact: true }).fill(account);
  await page.getByLabel("账单 Key 编号（可选）", { exact: true }).fill("3");
  await page.getByText("高级设置", { exact: true }).click();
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

/** 先关闭已打开的只读详情，再切采集页签并按需展开文件/计划；日期和文件保留，调用方负责测试数据清理。 */
export async function openCollection(page: Page, locale: "zh-CN" | "en" = "zh-CN", section?: "file" | "schedule") {
  await closeReconciliationDialog(page);
  await page.getByRole("tab", { name: locale === "en" ? "Collection & schedule" : "采集与计划", exact: true }).click();
  if (section) {
    const fileLabel = locale === "en" ? "Import a billing file" : "导入账单文件";
    const scheduleLabel = locale === "en" ? "Daily collection" : "每日采集";
    const label = section === "file" ? fileLabel : scheduleLabel;
    const summary = page.getByText(label, { exact: true }).and(page.locator("summary"));
    if (!(await summary.evaluate((node) => node.parentElement?.hasAttribute("open")))) await summary.click();
  }
}

/** 显式展开历史采集入口并可选打开快照；参数为页面、语言、目标ID和是否读取明细。
 * viewSnapshot=false 时保留历史弹窗供断言，调用方切语言或来源前须显式关闭；true 时读取后回到结果页。
 * 不能把没有完整自然账期的旧快照冒充日/月结果；读取正式接口，无账务写入。 */
export async function openHistory(page: Page, locale: "zh-CN" | "en" = "zh-CN", runID?: string, viewSnapshot = true) {
  const en = locale === "en";
  await closeReconciliationDialog(page);
  await page.getByRole("tab", { name: en ? "Results" : "核对结果", exact: true }).click();
  await page.getByRole("button", { name: en ? "Saved collections" : "采集记录", exact: true }).click();
  if (!viewSnapshot) return;
  const button = page.getByRole("button", { name: en ? "View selected snapshot" : "查看所选记录", exact: true });
  await expect(button).toBeEnabled();
  const selector = page.getByRole("combobox", { name: en ? "Reconciliation runs" : "对账批次", exact: true });
  const selected = await selector.inputValue();
  const targetID = runID || selected || (await selector.getByRole("option").nth(1).getAttribute("value"));
  expect(targetID, "历史入口应有明确的持久化快照标识").toBeTruthy();
  const response = page.waitForResponse(
    (res) => res.url().endsWith(`/reconciliation/runs/${targetID}`) && res.request().method() === "GET",
  );
  if (runID && selected !== runID) await selector.selectOption(runID);
  await button.click();
  const result = await response;
  expect(result.status(), await result.text()).toBe(200);
  expect((await result.json()).id).toBe(targetID);
  await expect(page.getByRole("button", { name: en ? "Clear filters" : "清除筛选", exact: true })).toBeVisible();
}

/** 按请求标识打开本期单笔侧栏；先清除关系/状态筛选，金额相同记录也可定位，不写账务。
 * 已证实的范围外证据应从折叠采集表显式查看；不能由此辅助函数静默切到其他账期或历史快照。 */
export async function openFinding(page: Page, identifier: string, locale: "zh-CN" | "en" = "zh-CN", pricing = false) {
  await closeReconciliationDialog(page);
  await page.getByRole("tab", { name: locale === "en" ? "Results" : "核对结果", exact: true }).click();
  await page.getByRole("button", { name: locale === "en" ? "Clear filters" : "清除筛选", exact: true }).click();
  await page
    .getByLabel(locale === "en" ? "Filter by model, request, attempt or supplier" : "筛选模型、请求、尝试或供应商", {
      exact: true,
    })
    .fill(identifier);
  await page
    .getByRole("table", { name: locale === "en" ? "Comparison records" : "对账记录", exact: true })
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
