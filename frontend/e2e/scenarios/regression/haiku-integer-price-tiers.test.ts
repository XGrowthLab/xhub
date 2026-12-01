import { expect, test } from "@playwright/test";
import { once } from "node:events";
import { createServer } from "node:http";
import { GATEWAY, loginAdmin, sessionBearer, stableGoto } from "../../helpers";

/** 按 Haiku 5.5 费率构造网关管理接口的整数区间。参数是输入上下界和五项百万 Token 单价，
 * 返回官方价形状的本地样本，仅供当前隔离部署使用。 */
function priceTier(low: number, high: number, prices: readonly number[]) {
  const dimensions = ["ncache", "output", "cache", "c_cache", "c_1h_cache"];
  return {
    input_range: [low, high],
    output_range: [0, 128_000],
    details_v2: Object.fromEntries(dimensions.map((side, index) => [
      side, { unit_name: "token", unit_size: 1_000_000, unit_price_usd: prices[index] },
    ])),
  };
}

/** 浏览器登录后保存测试部署并通过控制台代理调用 Messages；核对边界两侧账单和日志页面。
 * 本地供应商只返回合成用量，结束删除部署并关闭服务，隔离数据库由运行器回收。 */
test("Haiku 5.5 bills adjacent integer tiers with native cache usage", async ({ page }) => {
  let input = 20_000;
  let calls = 0;
  const upstream = createServer((request, response) => {
    request.resume();
    if (request.url !== "/v1/messages" || request.headers["x-api-key"] !== "fixture-key") {
      response.writeHead(401).end();
      return;
    }
    calls++;
    const usage = {
      input_tokens: input, output_tokens: 8, cache_read_input_tokens: 60_000,
      cache_creation_input_tokens: 20_000,
      cache_creation: { ephemeral_5m_input_tokens: 12_000, ephemeral_1h_input_tokens: 8_000 },
    };
    const reply = {
      id: "msg_haiku", type: "message", role: "assistant", model: "claude-haiku-5-5",
      stop_reason: "end_turn", content: [{ type: "text", text: "Hello." }], usage,
    };
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(reply));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const port = (upstream.address() as { port: number }).port;
  let id = "";
  let headers: Record<string, string> = {};
  try {
    await loginAdmin(page);
    const bearer = await sessionBearer(page);
    headers = { Authorization: "Bearer " + bearer };
    const model = "haiku-tier-browser-" + Date.now();
    const deployment = {
      model_name: model,
      litellm_params: {
        model: "claude-haiku-5-5", custom_llm_provider: "anthropic",
        api_base: "http://127.0.0.1:" + port + "/v1", api_key: "fixture-key",
        input_cost_per_token: .0000001, output_cost_per_token: .0000005,
        pricing_rules_v2: [
          priceTier(0, 100_000, [.10, .50, .01, .125, .20]),
          priceTier(100_001, 1_000_000, [.50, 2.50, .05, .625, 1.00]),
        ],
      },
      model_info: {
        transport: "bypass_anthropic_messages", pricing_source: "manual", endpoint_types: ["messages"],
      },
    };
    const created = await page.request.post(GATEWAY + "/model/new", { headers, data: deployment });
    expect(created.status(), await created.text()).toBe(200);
    id = (await created.json()).model_info.id;

    for (const [ordinary, cost, cacheWrite] of [[20_000, .005704, .0031], [20_001, .0285205, .0155]]) {
      input = ordinary;
      const body = { model, max_tokens: 8, messages: [{ role: "user", content: "Verify the price for " + ordinary + "." }] };
      const request = { body, bearer };
      const got = await page.evaluate(async ({ body, bearer }) => {
        // eslint-disable-next-line no-restricted-syntax
        const res = await fetch("/gw/v1/messages", {
          method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + bearer },
          body: JSON.stringify(body),
        });
        return { status: res.status, data: await res.json(), callID: res.headers.get("x-litellm-call-id") };
      }, request);
      expect(got.status).toBe(200);
      expect(got.data.usage.cache_creation_input_tokens).toBe(20_000);
      expect(got.callID).toBeTruthy();
      const logURL = GATEWAY + "/spend/logs/ui/" + got.callID;
      await expect.poll(async () => {
        const log = await page.request.get(logURL, { headers });
        return log.ok() ? (await log.json()).metadata.cost_breakdown : null;
      }).toMatchObject({ pricing_status: "priced", total_cost: cost, cache_creation_cost: cacheWrite });
      await stableGoto(page, "/logs?log_id=" + got.callID);
      const details = page.getByRole("dialog");
      await expect(details).toContainText(model);
      await expect(details).toContainText("$" + cost);
    }
    expect(calls).toBe(2);
  } finally {
    try {
      if (id) expect((await page.request.post(GATEWAY + "/model/delete", { headers, data: { id } })).status()).toBe(200);
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
    }
  }
});
