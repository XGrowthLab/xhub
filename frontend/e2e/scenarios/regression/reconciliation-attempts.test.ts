import { expect, test } from "@playwright/test";
import { createSource, openFinding } from "../../reconciliation-source";
import { once } from "node:events";
import { createServer } from "node:http";
import { GATEWAY, loginAdmin, sessionBearer, stableGoto } from "../../helpers";

/** 真实浏览器把 A 失败后回退 B 的两次尝试分别导入各自来源，再验证本地缓存不产生新上游账单。
 * 使用本机供应商、真实路由/记账库和页面；清理来源、模型、凭据，剩余批次随隔离 schema 回收。 */
test("reconciliation shows each fallback attempt and excludes local cache dispatches", async ({ page }) => {
  test.setTimeout(120_000);
  const suffix = String(Date.now());
  const names = ["attempt-a-" + suffix, "attempt-b-" + suffix];
  const credentials: string[] = [],
    models: string[] = [],
    sources: string[] = [];
  const observed: string[] = [];
  let headers: Record<string, string> = {};
  const upstream = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    observed.push(String(request.headers["x-xhub-attempt-id"] ?? ""));
    response.setHeader("Content-Type", "application/json");
    response.setHeader("X-Oneapi-Request-Id", `attempt-upstream-${observed.length}`);
    if (body.model === "provider-a") {
      response.writeHead(400);
      response.end(
        JSON.stringify({
          error: {
            code: "context_length_exceeded",
            type: "invalid_request_error",
            message: "maximum context length exceeded",
          },
        }),
      );
      return;
    }
    response.end(
      JSON.stringify({
        id: "chat_attempt",
        object: "chat.completion",
        model: "provider-b",
        choices: [{ index: 0, message: { role: "assistant", content: "Hello." }, finish_reason: "stop" }],
        usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
      }),
    );
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const port = (upstream.address() as { port: number }).port;
  try {
    await loginAdmin(page);
    headers = { Authorization: "Bearer " + (await sessionBearer(page)) };
    for (const index of [0, 1]) {
      const name = names[index] + "-connection";
      const credential = await page.request.post(GATEWAY + "/credentials", {
        headers,
        data: {
          credential_name: name,
          credential_values: {
            api_base: `http://127.0.0.1:${port}/v1`,
            api_key: "fixture",
            custom_llm_provider: "openai",
          },
        },
      });
      expect(credential.status(), await credential.text()).toBe(200);
      credentials.push(name);
      const model = await page.request.post(GATEWAY + "/model/new", {
        headers,
        data: {
          model_name: names[index],
          litellm_params: {
            model: index === 0 ? "provider-a" : "provider-b",
            litellm_credential_name: name,
            custom_llm_provider: "openai",
            input_cost_per_token: 0.000001,
            output_cost_per_token: 0.000002,
          },
          model_info: { transport: "bypass_openai_chat", pricing_source: "manual", endpoint_types: ["chat"] },
        },
      });
      expect(model.status(), await model.text()).toBe(200);
      models.push((await model.json()).model_info.id);
    }
    const fallback = await page.request.put(GATEWAY + "/model/fallback", {
      headers,
      data: { model_name: names[0], policy: { context_window_fallbacks: [names[1]] } },
    });
    expect(fallback.status(), await fallback.text()).toBe(200);
    const requestBody = {
      model: names[0],
      session_id: "attempt-session-" + suffix,
      messages: [{ role: "user", content: "Verify each upstream attempt." }],
    };
    const call = await page.request.post(GATEWAY + "/v1/chat/completions", { headers, data: requestBody });
    expect(call.status(), await call.text()).toBe(200);
    const callID = call.headers()["x-litellm-call-id"];
    expect(observed).toHaveLength(2);
    expect(observed.every(Boolean)).toBe(true);
    expect(observed[0]).not.toBe(observed[1]);
    const cached = await page.request.post(GATEWAY + "/v1/chat/completions", { headers, data: requestBody });
    expect(cached.status(), await cached.text()).toBe(200);
    expect(cached.headers()["x-litellm-cache-hit"]).toBe("true");
    expect(observed).toHaveLength(2);
    const cachedID = cached.headers()["x-litellm-call-id"];
    await expect
      .poll(async () => (await page.request.get(GATEWAY + "/spend/logs/ui/" + cachedID, { headers })).status())
      .toBe(200);
    const cacheLog = await (await page.request.get(GATEWAY + "/spend/logs/ui/" + cachedID, { headers })).json();
    expect(cacheLog.cache_hit).toBe("true");
    expect(Number(cacheLog.spend)).toBe(0);
    await stableGoto(page, "/reconciliation");
    const day = new Date().toISOString().slice(0, 10);
    for (const index of [0, 1]) {
      sources.push(
        await createSource(page, "Attempt source " + index + " " + suffix, credentials[index], String(7 + index)),
      );
      await page.getByLabel("开始日期", { exact: true }).fill(day);
      await page.getByLabel("结束日期", { exact: true }).fill(day);
      await page.getByLabel("每美元 quota 数量（历史文件换算依据）", { exact: true }).fill("500000");
      const records = [
        {
          id: index + 1,
          request_id: `attempt-upstream-${index + 1}`,
          user_id: 7 + index,
          token_id: 3,
          type: 2,
          created_at: Math.floor(Date.now() / 1000),
          model_name: index === 0 ? "provider-a" : "provider-b",
          quota: index === 0 ? 0 : 6,
        },
      ];
      await page.getByLabel("选择账单文件", { exact: true }).setInputFiles({
        name: `attempt-${index}.json`,
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify(records)),
      });
      await expect(page.getByText(/已解析 1 条/)).toBeVisible();
      const pending = page.waitForResponse(
        (r) => r.url().endsWith(`/sources/${sources[index]}/runs`) && r.request().method() === "POST",
      );
      await page.getByRole("button", { name: "确认导入并核对", exact: true }).click();
      const response = await pending;
      expect(response.status(), await response.text()).toBe(200);
      const run = await response.json();
      expect(run.matched_count).toBe(1);
      expect(run.findings).toHaveLength(1);
      const finding = run.findings[0];
      expect(finding.xhub_request_id).toBe(callID);
      expect(finding.xhub_request_id).not.toBe(cachedID);
      expect(finding.xhub_record.attempt_id).toBe(observed[index]);
      expect(finding.xhub_record.attempt_ordinal).toBe(index + 1);
      expect(finding.xhub_record.supplier).toBe(credentials[index]);
      expect(finding.xhub_amount).toBe(index === 0 ? "0" : "0.000012");
      await page.getByText("精确金额与核对范围", { exact: true }).click();
      await expect(
        page.getByText("本地响应缓存命中不会请求上游，也不会生成上游尝试。历史证据缺失不能视为零出站。"),
      ).toBeVisible();
      await openFinding(page, `attempt-upstream-${index + 1}`);
      await expect(page.getByText(`尝试 ${index + 1}`, { exact: true })).toBeVisible();
      await expect(page.getByText(`上游 HTTP ${index === 0 ? 400 : 200}`, { exact: true })).toBeVisible();
      await expect(page.getByText(`XHub 请求：${callID}`, { exact: true })).toBeVisible();
      await expect(page.getByRole("dialog")).toContainText(credentials[index]);
      await page.keyboard.press("Escape");
    }
    await page.getByRole("button", { name: "English", exact: true }).click();
    await openFinding(page, "attempt-upstream-2", "en");
    await expect(page.getByText("Attempt 2", { exact: true })).toBeVisible();
    await expect(page.getByText("Upstream HTTP 200", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByLabel("Source", { exact: true }).selectOption(sources[0]);
    await expect(page.getByText("Attempt 2", { exact: true })).toHaveCount(0);
    await openFinding(page, "attempt-upstream-1", "en");
    await expect(page.getByText("Attempt 1", { exact: true })).toBeVisible();
    await expect(page.getByText("Upstream HTTP 400", { exact: true })).toBeVisible();
    expect(observed).toHaveLength(2);
  } finally {
    // 先解除本测试回退引用，管理 API 才允许删除被引用的模型。
    if (models.length === 2)
      expect(
        (
          await page.request.put(GATEWAY + "/model/fallback", { headers, data: { model_name: names[0], policy: {} } })
        ).status(),
      ).toBe(200);
    for (const id of sources)
      expect((await page.request.delete(GATEWAY + "/reconciliation/sources/" + id, { headers })).status()).toBe(200);
    for (const id of models)
      expect((await page.request.post(GATEWAY + "/model/delete", { headers, data: { id } })).status()).toBe(200);
    for (const name of credentials)
      expect(
        (await page.request.delete(GATEWAY + "/credentials/" + encodeURIComponent(name), { headers })).status(),
      ).toBe(200);
    upstream.closeAllConnections();
    await new Promise<void>((resolve, reject) => upstream.close((error) => (error ? reject(error) : resolve())));
  }
});
