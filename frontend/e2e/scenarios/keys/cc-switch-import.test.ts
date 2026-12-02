import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { translate, type Locale } from "../../../src/i18n/translate";
import { GATEWAY, loginAdmin, sessionBearer, stableGoto } from "../../helpers";

type Client = "codex" | "claude" | "gemini" | "opencode";

/** 捕获打开本地应用的唯一调用。参数为浏览器页，返回读取函数；只有 ccswitch 协议被截获，记录仅限本例的合成密钥。 */
async function captureLaunch(page: Page) {
  let link = "";
  await page.exposeFunction("recordCcSwitchLink", (href: string) => { link = href; });
  await page.addInitScript(() => {
    const original = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      const fixture = window as Window & { recordCcSwitchLink: (href: string) => void };
      if (this.protocol === "ccswitch:") fixture.recordCcSwitchLink(this.href);
      else original.call(this);
    };
  });
  return () => link;
}

/** 用生成链接中的原始模型、地址和密钥执行相应客户端的标准协议请求；真实网关和本地 HTTP 上游返回结果，不修改配置。 */
async function verifyClientRequest(page: Page, url: URL, app: Client, alias: string) {
  const expectedBase = process.env.E2E_PORTABLE_CONSOLE === "1" ? new URL(page.url()).origin + "/gw" : GATEWAY;
  const endpoint = url.searchParams.get("endpoint");
  const baseHasVersion = app === "codex" || app === "opencode";
  expect(endpoint).toBe(baseHasVersion ? expectedBase + "/v1" : expectedBase);
  expect(url.searchParams.get("name")).toBe("XHub · " + alias);
  expect(url.searchParams.get("model")).toBe("gpt-4o-mini");
  const input = { endpoint, app, model: url.searchParams.get("model"), key: url.searchParams.get("apiKey") };
  const result = await page.evaluate(async ({ endpoint, app, model, key }) => {
    const paths = {
      codex: "/responses", claude: "/v1/messages", opencode: "/chat/completions",
      gemini: "/v1beta/models/" + encodeURIComponent(model!) + ":generateContent",
    };
    const prompt = "Reply with a greeting.";
    const dialogue = { model, max_tokens: 32, messages: [{ role: "user", content: prompt }] };
    const request = {
      codex: { body: { model, input: prompt }, headers: { Authorization: "Bearer " + key } },
      claude: { body: dialogue, headers: { Authorization: "Bearer " + key, "anthropic-version": "2023-06-01" } },
      opencode: { body: dialogue, headers: { Authorization: "Bearer " + key } },
      gemini: { body: { contents: [{ role: "user", parts: [{ text: prompt }] }] }, headers: { "x-goog-api-key": key! } },
    }[app];
    const headers = new Headers(request.headers as Record<string, string>);
    headers.set("Content-Type", "application/json");
    // 浏览器直接校验生成的 URL，包含同源发布代理；只有桌面协议交接被测试替身拦截。
    // eslint-disable-next-line no-restricted-syntax
    const response = await fetch(endpoint + paths[app], { method: "POST", headers, body: JSON.stringify(request.body) });
    return { status: response.status, text: await response.text() };
  }, input);
  expect(result.status, result.text).toBe(200);
  expect(result.text).toContain("e2e-ok");
}

/** 在两种语言下验证创建结果与现有行。前置真实浏览器、网关和独立数据库；调用导入结果到本地上游，finally 删除测试密钥。 */
for (const locale of ["zh-CN", "en"] as const satisfies Locale[]) {
  test(`imports a virtual key to CC Switch in ${locale}`, async ({ page }) => {
    const tr = (key: string) => translate(locale, key);
    const readLaunch = await captureLaunch(page);
    await loginAdmin(page);
    await page.getByRole("button", { name: locale === "en" ? "English" : "中文", exact: true }).click();
    const headers = { Authorization: "Bearer " + await sessionBearer(page) };
    const alias = "接入 & CC " + randomUUID();
    const ids: string[] = [];
    try {
      await stableGoto(page, "/api-keys?create=true&models=gpt-4o-mini&key_alias=" + encodeURIComponent(alias));
      const issued = page.waitForResponse(r => new URL(r.url()).pathname.endsWith("/key/generate") && r.request().method() === "POST");
      await page.getByRole("button", { name: tr("pages.apiKeys.createSubmit"), exact: true }).click();
      const response = await issued;
      expect(response.status()).toBe(200);
      const created = await response.json();
      ids.push(created.token_id);
      const button = translate(locale, "ccSwitch.importKey", { name: alias });
      const success = page.getByRole("dialog", { name: tr("pages.apiKeys.saveKey") });
      await success.getByRole("button", { name: button }).click();
      const dialog = page.getByRole("dialog", { name: tr("ccSwitch.import") });
      await expect(dialog.getByLabel(tr("ccSwitch.model"))).toHaveValue("gpt-4o-mini");
      await expect(dialog.getByLabel(tr("ccSwitch.savedKey"))).toHaveCount(0);
      await dialog.getByRole("button", { name: tr("ccSwitch.open") }).click();
      await expect.poll(() => Boolean(readLaunch())).toBe(true);
      const codex = new URL(readLaunch());
      expect(codex.searchParams.get("app")).toBe("codex");
      expect(codex.searchParams.get("apiKey") === created.key).toBe(true);
      await verifyClientRequest(page, codex, "codex", alias);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await page.keyboard.press("Escape");
      await expect(success).toBeHidden();

      const other = await page.request.post(GATEWAY + "/key/generate", { headers, data: { key_alias: alias + "-other" } });
      expect(other.status()).toBe(200);
      const wrong = await other.json();
      ids.push(wrong.token_id);
      await stableGoto(page, "/api-keys");
      const keyRow = page.getByRole("row").filter({ has: page.getByRole("button", { name: button, exact: true }) });
      await expect(keyRow).not.toContainText(created.key);
      await keyRow.getByRole("button", { name: button, exact: true }).click();
      const input = dialog.getByLabel(tr("ccSwitch.savedKey"));
      await input.fill(wrong.key);
      await dialog.getByRole("button", { name: tr("ccSwitch.check") }).click();
      await expect(dialog.getByRole("alert")).toHaveText(tr("ccSwitch.invalidKey"));
      await expect(dialog.getByRole("button", { name: tr("ccSwitch.open") })).toHaveCount(0);
      await input.fill(created.key);
      await expect(dialog.getByRole("alert")).toHaveCount(0);
      await dialog.getByRole("button", { name: tr("ccSwitch.check") }).click();
      for (const app of ["claude", "gemini", "opencode"] as const) {
        await dialog.getByLabel(tr("ccSwitch.client")).selectOption(app);
        await expect(dialog.getByLabel(tr("ccSwitch.model"))).toHaveValue("gpt-4o-mini");
        await dialog.getByRole("button", { name: tr("ccSwitch.open") }).click();
        await expect.poll(() => readLaunch() && new URL(readLaunch()).searchParams.get("app")).toBe(app);
        await verifyClientRequest(page, new URL(readLaunch()), app, alias);
      }
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: button, exact: true }).click();
      await expect(dialog.getByLabel(tr("ccSwitch.savedKey"))).toHaveValue("");
      await page.keyboard.press("Escape");
      await stableGoto(page, "/api-keys?key=" + created.token_id);
      await expect(page.getByRole("heading", { name: alias, exact: true })).toBeVisible();
      await page.getByRole("button", { name: button, exact: true }).click();
      await expect(dialog.getByLabel(tr("ccSwitch.savedKey"))).toHaveValue("");
    } finally {
      if (ids.length) expect((await page.request.post(GATEWAY + "/key/delete", { headers, data: { keys: ids } })).status()).toBe(200);
    }
  });
}
