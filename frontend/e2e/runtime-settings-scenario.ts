import { createServer } from "node:http";
import { once } from "node:events";
import { expect, test } from "@playwright/test";
import { translate, type Locale } from "../src/i18n/translate";
import { CONSOLE_HTTP, GATEWAY, loginAdmin, sessionBearer, stableGoto } from "./helpers";

/** 注册运行默认值的完整双语流程；locale 选择语言，无返回值。
 * 真实浏览器检查容量预览、窄屏与保存结果，创建并编辑模板，真实网关向本地慢上游请求并持久化错误日志。
 * 不伪造后台响应；finally 恢复原设置、删除密钥/模板/模型并关闭上游，运行器删除私有 schema。
 */
export function registerRuntimeSettings(locale: Locale) {
  test("system runtime settings and template inheritance " + locale, async ({ page }) => {
    test.setTimeout(120_000);
    const tr = (key: string) => translate(locale, key);
    const prompts: string[] = [];
    const upstream = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      prompts.push(body.messages[0].content);
      setTimeout(() => {
        res.setHeader("Content-Type", "application/json");
        const reply = {
          id: "runtime-e2e",
          object: "chat.completion",
          model: body.model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Runtime settings verified." },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        };
        res.end(JSON.stringify(reply));
      }, 250);
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const address = upstream.address() as { port: number };
    const model = "runtime-settings-" + locale + "-" + Date.now();
    let headers: Record<string, string> = {};
    let original: Record<string, unknown> | undefined;
    let key = "",
      templateID = "",
      modelCreated = false;
    try {
      await loginAdmin(page);
      await page.getByRole("button", { name: locale === "en" ? "English" : "中文", exact: true }).click();
      headers = { Authorization: "Bearer " + (await sessionBearer(page)) };
      const initial = await page.request.get(GATEWAY + "/admin/runtime-settings", { headers });
      expect(initial.status()).toBe(200);
      const defaults = await initial.json();
      original = defaults.settings;
      // 测试实例未覆盖启动参数。先检查默认预留总量，再验证管理员仍能缩容并恢复。
      const expectedSpool = {
        max_bytes: 2 ** 32,
        record_bytes: 2 ** 24,
        empty_capacity: 256,
        source: "startup",
      };
      expect(defaults.spool).toMatchObject(expectedSpool);
      const created = await page.request.post(GATEWAY + "/model/new", {
        headers,
        data: {
          model_name: model,
          litellm_params: {
            model: "runtime-upstream",
            api_base: "http://127.0.0.1:" + address.port + "/v1",
            api_key: "fixture-key",
            custom_llm_provider: "custom",
            input_cost_per_token: 0.000001,
            output_cost_per_token: 0.000002,
          },
          model_info: {
            id: model,
            transport: "bypass_openai_chat",
            endpoint_types: ["chat"],
            pricing_source: "manual",
          },
        },
      });
      expect(created.status(), await created.text()).toBe(200);
      modelCreated = true;
      const teams = await (await page.request.get(GATEWAY + "/v2/team/list?page=1&page_size=500", { headers })).json();
      const team = teams.teams.find((row: { team_alias: string }) => row.team_alias === "e2e-fixture-team");
      const jwt = (await page.context().cookies()).find((cookie) => cookie.name === "token")!.value;
      const userID = JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString()).user_id;
      const minted = await page.request.post(GATEWAY + "/key/generate", {
        headers,
        data: {
          key_alias: model,
          owner_type: "personal",
          user_id: userID,
          team_id: team.team_id,
          models: [model],
        },
      });
      expect(minted.status(), await minted.text()).toBe(200);
      key = (await minted.json()).key;

      /** 打开实际管理页并从日志页签用键盘切到运行设置，返回当前语言定位的区域；验证焦点与选中状态，不修改数据库。 */
      const openSettings = async () => {
        await stableGoto(page, "/admin-panel");
        await page.getByRole("tab", { name: tr("enterprise.tabs.logs"), exact: true }).click();
        await page.keyboard.press("ArrowRight");
        const runtimeTab = page.getByRole("tab", { name: tr("runtimeSettings.title"), exact: true });
        await expect(runtimeTab).toBeFocused();
        await expect(runtimeTab).toHaveAttribute("aria-selected", "true");
        const region = page.getByRole("region", { name: tr("runtimeSettings.title"), exact: true });
        await expect(region.getByLabel(tr("runtimeSettings.useStartup"))).toBeVisible();
        return region;
      };
      /** 提交可见设置表单并核实后台确认与本地化成功提示，返回已保存快照。 */
      const save = async () => {
        const saved = page.waitForResponse(
          (r) => r.url().endsWith("/admin/runtime-settings") && r.request().method() === "PUT",
        );
        await page.getByRole("button", { name: tr("runtimeSettings.save"), exact: true }).click();
        const response = await saved;
        expect(response.status(), await response.text()).toBe(200);
        await expect(page.getByRole("status").filter({ hasText: tr("runtimeSettings.saved") })).toBeVisible();
        return response.json();
      };
      /** 通过同一浏览器上下文的 /gw 代理向真实网关发送推理，返回状态、正文和日志 ID。
       * prompt 为英文原文，每次不同以避免命中缓存；失败响应也读取日志 ID 以便核对超时原因。 */
      const infer = async (prompt: string) => {
        // 便携测试域名仅由浏览器解析。Node 请求沿用同一控制台的真实 /gw 代理与端口。
        const response = await page.request.post(CONSOLE_HTTP + "/gw/v1/chat/completions", {
          headers: { Authorization: "Bearer " + key },
          data: { model, messages: [{ role: "user", content: prompt }], stream: false },
        });
        return {
          status: response.status(),
          body: await response.text(),
          id: response.headers()["x-litellm-call-id"],
        };
      };
      let region = await openSettings();
      /** 按启动配置生成预期空队列文案，参数为理论笔数；离线未启用实例只显示未生效，不改动夹具。 */
      const slots = (count: number) =>
        defaults.spool.available
          ? translate(locale, "runtimeSettings.slots", { count })
          : tr("runtimeSettings.inactive");
      // 生效指标来自真实返回值，编辑中只更新预估，避免误认为已保存。
      await expect(
        region.getByText(translate(locale, "runtimeSettings.mib", { mib: 4096 }), { exact: true }),
      ).toBeVisible();
      await expect(region.getByText(slots(256), { exact: true })).toBeVisible();
      const shots = process.env.E2E_SHOTS;
      if (shots) await region.screenshot({ path: shots + "/runtime-" + locale + ".png", animations: "disabled" });
      const startup = region.getByRole("switch", { name: tr("runtimeSettings.useStartup") });
      await expect(startup).toBeChecked();
      await startup.click();
      const capacity = region.getByLabel(tr("runtimeSettings.capacity"), { exact: true });
      await capacity.fill("15");
      await expect(region.getByText(translate(locale, "runtimeSettings.invalidRange", { min: 16 }))).toBeVisible();
      await capacity.fill("2048");
      const preview = region.getByText(translate(locale, "runtimeSettings.preview", { count: 128 }));
      if (defaults.spool.available) await expect(preview).toBeVisible();
      else await expect(preview).toHaveCount(0);
      await expect(region.getByText(slots(256), { exact: true })).toBeVisible();
      const originalSize = page.viewportSize()!;
      await page.setViewportSize({ width: 390, height: 2050 });
      // 视口收窄时全局侧栏有收起动画，等正文回到稳定宽度后再检查溢出。
      await expect
        .poll(() =>
          region.evaluate(
            (el) =>
              el.clientWidth >= 260 &&
              el.scrollWidth <= el.clientWidth &&
              el.getBoundingClientRect().right <= window.innerWidth,
          ),
        )
        .toBe(true);
      if (shots)
        await region.screenshot({ path: shots + "/runtime-mobile-" + locale + ".png", animations: "disabled" });
      await page.setViewportSize(originalSize);
      await region.getByRole("switch", { name: tr("runtimeSettings.useBuiltin") }).click();
      await region.getByLabel(tr("runtimeSettings.timeout_seconds"), { exact: true }).fill("2");
      const saved = await save();
      expect(saved.spool).toMatchObject({ max_bytes: 2 ** 31, empty_capacity: 128, source: "system" });
      await expect(region.getByText(slots(128), { exact: true })).toBeVisible();
      await expect(region.getByText(translate(locale, "runtimeSettings.preview", { count: 128 }))).toHaveCount(0);
      region = await openSettings();
      await expect(region.getByLabel(tr("runtimeSettings.capacity"), { exact: true })).toHaveValue("2048");
      await expect(region.getByLabel(tr("runtimeSettings.timeout_seconds"), { exact: true })).toHaveValue("2");
      await region.getByLabel(tr("runtimeSettings.timeout_seconds"), { exact: true }).fill("0.05");
      await save();
      const failed = await infer("Check the system timeout.");
      expect(failed.status, failed.body).toBe(502);
      expect(failed.id).toBeTruthy();
      await expect
        .poll(
          async () => {
            const log = await page.request.get(GATEWAY + "/spend/logs/ui/" + failed.id, { headers });
            return log.ok() && (await log.text()).includes("upstream_timeout");
          },
          { message: "真实超时必须可在日志中查到原因" },
        )
        .toBe(true);

      await stableGoto(page, "/route-templates");
      await page
        .getByRole("button", { name: tr("pages.routeTemplates.create"), exact: true })
        .first()
        .click();
      let editor = page.getByRole("region", { name: tr("pages.routeTemplates.create"), exact: true });
      await editor.getByLabel(tr("pages.routeTemplates.name"), { exact: true }).fill(model);
      await editor.getByRole("tab", { name: tr("pages.routeTemplates.editor.advanced"), exact: true }).click();
      await expect(editor.getByLabel(tr("runtimeSettings.inherit"))).toBeChecked();
      await expect(editor.getByLabel(tr("pages.routeTemplates.timeout"), { exact: true })).toHaveCount(0);
      await editor.getByLabel(tr("runtimeSettings.inherit")).uncheck();
      await editor.getByLabel(tr("pages.routeTemplates.timeout"), { exact: true }).fill("2");
      let savingTemplate = page.waitForResponse(
        (r) => r.url().endsWith("/route_template/new") && r.request().method() === "POST",
      );
      await editor.getByRole("button", { name: tr("pages.routeTemplates.save"), exact: true }).click();
      let response = await savingTemplate;
      expect(response.status(), await response.text()).toBe(200);
      templateID = (await response.json()).id;
      expect(
        (
          await page.request.post(GATEWAY + "/key/update", { headers, data: { key, route_template_id: templateID } })
        ).status(),
      ).toBe(200);
      const success = await infer("Check the template timeout override.");
      expect(success.status, success.body).toBe(200);
      expect(success.body).toContain("Runtime settings verified.");

      const row = page.getByRole("row").filter({ has: page.getByText(model, { exact: true }) });
      await row.getByRole("button", { name: tr("pages.routeTemplates.edit"), exact: true }).click();
      editor = page.getByRole("region", { name: tr("pages.routeTemplates.edit"), exact: true });
      await editor.getByRole("tab", { name: tr("pages.routeTemplates.editor.advanced"), exact: true }).click();
      await editor.getByLabel(tr("runtimeSettings.inherit")).check();
      savingTemplate = page.waitForResponse(
        (r) => r.url().endsWith("/route_template/" + templateID + "/update") && r.request().method() === "POST",
      );
      await editor.getByRole("button", { name: tr("pages.routeTemplates.save"), exact: true }).click();
      response = await savingTemplate;
      expect(response.status(), await response.text()).toBe(200);
      const template = await (await page.request.get(GATEWAY + "/route_template/" + templateID, { headers })).json();
      expect(template.body.retry_policy).toBeUndefined();
      const inherited = await infer("Check restored inheritance.");
      expect(inherited.status, inherited.body).toBe(502);
      region = await openSettings();
      const reset = page.waitForResponse(
        (r) => r.url().endsWith("/admin/runtime-settings") && r.request().method() === "PUT",
      );
      await region.getByRole("button", { name: tr("runtimeSettings.reset"), exact: true }).click();
      expect((await reset).status()).toBe(200);
      await expect(region.getByLabel(tr("runtimeSettings.timeout_seconds"), { exact: true })).toHaveValue("600");
      const restored = await infer("Check restored built-in timeout.");
      expect(restored.status, restored.body).toBe(200);
      expect(prompts).toEqual([
        "Check the system timeout.",
        "Check the template timeout override.",
        "Check restored inheritance.",
        "Check restored built-in timeout.",
      ]);
    } finally {
      if (original)
        expect(
          (await page.request.put(GATEWAY + "/admin/runtime-settings", { headers, data: original })).status(),
        ).toBe(200);
      if (key)
        expect((await page.request.post(GATEWAY + "/key/delete", { headers, data: { keys: [key] } })).status()).toBe(
          200,
        );
      if (templateID)
        expect(
          (
            await page.request.post(GATEWAY + "/route_template/" + templateID + "/delete", { headers, data: {} })
          ).status(),
        ).toBe(200);
      if (modelCreated)
        expect((await page.request.post(GATEWAY + "/model/delete", { headers, data: { id: model } })).status()).toBe(
          200,
        );
      await new Promise<void>((resolve, reject) => upstream.close((err) => (err ? reject(err) : resolve())));
    }
  });
}
