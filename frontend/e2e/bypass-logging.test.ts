import { expect, test } from "@playwright/test";
import { GATEWAY, UPSTREAM, loginAdmin, sessionBearer, stableGoto } from "./helpers";
import { waitForLog } from "./product-fixes-scenario";
import { translate } from "../src/i18n/translate";

// 在隔离控制台为每种语言注册一个透传模型，开关前后比较跨行 SSE 客户端原件、日志脱敏结果和费用。
// 通过当前账号的真实会话操作；finally 恢复原设置并删除部署，日志和费用由测试 schema 回收。
for (const locale of ["en", "zh-CN"] as const) test("Bypass chat stream capture " + locale, async ({ page }) => {
  await loginAdmin(page);
  if (locale === "en") await page.getByRole("button", { name: translate("zh-CN", "language.en"), exact: true }).click();
  const headers = { Authorization: "Bearer " + await sessionBearer(page) };
  const model = "stream-recording-" + locale.toLowerCase();
  const params = {
    model, custom_llm_provider: "openai", api_base: UPSTREAM, api_key: "sk-fake",
    input_cost_per_token: 0.000001, output_cost_per_token: 0.000002,
  };
  const data = { model_name: model, litellm_params: params,
    model_info: { transport: "bypass_openai_chat", endpoint_types: ["bypass:openai-chat"], pricing_source: "manual" } };
  const created = await page.request.post(GATEWAY + "/model/new", { headers, data });
  expect(created.status()).toBe(200);
  const id = (await created.json()).model_info.id;
  let initial: boolean | undefined;
  try {
    await stableGoto(page, "/logs");
    const toggle = page.getByRole("switch", { name: translate(locale, "logsUX.captureTitle") });
    initial = await toggle.isChecked();
    for (const enabled of [false, true]) {
      if (await toggle.isChecked() !== enabled) {
        const saved = page.waitForResponse(r => r.url().endsWith("/account/log-capture") && r.request().method() === "PUT");
        await toggle.click();
        expect((await saved).ok()).toBe(true);
      }
      const prompt = enabled ? "Keep this synthetic stream." : "Do not record this synthetic stream.";
      const result = await page.request.post(GATEWAY + "/bypass/openai/v1/chat/completions", {
        headers, data: { model, stream: true, messages: [{ role: "user", content: prompt }] },
      });
      expect(result.status()).toBe(200);
      expect(await result.text()).toContain("e2e-ok");
      expect(await result.text()).toContain("data: [DONE]");
      expect(await result.text()).toContain('data: "file_data":"INLINE_MARKER"');
      const call = result.headers()["x-litellm-call-id"];
      const detail = await waitForLog(page.request, headers, call);
      expect(detail.spend).toBeCloseTo(0.000012, 10);
      expect(JSON.stringify(detail)).not.toContain("INLINE_MARKER");
      if (!enabled) {
        expect(detail.body_capture_status).toBe("disabled");
        expect(JSON.stringify(detail)).not.toContain(prompt);
        expect(JSON.stringify(detail)).not.toContain("e2e-ok");
        continue;
      }
      expect(detail.body_capture_status).toBe("saved");
      expect(JSON.stringify(detail.messages)).toContain(prompt);
      expect(JSON.stringify(detail.response)).toContain("e2e-ok");
      await stableGoto(page, "/logs?log_id=" + encodeURIComponent(call));
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByText(prompt, { exact: true })).toBeVisible();
      await expect(dialog.getByText("e2e-ok", { exact: true })).toBeVisible();
    }
  } finally {
    if (initial !== undefined) await page.request.put(GATEWAY + "/account/log-capture", { headers, data: { enabled: initial } });
    expect((await page.request.post(GATEWAY + "/model/delete", { headers, data: { id } })).ok()).toBe(true);
  }
});
