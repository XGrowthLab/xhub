import { expect, test } from "@playwright/test";
import { GATEWAY, UPSTREAM, loginAdmin, sessionBearer, stableGoto } from "./helpers";
import { translate } from "../src/i18n/translate";

// 使用真实浏览器、XHub 和本地严格上游，验证 Codex 合成上下文在 Responses 请求里可继续执行并进入日志。
// 中英文各跑一次，通过浏览器 API 请求保持 Codex 原始请求形状。finally 删除临时模型与凭据，运行器回收数据库。
for (const locale of ["zh-CN", "en"] as const) {
  test("Codex standalone Responses context in " + locale, async ({ page }) => {
    test.setTimeout(120000);
    await loginAdmin(page);
    if (locale === "en") {
      await page.getByRole("button", { name: translate("zh-CN", "language.en"), exact: true }).click();
    }
    const bearer = await sessionBearer(page);
    const headers = { Authorization: "Bearer " + bearer };
    const model = "codex-context-" + locale;
    let modelID = "";
    expect((await page.request.post(GATEWAY + "/credentials", { headers, data: {
      credential_name: model,
      credential_info: { custom_llm_provider: "openai" },
      credential_values: { api_base: UPSTREAM + "/v1", api_key: "sk-fake" },
    } })).status()).toBe(200);
    try {
      const created = await page.request.post(GATEWAY + "/model/new", { headers, data: {
        model_name: model,
        litellm_params: { model: "e2e-codex-context-native", custom_llm_provider: "openai", litellm_credential_name: model,
          input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 },
        model_info: { transport: "bypass_openai_responses", endpoint_types: ["responses", "bypass:openai-responses"], pricing_source: "manual" },
      } });
      expect(created.status(), await created.text()).toBe(200);
      modelID = (await created.json()).model_info.id;
      await stableGoto(page, "/playground");
      await page.getByPlaceholder(translate(locale, "Select a Model"), { exact: true }).click();
      await page.getByRole("option", { name: model, exact: true }).click();

      const context = { type: "function_call_output", id: "fco_fixture", namespace: "agent", name: "codex_apps_open_page", output: '{"page_id":null}' };
      const toolInput = [
        { type: "function_call", name: "read", call_id: "call_read", arguments: "{}" },
        { type: "function_call_output", call_id: "call_read", output: "File contents" },
      ];
      for (const entry of [
        { path: "/v1/responses", input: [context, ...toolInput], stream: true, expected: 200 },
        { path: "/bypass/openai/v1/responses", input: [context, ...toolInput], stream: false, expected: 200 },
        { path: "/bypass/openai/v1/responses", input: [{ ...context, name: "unknown_tool" }], stream: false, expected: 400 },
      ]) {
        const result = await page.evaluate(async ({ bearer, path, body }) => {
          // 从页面内走真实 /gw，保留 Codex 的请求 JSON 与 SSE 原文。
          // eslint-disable-next-line no-restricted-syntax
          const response = await fetch("/gw" + path, {
            method: "POST", headers: { Authorization: "Bearer " + bearer, "Content-Type": "application/json" },
            body: JSON.stringify(body),
          });
          return { status: response.status, raw: await response.text(), id: response.headers.get("x-litellm-call-id") };
        }, { bearer, path: entry.path, body: { model, input: entry.input, stream: entry.stream } });
        expect(result.status, result.raw).toBe(entry.expected);
        if (result.status === 200) {
          expect(result.raw).toContain("e2e-ok");
          if (entry.stream) expect(result.raw).toContain("response.completed");
        } else {
          expect(result.raw).toContain("function_call_output requires call_id on HTTP requests");
        }
        await expect.poll(async () => {
          const log = await page.request.get(GATEWAY + "/spend/logs/ui/" + result.id, { headers });
          return log.ok() ? (await log.json()).status : null;
        }).toBe(entry.expected === 200 ? "success" : "error");
      }
      await stableGoto(page, "/logs");
      await expect(page.getByText(model, { exact: true }).first()).toBeVisible();
    } finally {
      if (modelID) expect((await page.request.post(GATEWAY + "/model/delete", { headers, data: { id: modelID } })).status()).toBe(200);
      expect((await page.request.delete(GATEWAY + "/credentials/" + model, { headers })).status()).toBe(200);
    }
  });
}
