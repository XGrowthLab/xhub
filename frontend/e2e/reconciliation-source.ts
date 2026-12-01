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
  return (await saved.json()).id as string;
}
