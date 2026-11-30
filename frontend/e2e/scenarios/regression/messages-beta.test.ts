import { expect, test } from "@playwright/test";
import { once } from "node:events";
import { createServer } from "node:http";
import { GATEWAY, loginAdmin, sessionBearer, stableGoto } from "../../helpers";

const beta = "context-management-2025-06-27, thinking-display-updates-2026-08-18, mid-conversation-output-config-2026-07-01";
const found = [
  { type: "server_tool_use", id: "srvtoolu_fixture", name: "web_search", input: { query: "Fixture source" } },
  { type: "web_search_tool_result", tool_use_id: "srvtoolu_fixture", content: [
    { type: "web_search_result", url: "https://example.test/source", title: "Fixture source", encrypted_content: "fixture-content" },
  ] },
  { type: "text", text: "OK" },
];
const rejection = {
  type: "error",
  error: { type: "invalid_request_error", message: "context_management: Extra inputs are not permitted" },
};

/** 验证浏览器登录后通过标准 Messages 发送逐轮推理与工具字段，检查搜索响应及结算，缺 beta 头时可查上游错误。
 * 参数 page 为真实浏览器页面，无返回值。结束删除合成部署、关闭本地上游，运行器回收数据库。 */
test("standard Messages forwards Anthropic beta features", async ({ page }) => {
  const upstream = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    response.setHeader("Content-Type", "application/json");
    if (request.url !== "/v1/messages" || body.model !== "vendor-beta" ||
        body.context_management?.edits?.[0]?.type !== "clear_tool_uses_20250919" ||
        body.thinking?.display !== "updates" || body.messages?.[1]?.output_config?.effort !== "low" ||
        body.tools?.[0]?.max_uses !== 2 || body.tools?.[1]?.eager_input_streaming !== true) {
      response.writeHead(422).end(JSON.stringify({ error: { message: "Unexpected upstream request" } }));
      return;
    }
    if (request.headers["anthropic-beta"] !== beta) {
      response.writeHead(400).end(JSON.stringify(rejection));
      return;
    }
    response.end(JSON.stringify({
      id: "msg_beta", type: "message", role: "assistant", model: body.model,
      content: found, stop_reason: "end_turn", usage: {
        input_tokens: 3, output_tokens: 2, server_tool_use: { web_search_requests: 1 },
      },
    }));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  let deploymentID: string | undefined;
  let headers: Record<string, string> = {};
  try {
    await loginAdmin(page);
    const bearer = await sessionBearer(page);
    headers = { Authorization: "Bearer " + bearer };
    const model = "messages-beta-" + Date.now();
    const port = (upstream.address() as { port: number }).port;
    const created = await page.request.post(GATEWAY + "/model/new", {
      headers,
      data: {
        model_name: model,
        litellm_params: {
          model: "vendor-beta", custom_llm_provider: "anthropic", api_base: "http://127.0.0.1:" + port,
          api_key: "fixture-key", input_cost_per_token: 0.000001, output_cost_per_token: 0.000002,
          search_context_cost_per_query: 0.01,
        },
        model_info: { transport: "bypass_anthropic_messages", endpoint_types: ["messages"], pricing_source: "manual" },
      },
    });
    expect(created.status(), await created.text()).toBe(200);
    deploymentID = (await created.json()).model_info.id;

    /** 通过控制台代理调用 Messages。betaHeader 为可选 beta 值，返回 HTTP 状态、正文及用于打开日志的 ID。 */
    const invoke = (betaHeader?: string) => page.evaluate(async ({ bearer, model, betaHeader }) => {
      // eslint-disable-next-line no-restricted-syntax
      const response = await fetch("/gw/v1/messages", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + bearer,
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
          ...(betaHeader ? { "Anthropic-Beta": betaHeader } : {}),
        },
        body: JSON.stringify({
          model, max_tokens: 64,
          messages: [
            { role: "user", content: "Find the fixture source." },
            { role: "system", content: [], output_config: { effort: "low" } },
            { role: "user", content: "Reply with OK." },
          ],
          tools: [
            { type: "web_search_20250305", name: "web_search", max_uses: 2 },
            { name: "lookup", input_schema: { type: "object" }, eager_input_streaming: true },
          ],
          context_management: { edits: [{ type: "clear_tool_uses_20250919" }] },
          thinking: { type: "adaptive", display: "updates" },
        }),
      });
      return { status: response.status, body: await response.json(), callID: response.headers.get("x-litellm-call-id") };
    }, { bearer, model, betaHeader });

    const failed = await invoke();
    expect(failed.status).toBe(400);
    expect(failed.body).toEqual(rejection);
    expect(failed.callID).toBeTruthy();
    await stableGoto(page, "/logs?log_id=" + failed.callID);
    await expect(page.getByRole("dialog").getByRole("alert")).toContainText(rejection.error.message);

    const accepted = await invoke(beta);
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ model, content: found });
    expect(accepted.callID).toBeTruthy();
    const logURL = GATEWAY + "/spend/logs/ui/" + accepted.callID;
    await expect.poll(async () => (await page.request.get(logURL, { headers })).status()).toBe(200);
    const log = await (await page.request.get(logURL, { headers })).json();
    expect(log.status).toBe("success");
    expect(log.spend).toBeCloseTo(0.010007, 10);
  } finally {
    try {
      if (deploymentID) {
        const deleted = await page.request.post(GATEWAY + "/model/delete", { headers, data: { id: deploymentID } });
        expect(deleted.status()).toBe(200);
      }
    } finally {
      upstream.closeAllConnections();
      await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
    }
  }
});
