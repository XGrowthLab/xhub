import { createServer } from "node:http";
import { once } from "node:events";
import { expect, test } from "@playwright/test";
import { CONSOLE_HTTP, GATEWAY, loginAdmin, sessionBearer, stableGoto } from "./helpers";
import { waitForLog } from "./product-fixes-scenario";
import { translate, type Locale } from "../src/i18n/translate";

/** 注册跨协议缓存和工具续聊的双语验收。locale 指定界面语言，无返回值。
 * 使用真实浏览器、网关、数据库与本地供应商。检查连续请求缓存键、日志金额、工具原文和错误归属。
 * 结束删除临时模型、关闭测试供应商，运行器回收隔离的身份和日志。 */
export function registerBridgeCacheHistory(locale: Locale) {
  test("bridge prefix cache billing and custom tool continuation " + locale, async ({ page }) => {
    test.setTimeout(120000);
    const tr = (key: string) => translate(locale, key);
    const keys: string[] = [];
    const chatBodies: string[] = [];
    const models: string[] = [];
    const text = "Use this prefix. 保留用户原文。";
    const upstream = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const data = JSON.parse(raw);
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/v1/responses") {
        // 只有连续两次收到相同非空键和首轮原文才报告读取，网关必须按上游的实际明细收费。
        const key = data.prompt_cache_key;
        const cached = key && key === keys.at(-1) && raw.includes(text) ? 4 : 0;
        keys.push(key);
        const reply = {
          id: "resp_prefix_" + keys.length,
          object: "response",
          status: "completed",
          model: data.model,
          output: [
            {
              id: "msg_prefix",
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text: "CACHE_OK", annotations: [] }],
            },
          ],
          usage: {
            input_tokens: 8,
            output_tokens: 2,
            total_tokens: 10,
            input_tokens_details: { cached_tokens: cached },
          },
        };
        res.end(JSON.stringify(reply));
        return;
      }
      if (req.url !== "/v1/chat/completions") {
        res.writeHead(404).end();
        return;
      }
      chatBodies.push(raw);
      const end = raw.includes("Tool result.");
      const args = raw.includes("Reject ambiguity.")
        ? JSON.stringify({ input: "one", content: "two" })
        : JSON.stringify("Read the file.");
      const message = end
        ? { role: "assistant", content: "HISTORY_OK" }
        : {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_read", type: "function", function: { name: "read", arguments: args } }],
          };
      const reply = {
        id: "chatcmpl_history_" + chatBodies.length,
        model: data.model,
        choices: [{ index: 0, finish_reason: end ? "stop" : "tool_calls", message }],
        usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
      };
      res.end(JSON.stringify(reply));
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const { port } = upstream.address() as { port: number };
    const headers: Record<string, string> = {};
    try {
      await loginAdmin(page);
      await page.getByRole("button", { name: locale === "en" ? "English" : "中文", exact: true }).click();
      headers.Authorization = "Bearer " + (await sessionBearer(page));
      for (const kind of ["responses", "chat"]) {
        const name = "bridge-" + kind + "-" + locale + "-" + Date.now();
        const created = await page.request.post(GATEWAY + "/model/new", {
          headers,
          data: {
            model_name: name,
            litellm_params: {
              model: "fixture-" + kind,
              api_base: "http://127.0.0.1:" + port + "/v1",
              api_key: "fixture-key",
              custom_llm_provider: "custom",
              input_cost_per_token: 0.000001,
              output_cost_per_token: 0.000002,
              cache_read_input_token_cost: 0.0000001,
            },
            model_info: {
              id: name,
              transport: "bypass_openai_" + kind,
              endpoint_types: kind === "chat" ? ["responses"] : ["chat", "messages"],
              pricing_source: "manual",
            },
          },
        });
        expect(created.status(), await created.text()).toBe(200);
        models.push(name);
      }
      /** 通过浏览器会话和控制台代理调用真实网关，path 为推理路径，body 为原始请求。返回 HTTP 状态、JSON 和日志 ID。 */
      const send = async (path: string, body: Record<string, unknown>) => {
        const response = await page.request.post(CONSOLE_HTTP + "/gw/v1/" + path, { headers, data: body });
        return {
          status: response.status(),
          data: await response.json(),
          id: response.headers()["x-litellm-call-id"],
        };
      };
      let last = "";
      for (const path of ["messages", "chat/completions"]) {
        const messages = [{ role: "user", content: text }];
        for (const round of [0, 1]) {
          const request = {
            model: models[0],
            messages,
            max_tokens: 64,
            session_id: "private-session-" + locale,
          };
          const r = await send(path, request);
          expect(r.status, JSON.stringify(r.data)).toBe(200);
          expect(JSON.stringify(r.data)).toContain("CACHE_OK");
          last = r.id;
          const log = await waitForLog(page.request, headers, r.id);
          expect(Number(log.spend)).toBeCloseTo(round ? 0.0000084 : 0.000012, 12);
          if (round) expect(log.metadata.cached_tokens).toBe(4);
          messages.push({ role: "assistant", content: "CACHE_OK" }, { role: "user", content: "Continue." });
        }
      }
      expect(keys).toHaveLength(4);
      expect(keys[0]).toMatch(/^xh_v1_/);
      expect(keys[0]).toBe(keys[1]);
      expect(keys[2]).toBe(keys[3]);
      expect(keys[2]).not.toBe(keys[0]);
      await stableGoto(page, "/logs?log_id=" + last);
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: tr("Upstream Response"), exact: true }).click();
      await expect(dialog).toContainText(tr("Prompt Cache Read Tokens"));
      const base = { model: models[1], tools: [{ type: "custom", name: "read" }] };
      const first = await send("responses", { ...base, input: "Read the file." });
      expect(first.status, JSON.stringify(first.data)).toBe(200);
      expect(first.data.output[0]).toMatchObject({
        type: "custom_tool_call",
        call_id: "call_read",
        input: "Read the file.",
      });
      const second = await send("responses", {
        ...base,
        previous_response_id: first.data.id,
        input: [{ type: "custom_tool_call_output", call_id: "call_read", output: "Tool result." }],
      });
      expect(second.status, JSON.stringify(second.data)).toBe(200);
      expect(JSON.stringify(second.data)).toContain("HISTORY_OK");
      expect(chatBodies[1]).toContain('"tool_call_id":"call_read"');
      const rejected = await send("responses", { ...base, input: "Reject ambiguity." });
      expect(rejected.status).toBe(502);
      expect(JSON.stringify(rejected.data)).toContain("unsupported_response_bridge");
      expect(chatBodies).toHaveLength(3);
    } finally {
      try {
        for (const id of models)
          expect
            .soft((await page.request.post(GATEWAY + "/model/delete", { headers, data: { id } })).status())
            .toBe(200);
      } finally {
        await new Promise<void>((resolve, reject) => upstream.close((err) => (err ? reject(err) : resolve())));
      }
    }
  });
}
