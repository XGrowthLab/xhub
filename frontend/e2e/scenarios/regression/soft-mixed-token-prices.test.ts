import { expect, test } from "@playwright/test";
import { once } from "node:events";
import { createServer } from "node:http";
import { GATEWAY, loginAdmin, sessionBearer, stableGoto } from "../../helpers";

/** 构造混合报价，使用明确美元/Token；Qwen形状含batch和同价ex，Doubao形状含未使用音频价。
 * 返回独立数组用于隔离部署；原始完整报价保留，不把不支持维度删出配置。 */
function mixedRates(audio: boolean) {
  const rows = [
    { side: "input", variant: "uncached", source_key: "ncache", usd: 0.000001 },
    { side: "output", variant: "", source_key: "output", usd: 0.000002 },
    { side: "cache_read", variant: "", source_key: "cache", usd: 0.0000001 },
  ];
  if (audio) rows.push({ side: "input", variant: "a", source_key: "a_input", usd: 0.000009 });
  else
    rows.push(
      { side: "cache_read", variant: "ex", source_key: "ex_cache", usd: 0.0000001 },
      { side: "batch_input", variant: "", source_key: "bi_input", usd: 0.0000005 },
      { side: "batch_output", variant: "", source_key: "bi_output", usd: 0.000001 },
    );
  return rows.map((row) => ({ ...row, measure: "token", window: "all", unit_size: 1000 }));
}

/** 真实浏览器调用网关、持久化费用并查看双语日志；覆盖普通/stream/推理/视觉/缓存及未知音频未计价。
 * 使用隔离PG及本地上游，不mock XHub；finally删除两部署、关闭本地服务，运行器回收schema和进程。 */
test("mixed token quotes price standard requests and preserve unpriced audio", async ({ page }) => {
  let scenario = "ordinary";
  let upstreamCalls = 0;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      upstreamCalls++;
      const details: Record<string, number> = { cached_tokens: scenario === "cache-followup" ? 20 : 0 };
      if (scenario === "vision") {
        details.text_tokens = 30;
        details.image_tokens = 70;
      }
      if (scenario === "reported-audio") details.audio_tokens = 70;
      const usage = {
        prompt_tokens: 100,
        completion_tokens: 10,
        total_tokens: 110,
        prompt_tokens_details: details,
        completion_tokens_details: { reasoning_tokens: scenario === "reasoning" ? 6 : 0 },
      };
      const id = "mixed-" + upstreamCalls;
      if (body.stream) {
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write(
          "data: " +
            JSON.stringify({
              id,
              object: "chat.completion.chunk",
              model: body.model,
              choices: [{ index: 0, delta: { role: "assistant", content: "Done." }, finish_reason: null }],
            }) +
            "\n\n",
        );
        response.write(
          "data: " +
            JSON.stringify({
              id,
              object: "chat.completion.chunk",
              model: body.model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
              usage,
            }) +
            "\n\n",
        );
        response.end("data: [DONE]\n\n");
      } else
        response
          .writeHead(200, { "Content-Type": "application/json" })
          .end(
            JSON.stringify({
              id,
              object: "chat.completion",
              model: body.model,
              choices: [{ index: 0, message: { role: "assistant", content: "Done." }, finish_reason: "stop" }],
              usage,
            }),
          );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  const ids: string[] = [];
  let headers: Record<string, string> = {};
  let lastUnpriced = "";
  try {
    await loginAdmin(page);
    const bearer = await sessionBearer(page);
    headers = { Authorization: "Bearer " + bearer };
    const stamp = Date.now();
    for (const [family, audio, cases] of [
      ["qwen", false, ["ordinary", "stream", "reasoning", "vision", "cache-warm", "cache-followup"]],
      ["doubao", true, ["ordinary", "stream", "vision", "reported-audio", "requested-audio"]],
    ] as const) {
      const model = `mixed-${family}-${stamp}`;
      const saved = await page.request.post(GATEWAY + "/model/new", {
        headers,
        data: {
          model_name: model,
          litellm_params: {
            model: `mixed-${family}-upstream`,
            custom_llm_provider: "openai",
            api_base: `http://127.0.0.1:${port}/v1`,
            api_key: "fixture",
            rates: mixedRates(audio),
          },
          model_info: { transport: "bypass_openai_chat", pricing_source: "manual", endpoint_types: ["chat"] },
        },
      });
      expect(saved.status(), await saved.text()).toBe(200);
      ids.push((await saved.json()).model_info.id);
      for (const name of cases) {
        scenario = name;
        const body: Record<string, unknown> = {
          model,
          messages: [{ role: "user", content: `Verify ${family} ${name} accounting.` }],
        };
        if (name === "stream") {
          body.stream = true;
          body.stream_options = { include_usage: true };
        }
        if (name === "reasoning") body.reasoning_effort = "low";
        if (name === "vision")
          body.messages = [
            {
              role: "user",
              content: [
                { type: "text", text: "Describe the image." },
                { type: "image_url", image_url: { url: "data:image/png;base64,AQ==" } },
              ],
            },
          ];
        if (name === "requested-audio") body.modalities = ["audio"];
        const result = await page.evaluate(
          async ({ body, bearer }) => {
            // eslint-disable-next-line no-restricted-syntax
            const r = await fetch("/gw/v1/chat/completions", {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: "Bearer " + bearer },
              body: JSON.stringify(body),
            });
            return { status: r.status, text: await r.text(), callID: r.headers.get("x-litellm-call-id") };
          },
          { body, bearer },
        );
        expect(result.status, result.text).toBe(200);
        if (name === "stream") expect(result.text).toContain("[DONE]");
        const unpriced = name === "reported-audio" || name === "requested-audio";
        const expected = unpriced ? 0 : name === "cache-followup" ? 0.000102 : 0.00012;
        const logURL = GATEWAY + "/spend/logs/ui/" + result.callID;
        await expect
          .poll(async () => {
            const r = await page.request.get(logURL, { headers });
            return r.ok() ? (await r.json()).metadata.cost_breakdown : null;
          })
          .toMatchObject({ pricing_status: unpriced ? "unpriced" : "priced", total_cost: expected });
        await stableGoto(page, "/logs?log_id=" + result.callID);
        const dialog = page.getByRole("dialog");
        await expect(dialog).toContainText(model);
        if (unpriced) {
          await expect(dialog).toContainText("费率未知，待核价");
          lastUnpriced = result.callID!;
        } else await expect(dialog).toContainText("$" + expected);
      }
    }
    expect(upstreamCalls).toBe(11);
    await stableGoto(page, "/logs");
    await page.getByRole("button", { name: "English", exact: true }).click();
    await stableGoto(page, "/logs?log_id=" + lastUnpriced);
    await expect(page.getByRole("dialog")).toContainText("Pricing unavailable");
  } finally {
    try {
      for (const id of ids)
        expect((await page.request.post(GATEWAY + "/model/delete", { headers, data: { id } })).status()).toBe(200);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    }
  }
});
