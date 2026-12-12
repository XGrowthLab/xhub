import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { translate } from "../src/i18n/translate";
import { GATEWAY, UPSTREAM, login, loginAdmin, sessionBearer, stableGoto } from "./helpers";

/** 核对刷新后真实目录的开放档位。参数为已登录管理员的页面和语言，返回完成断言，不写价格。 */
async function assertOpenMarketRange(page: Page, locale: "en" | "zh-CN") {
  await stableGoto(page, "/price-data");
  const name = "e2e-market-chat";
  await page.getByRole("button", { name: translate(locale, "marketSync.detailLabel", { name }), exact: true }).click();
  const pricing = page.getByRole("dialog", { name, exact: true })
    .getByRole("table", { name: translate(locale, "marketSync.detail.fullPricing"), exact: true });
  const range = translate(locale, "marketSync.detail.openRange", { start: "0" });
  await expect(pricing).toContainText(translate(locale, "marketSync.detail.outputRange", { range }));
}

/** 注册双语市场分类及详情浏览器闭环；通过本地来源、真实同步和生产扫描器产生数据，隔离 schema 自动清理。 */
export function registerMarketNotificationsScenario(locale: "en" | "zh-CN") {
  test("market notifications are admin only " + locale, async ({ page }) => {
    await loginAdmin(page);
    const admin = { Authorization: "Bearer " + await sessionBearer(page) };
    const control = JSON.parse(readFileSync(join(process.env.E2E_RUN_DIR!, "enterprise-fixture.json"), "utf8")).control;
    const email = `market-notice-${Date.now()}-${locale}@example.com`, password = "fixture-password";
    const newModel = `e2e-market-new-${locale}`;
    let userID = "";
    const setVariant = async (enabled: boolean) => {
      expect((await page.request.post(UPSTREAM + "/e2e/market-variant", { data: { enabled, model: newModel } })).status()).toBe(200);
    };
    const refresh = async () => expect((await page.request.post(GATEWAY + "/reload/model_cost_map", { headers: admin })).status()).toBe(200);
    const scan = async () => expect((await page.request.post(control + "/notifications/market-scan")).status()).toBe(200);
    try {
      const created = await page.request.post(GATEWAY + "/user/new", { headers: admin, data: { user_email: email, password } });
      expect(created.status(), await created.text()).toBe(200); userID = (await created.json()).user_id;
      await setVariant(false); await refresh(); await scan();
      if (locale === "en") await page.getByRole("button", { name: translate("zh-CN", "language.en"), exact: true }).click();
      await assertOpenMarketRange(page, locale);
      const beforeResponse = await page.request.get(GATEWAY + "/notifications?limit=100", { headers: admin });
      expect(beforeResponse.status()).toBe(200);
      const before = new Set((await beforeResponse.json()).items.map((item: { id: string }) => item.id));
      await setVariant(true); await refresh(); await scan(); await scan();
      const response = await page.request.get(GATEWAY + "/notifications?limit=100", { headers: admin });
      expect(response.status()).toBe(200);
      const createdMessages = (await response.json()).items.filter((item: { id: string; type: string }) => item.type === "market_update" && !before.has(item.id));
      expect(createdMessages).toHaveLength(1);
      // 来源同时切换所有模型的开放上界写法，只有新增项和真实调价应进入消息。
      expect(createdMessages[0].data.changes).toHaveLength(2);
      expect(createdMessages[0].data.changes).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: "added", model: newModel }),
        expect.objectContaining({ kind: "price_changed", model: "e2e-market-chat" }),
      ]));
      await assertOpenMarketRange(page, locale);
      await stableGoto(page, "/message-center");
      const tr = (key: string) => translate(locale, key);
      const category = page.getByRole("group", { name: tr("notifications.category") })
        .getByRole("button", { name: tr("notifications.categoryMarket"), exact: true });
      await category.click();
      await expect(category).toHaveAttribute("aria-pressed", "true");
      await expect(page.getByRole("list", { name: tr("notifications.categoryMarket"), exact: true })).toBeVisible();
      await expect(page.getByRole("heading", { name: tr("notifications.marketTitle") }).first()).toBeVisible();
      await expect(page.getByText(`${tr("notifications.marketKind.added")}: ${newModel}`).first()).toBeVisible();
      await expect(page.getByText(`${tr("notifications.marketKind.price_changed")}: e2e-market-chat`).first()).toBeVisible();
      await expect(page.getByText(tr("notifications.marketPriceHelp")).first()).toBeVisible();
      await expect(page.getByRole("link", { name: tr("notifications.marketLink") }).first()).toHaveAttribute("href", "/ui/price-data");
      const message = page.getByRole("article", { name: tr("consoleUi.messageDetails") });
      const detailResponse = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/notifications/market-detail"));
      await message.getByRole("button", { name: tr("notifications.marketDetailsOpen") }).click();
      expect((await detailResponse).status()).toBe(200);
      const detail = page.getByRole("region", { name: tr("notifications.marketDetailsOpen") });
      await expect(detail).toContainText("current_price");
      const next = detail.getByRole("button", { name: tr("notifications.next") });
      await expect(next).toBeEnabled();
      await next.click();
      await expect(detail).toContainText(translate(locale, "notifications.page", { page: 2 }));
      await expect(detail).toContainText("previous_price");
      await detail.getByRole("button", { name: tr("notifications.previous") }).click();
      await expect(detail).toContainText(translate(locale, "notifications.page", { page: 1 }));
      await login(page, email, password, locale);
      await expect(page.getByText(translate(locale, "nav.apiKeys")).first()).toBeVisible();
      const token = await sessionBearer(page);
      const ordinary = { Authorization: "Bearer " + token };
      const list = await page.request.get(GATEWAY + "/notifications?limit=100", { headers: ordinary });
      expect((await list.json()).items.filter((item: { type: string }) => item.type === "market_update")).toHaveLength(0);
      expect((await page.request.post(GATEWAY + "/notifications/read", { headers: ordinary, data: { id: createdMessages[0].id } })).status()).toBe(404);
      expect((await page.request.get(GATEWAY + "/notifications/market-detail?id=" + createdMessages[0].id + "&offset=0", { headers: ordinary })).status()).toBe(404);
    } finally {
      await setVariant(false);
      if (userID) expect((await page.request.post(GATEWAY + "/user/delete", { headers: admin, data: { user_id: userID } })).status()).toBe(200);
    }
  });
}
