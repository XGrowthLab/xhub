import { join } from "node:path";
import { translate, type Locale } from "../src/i18n/translate";
import { expect, test } from "@playwright/test";
import { GATEWAY, UPSTREAM, loginAdmin, sessionBearer, stableGoto } from "./helpers";

/** 独立验证页面诊断预览只读；前置专属数据库、本地供应商及自建模板/密钥。
 * 预览不得调用上游、增加费用或日志；有专属 Redis 时对照全冷却和健康回退的实际出站，finally 删除自建资源。
 */
export function registerPreviewScenario(locale: Locale) {
  /** 翻译固定标签；参数为词条键，返回当前场景语言文本，不修改用户数据。 */
  const t = (key: string) => translate(locale, key);
  test(`页面路由预览只读及保存文案 ${locale}`, async ({ page }) => {
    test.setTimeout(120_000);
    await loginAdmin(page);
    await page.context().addCookies([{ name: "xhub_locale", value: locale, url: new URL(page.url()).origin }]);
    const headers = { Authorization: "Bearer " + (await sessionBearer(page)) };
    const suffix = "readonly-preview-" + Date.now();
    let templateID = "",
      keyID = "",
      secret = "";
    let cooldownKeyID = "";
    const cooldownDeployments: string[] = [];
    /** 读取只读快照；path 为真实接口，返回 JSON；非成功响应不能用于比较，无数据副作用。 */
    const read = async (path: string) => {
      const response = await page.request.get(path, { headers });
      expect(response.status(), await response.text()).toBe(200);
      return response.json();
    };
    /** 为本场景创建真实对象；path/data 为契约，返回 JSON；失败即停止，finally 清理已创建部分。 */
    const create = async (path: string, data: Record<string, unknown>) => {
      const response = await page.request.post(GATEWAY + path, { headers, data });
      expect(response.status(), await response.text()).toBe(200);
      return response.json();
    };
    try {
      await create("/model/new", {
        model_name: suffix,
        litellm_params: {
          model: "custom/readonly-preview",
          api_base: UPSTREAM,
          api_key: "sk-fake",
          deployment_id: suffix,
          custom_llm_provider: "custom",
          input_cost_per_token: 0.000001,
          output_cost_per_token: 0.000002,
        },
        model_info: { id: suffix, transport: "bypass_openai_chat", endpoint_types: ["chat"], pricing_source: "manual" },
      });
      templateID = (
        await create("/route_template/new", {
          name: suffix,
          body: {
            model_routes: [],
            routing_groups: [],
            fallbacks: [],
            context_window_fallbacks: [],
            content_policy_fallbacks: [],
            retry_policy: { max_attempts: 1, timeout_seconds: 60, failure_threshold: 3, cooldown_seconds: 60 },
          },
        })
      ).id;
      const key = await create("/key/generate", { key_alias: suffix, rpm_limit: 1, route_template_id: templateID });
      keyID = key.token_id;
      secret = key.key;
      await stableGoto(page, "/route-templates");
      const row = page.getByRole("row").filter({ has: page.getByText(suffix, { exact: true }) });
      await row.getByRole("button", { name: t("pages.routeTemplates.edit"), exact: true }).click();
      await expect(page.getByRole("button", { name: t("pages.routeTemplates.save"), exact: true })).toBeVisible();
      // 验证键盘切换、字段级错误和保存保护，恢复有效值后再核对实际出站。
      const tabs = page.getByRole("tablist", { name: t("pages.routeTemplates.editor.tabs") });
      const split = tabs.getByRole("tab", { name: t("pages.routeTemplates.editor.balance"), exact: true });
      await expect(split).toHaveAccessibleDescription(t("pages.routeTemplates.editor.splitScenario"));
      // 保存两种视口下的真实编辑入口，窄屏不能横向截断任一任务。
      const initialViewport = page.viewportSize()!;
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 960 });
        // 视口由桌面切至手机时等侧栏完成收起，再检查稳定布局，避免把过渡帧当作溢出。
        if (width === 390) await expect(page.getByRole("complementary").first()).toHaveCSS("width", "64px");
        await expect(tabs).toBeVisible();
        expect(await tabs.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        await tabs.screenshot({ path: join(process.env.E2E_RUN_DIR!, "screenshots", `routing-${locale}-${width}.png`) });
      }
      await page.setViewportSize(initialViewport);
      await split.press("ArrowRight");
      await expect(
        tabs.getByRole("tab", { name: t("pages.routeTemplates.editor.fallbacks"), exact: true }),
      ).toBeFocused();
      const advanced = tabs.getByRole("tab", { name: t("pages.routeTemplates.editor.advanced"), exact: true });
      await advanced.click();
      const timeout = page.getByRole("spinbutton", { name: t("pages.routeTemplates.timeout"), exact: true });
      await timeout.fill("0");
      await expect(timeout).toHaveAttribute("aria-invalid", "true");
      await expect(page.getByText(t("pages.routeTemplates.editor.positiveSeconds"), { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: t("pages.routeTemplates.save"), exact: true })).toBeDisabled();
      await timeout.fill("75");
      const preview = page.getByRole("region", { name: t("pages.routeTemplates.preview.region"), exact: true });
      await preview.getByLabel(t("pages.routeTemplates.preview.model"), { exact: true }).selectOption(suffix);
      await preview.getByLabel(t("pages.routeTemplates.preview.endpoint"), { exact: true }).selectOption("chat");
      const beforeUpstream = await read(UPSTREAM + "/e2e/request-count");
      const beforeKey = (await read(GATEWAY + "/key/info?key=" + keyID)).info;
      const logsPath =
        GATEWAY +
        "/spend/logs/ui?" +
        new URLSearchParams({ model: suffix, page: "1", page_size: "100", group_by_session: "false" });
      const beforeLogs = await read(logsPath);
      for (let index = 0; index < 3; index++) {
        const waiting = page.waitForResponse(
          (r) => new URL(r.url()).pathname.endsWith("/route_template/preview") && r.request().method() === "POST",
        );
        await preview.getByRole("button", { name: t("pages.routeTemplates.preview.run"), exact: true }).click();
        const response = await waiting;
        expect(response.status(), await response.text()).toBe(200);
        expect(response.request().postDataJSON().body.retry_policy.timeout_seconds).toBe(75);
        expect((await response.json()).data).toEqual(
          expect.arrayContaining([expect.objectContaining({ deployment_id: suffix })]),
        );
        await expect(preview).toContainText(suffix);
        await expect(
          preview.getByRole("button", { name: t("pages.routeTemplates.preview.run"), exact: true }),
        ).toBeEnabled();
      }
      expect(await read(UPSTREAM + "/e2e/request-count"), "预览不得转发供应商").toEqual(beforeUpstream);
      expect((await read(GATEWAY + "/key/info?key=" + keyID)).info, "预览不得修改密钥配额或花费").toEqual(beforeKey);
      expect(await read(logsPath), "预览不得制造推理日志").toEqual(beforeLogs);
      await page.getByRole("tab", { name: "JSON", exact: true }).click();
      const json = page.getByRole("textbox", { name: "JSON", exact: true });
      const validJSON = await json.inputValue();
      await json.fill("{invalid");
      await expect(
        preview.getByRole("button", { name: t("pages.routeTemplates.preview.run"), exact: true }),
      ).toBeDisabled();
      await expect(page.getByRole("button", { name: t("pages.routeTemplates.save"), exact: true })).toBeDisabled();
      await json.fill(validJSON);
      await page.getByRole("button", { name: t("pages.routeTemplates.save"), exact: true }).click();
      await expect(
        page.getByRole("region", { name: t("pages.routeTemplates.preview.region"), exact: true }),
      ).not.toBeVisible();
      await row.getByRole("button", { name: t("pages.routeTemplates.edit"), exact: true }).click();
      await advanced.click();
      await expect(page.getByRole("spinbutton", { name: t("pages.routeTemplates.timeout"), exact: true })).toHaveValue(
        "75",
      );
      const response = await page.request.post(GATEWAY + "/v1/chat/completions", {
        headers: { Authorization: "Bearer " + secret },
        data: { model: suffix, messages: [{ role: "user", content: "Verify read-only preview " + suffix }] },
      });
      expect(response.status(), await response.text()).toBe(200);
      expect((await response.json()).choices[0].message.content).toBe("e2e-ok");
      const callID = response.headers()["x-litellm-call-id"];
      expect(callID).toBeTruthy();
      await expect
        .poll(async () => {
          const log = await page.request.get(GATEWAY + "/spend/logs/ui/" + callID, { headers });
          return log.status() === 200 ? Number((await log.json()).spend) : 0;
        })
        .toBeCloseTo(0.000012, 10);
      // 通过已绑定密钥的管理入口模拟工具能力。只发送密钥 ID，已用尽的 RPM 不影响预览，预览不制造日志或费用。
      await stableGoto(page, "/route-templates");
      await row.getByRole("button", { name: translate(locale, "pages.routeTemplates.templateActions", { name: suffix }), exact: true }).click();
      await page.getByRole("menuitem", { name: t("pages.routeTemplates.binding.open"), exact: true }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("textbox", { name: t("pages.routeTemplates.binding.searchTarget") }).fill(suffix);
      await dialog.getByLabel(t("pages.routeTemplates.binding.target"), { exact: true }).click();
      await page.getByRole("option", { name: new RegExp(suffix) }).click();
      const inspect = dialog.getByRole("button", { name: t("pages.routeTemplates.preview.inspect"), exact: true });
      await expect(inspect).toHaveAttribute("aria-expanded", "false");
      await inspect.press("Enter");
      await preview.getByLabel(t("pages.routeTemplates.preview.model"), { exact: true }).selectOption(suffix);
      await preview.getByLabel(t("pages.routeTemplates.preview.sample"), { exact: true }).selectOption("tools");
      const keyCalls = await read(UPSTREAM + "/e2e/request-count");
      const keyLogs = await read(logsPath);
      const keySpend = (await read(GATEWAY + "/key/info?key=" + keyID)).info.spend;
      const waiting = page.waitForResponse(
        (r) => new URL(r.url()).pathname.endsWith("/route_template/preview") && r.request().method() === "POST",
      );
      await preview.getByRole("button", { name: t("pages.routeTemplates.preview.runKey"), exact: true }).click();
      const checked = await waiting;
      expect(checked.status(), await checked.text()).toBe(200);
      const sent = checked.request().postDataJSON();
      expect(Object.keys(sent).sort()).toEqual(["endpoint_id", "key_id", "model_name", "request"]);
      expect(sent.key_id).toBe(keyID);
      expect(sent.request.messages[0].content).toBe("Hello");
      expect(sent.request.tools[0].type).toBe("function");
      expect(await checked.json()).toMatchObject({ source: "key", template_id: templateID, data: [{ deployment_id: suffix }] });
      await expect(preview).toContainText(t("pages.routeTemplates.preview.candidate"));
      // 标准 Embedding 默认开放但协议不兼容，Gemini 透传未启用。切换后清空旧结果，分别说明排除原因。
      for (const [endpoint, reason] of [
        ["embedding", "pages.routeTemplates.preview.incompatible"],
        ["bypass:gemini", "pages.routeTemplates.preview.endpointDisabled"],
      ]) {
        await preview.getByLabel(t("pages.routeTemplates.preview.endpoint"), { exact: true }).selectOption(endpoint);
        await expect(preview.getByLabel(t("pages.routeTemplates.preview.sample"), { exact: true })).toHaveCount(0);
        await preview.getByRole("button", { name: t("pages.routeTemplates.preview.runKey"), exact: true }).click();
        await expect(preview).toContainText(t(reason));
        await expect(preview).not.toContainText(t("pages.routeTemplates.preview.candidate"));
      }
      expect(await read(UPSTREAM + "/e2e/request-count")).toEqual(keyCalls);
      expect(await read(logsPath)).toEqual(keyLogs);
      expect((await read(GATEWAY + "/key/info?key=" + keyID)).info.spend).toBe(keySpend);
      // 错误值不得拼接为链接。真实计费日志由独立授权页面打开，原对话框保留当前选择。
      const callInput = dialog.getByRole("textbox", { name: t("pages.routeTemplates.preview.callID"), exact: true });
      await expect(dialog).toContainText("x-litellm-call-id");
      await callInput.fill("sk-fake");
      await expect(dialog.getByRole("alert")).toContainText(t("pages.routeTemplates.preview.invalidCallID"));
      await expect(dialog.getByRole("link")).toHaveCount(0);
      await callInput.fill(callID);
      const viewport = page.viewportSize()!;
      await page.setViewportSize({ width: 390, height: 900 });
      await expect.poll(() => dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await dialog.screenshot({ path: process.env.E2E_RUN_DIR + "/screenshots/key-preview-" + locale + ".png" });
      await page.setViewportSize(viewport);
      const popup = page.waitForEvent("popup");
      await dialog.getByRole("link", { name: t("pages.routeTemplates.preview.openLog") }).click();
      const logs = await popup;
      try {
        await expect(logs.getByRole("dialog")).toContainText(suffix);
        expect(new URL(logs.url()).searchParams.get("log_id")).toBe(callID);
      } finally {
        await logs.close();
      }
      await expect(inspect).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("Escape");
      if (process.env.E2E_REDIS === "1") {
        const coolingModel = suffix + "-cooling";
        for (const index of [1, 2]) {
          const id = coolingModel + "-" + index;
          await create("/model/new", {
            model_name: coolingModel,
            litellm_params: {
              model: "e2e-fallback-503-" + id,
              api_base: UPSTREAM,
              api_key: "sk-fake",
              deployment_id: id,
              custom_llm_provider: "custom",
              input_cost_per_token: 0.000001,
              output_cost_per_token: 0.000002,
            },
            model_info: { id, transport: "bypass_openai_chat", endpoint_types: ["chat"], pricing_source: "manual" },
          });
          cooldownDeployments.push(id);
        }
        const draft = JSON.parse(validJSON);
        draft.retry_policy.failure_threshold = 1;
        const updatePath = "/route_template/" + templateID + "/update";
        await create(updatePath, { name: suffix, body: draft });
        const cooldownKey = await create("/key/generate", { key_alias: coolingModel, route_template_id: templateID });
        cooldownKeyID = cooldownKey.token_id;
        /** 用新密钥发送实际 Chat 请求；prompt 为英文场景描述，返回网关结果以定位冷却触发点。 */
        const infer = (prompt: string) =>
          page.request.post(GATEWAY + "/v1/chat/completions", {
            headers: { Authorization: "Bearer " + cooldownKey.key },
            data: { model: coolingModel, messages: [{ role: "user", content: prompt }] },
          });
        // 单次调用会按候选次序尝试两个部署，每个上游 503 使对应部署进入冷却。
        const failed = await infer("Cool down both deployments.");
        expect(failed.status(), await failed.text()).toBe(503);
        /** 重读已保存配置并运行指定模型的只读浏览器预览，返回真实接口响应。 */
        const previewCoolingModel = async () => {
          await stableGoto(page, "/route-templates");
          await row.getByRole("button", { name: t("pages.routeTemplates.edit"), exact: true }).click();
          await expect(preview.getByRole("option", { name: coolingModel, exact: true })).toBeAttached();
          await preview.getByLabel(t("pages.routeTemplates.preview.model"), { exact: true }).selectOption(coolingModel);
          const pending = page.waitForResponse(
            (r) => new URL(r.url()).pathname.endsWith("/route_template/preview") && r.request().method() === "POST",
          );
          await preview.getByRole("button", { name: t("pages.routeTemplates.preview.run"), exact: true }).click();
          const result = await pending;
          expect(result.status(), await result.text()).toBe(200);
          return result.json();
        };
        const beforeCooling = await read(UPSTREAM + "/e2e/request-count");
        const cooled = await previewCoolingModel();
        expect(cooled.data).toHaveLength(2);
        expect(cooled.data.every((entry: { cooldown_bypassed?: boolean }) => entry.cooldown_bypassed)).toBe(true);
        await expect(preview.getByText(t("pages.routeTemplates.preview.cooldownBypassed"))).toHaveCount(2);
        expect(await read(UPSTREAM + "/e2e/request-count")).toEqual(beforeCooling);
        const cooledCall = await infer("Attempt a deployment while all candidates are cooling down.");
        expect(cooledCall.status(), await cooledCall.text()).toBe(503);
        expect((await read(UPSTREAM + "/e2e/request-count")).requests - beforeCooling.requests).toBe(
          cooled.data.length,
        );

        draft.fallbacks = [{ [coolingModel]: [suffix] }];
        await create(updatePath, { name: suffix, body: draft });
        const beforeFallback = await read(UPSTREAM + "/e2e/request-count");
        const ready = await previewCoolingModel();
        expect(ready.initial_fallback_model).toBe(suffix);
        await expect(
          preview.getByText(translate(locale, "pages.routeTemplates.preview.initialFallback", { model: suffix })),
        ).toBeVisible();
        await expect(preview.getByText(t("pages.routeTemplates.preview.deploymentCoolingDown"))).toHaveCount(2);
        expect(await read(UPSTREAM + "/e2e/request-count")).toEqual(beforeFallback);
        const fallbackCall = await infer("Send directly to the healthy fallback deployment.");
        expect(fallbackCall.status(), await fallbackCall.text()).toBe(200);
        expect((await fallbackCall.json()).choices[0].message.content).toBe("e2e-ok");
        expect((await read(UPSTREAM + "/e2e/request-count")).requests - beforeFallback.requests).toBe(1);
        await create("/key/delete", { keys: [cooldownKeyID] });
        cooldownKeyID = "";
      }
      // 模拟另一管理员删除同一模板，真实后台返回失败，页面应保留草稿并明确显示错误。
      expect((await page.request.post(GATEWAY + "/key/delete", { headers, data: { keys: [keyID] } })).status()).toBe(
        200,
      );
      keyID = "";
      expect(
        (
          await page.request.post(GATEWAY + "/route_template/" + templateID + "/delete", { headers, data: {} })
        ).status(),
      ).toBe(200);
      templateID = "";
      await preview.getByLabel(t("pages.routeTemplates.preview.model"), { exact: true }).selectOption(suffix);
      await preview.getByRole("button", { name: t("pages.routeTemplates.preview.run"), exact: true }).click();
      await expect(preview.getByRole("alert")).toHaveText(t("pages.routeTemplates.preview.requestError"));
      await page.getByRole("button", { name: t("pages.routeTemplates.save"), exact: true }).click();
      await expect(page.getByText(t("pages.routeTemplates.saveError"), { exact: true })).toBeVisible();
      await expect(page.getByRole("textbox", { name: t("pages.routeTemplates.name"), exact: true })).toHaveValue(
        suffix,
      );
    } finally {
      if (cooldownKeyID) await create("/key/delete", { keys: [cooldownKeyID] });
      if (keyID)
        expect((await page.request.post(GATEWAY + "/key/delete", { headers, data: { keys: [keyID] } })).status()).toBe(
          200,
        );
      if (templateID)
        expect(
          (
            await page.request.post(GATEWAY + "/route_template/" + templateID + "/delete", { headers, data: {} })
          ).status(),
        ).toBe(200);
      const deleted = await page.request.post(GATEWAY + "/model/delete", { headers, data: { id: suffix } });
      expect([200, 404]).toContain(deleted.status());
      for (const id of cooldownDeployments) await create("/model/delete", { id });
    }
  });
}
