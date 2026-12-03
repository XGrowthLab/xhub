import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { GATEWAY, UPSTREAM, loginAdmin, sessionBearer, stableGoto } from "../../helpers";

/** 在当前运行器的专属 schema 中声明合成 Modelink 参考；不允许指向演示/客户库，返回恢复来源的函数。
 * 生产仍严格检查来源，测试本地 feed 仅提供受控报价形状；所有模型、计费和浏览器操作继续走真实路由。 */
function seedSyntheticReference(): () => void {
  if (!process.env.E2E_RUN_DIR) throw new Error("Missing isolated E2E run directory");
  const schema = readFileSync(path.join(process.env.E2E_RUN_DIR, "schema.txt"), "utf8").trim();
  const database = process.env.E2E_DATABASE || "xhub";
  if (!/^e2e_\d+_\d+$/.test(schema) || !/^[a-z][a-z0-9_]*$/.test(database))
    throw new Error("Invalid isolated reference fixture");
  /** 仅对已验证的测试 schema 执行 fixture SQL；异常使浏览器测试失败，绝不回退到公共 schema。 */
  const sql = (statement: string) =>
    execFileSync(
      "docker",
      ["exec", "-i", "xhub-postgres", "psql", "-X", "-U", "xhub", "-d", database, "-qAt", "-v", "ON_ERROR_STOP=1"],
      {
        input: `SET search_path TO "${schema}";\n${statement}`,
        encoding: "utf8",
      },
    ).trim();
  const previous = sql(
    "SELECT value_json::jsonb->>'source' FROM proxy_config WHERE namespace='market_snapshot' AND key='catalog';",
  );
  if (!previous.startsWith("http://127.0.0.1:")) throw new Error("Expected the isolated local feed source");
  expect(
    sql(
      "UPDATE proxy_config SET value_json=jsonb_set(value_json::jsonb,'{source}','\"https://api.modelink.ai/v1/market/models\"')::text WHERE namespace='market_snapshot' AND key='catalog' RETURNING 1;",
    ),
  ).toBe("1");
  return () => {
    const quoted = JSON.stringify(previous).replace(/'/g, "''");
    expect(
      sql(
        `UPDATE proxy_config SET value_json=jsonb_set(value_json::jsonb,'{source}','${quoted}')::text WHERE namespace='market_snapshot' AND key='catalog' RETURNING 1;`,
      ),
    ).toBe("1");
  };
}

/** 真实浏览器验证 USD 短价、逐侧倍率、原币与来源、中英切换、未知参考和手工单价更新。
 * 真实本地推理前后核对响应费用，确认读取参考不改收费；finally 删除所有部署并恢复来源，运行器清理专属数据库。 */
test("my model prices compare current Modelink references without changing billing", async ({ page }) => {
  await loginAdmin(page);
  const headers = { Authorization: "Bearer " + (await sessionBearer(page)) };
  expect((await page.request.post(GATEWAY + "/reload/model_cost_map", { headers })).status()).toBe(200);
  const restoreSource = seedSyntheticReference();
  const ids: string[] = [];
  let sequence = 0;
  /** 为本次用例创建手工价部署，当前价格及基础绑定通过真实管理路由保存，ID 在 finally 删除。 */
  const create = async (name: string, base: string) => {
    const response = await page.request.post(GATEWAY + "/model/new", {
      headers,
      data: {
        model_name: name,
        litellm_params: {
          model: "reference-test-upstream",
          custom_llm_provider: "custom",
          api_base: UPSTREAM,
          api_key: "sk-local-fixture",
          input_cost_per_token: 0.00000144928,
          output_cost_per_token: 0.000012,
        },
        model_info: {
          transport: "bypass_openai_chat",
          endpoint_types: ["chat"],
          pricing_source: "manual",
          base_model: base,
        },
      },
    });
    expect(response.status(), await response.text()).toBe(200);
    const id = (await response.json()).model_info.id as string;
    ids.push(id);
    return id;
  };
  /** 真实请求本地供应商并核对它报告的用量与执行价；英文测试提示词不随 UI 语言变化。 */
  const assertCharge = async (outputPrice = 0.000012) => {
    const response = await page.request.post(GATEWAY + "/v1/chat/completions", {
      headers,
      data: {
        model: "reference-readable-e2e",
        messages: [{ role: "user", content: `Verify displayed model prices ${++sequence}.` }],
      },
    });
    expect(response.status(), await response.text()).toBe(200);
    const body = await response.json();
    const expected = body.usage.prompt_tokens * 0.00000144928 + body.usage.completion_tokens * outputPrice;
    expect(Number(response.headers()["x-litellm-response-cost"])).toBeCloseTo(expected, 12);
  };
  try {
    const id = await create("reference-readable-e2e", "e2e-market-chat");
    await create("reference-unknown-e2e", "");
    const available = await page.request.get(GATEWAY + "/model/available", { headers });
    expect(available.status()).toBe(200);
    const rows = (await available.json()).data;
    const snapshot = rows.find((row: { id: string }) => row.id === "reference-readable-e2e").price_reference;
    expect(snapshot.status).toBe("available");
    expect(snapshot.rates.find((row: { side: string }) => row.side === "input").relative_multiplier).toBeCloseTo(
      0.72464,
      10,
    );
    expect(snapshot.rates.find((row: { side: string }) => row.side === "output").relative_multiplier).toBe(2);
    expect(rows.find((row: { id: string }) => row.id === "reference-unknown-e2e").price_reference.reason).toBe(
      "unmapped_model",
    );
    await assertCharge();
    await stableGoto(page, "/mine-models");
    await page.getByRole("textbox", { name: "搜索", exact: true }).fill("reference-readable-e2e");
    const card = page.getByRole("article").filter({ hasText: "reference-readable-e2e" });
    await expect(card).toContainText("$1.44928");
    await expect(card).toContainText("相对参考价倍率：0.72464×");
    await expect(card).toContainText("相对参考价倍率：2×");
    await card.getByRole("button", { name: "模型详情", exact: true }).click();
    const detail = page.getByRole("dialog");
    await expect(detail.getByRole("columnheader", { name: "相对参考价倍率", exact: true })).toBeVisible();
    await expect(detail.getByRole("link", { name: "当前 Modelink 参考价", exact: true })).toHaveAttribute(
      "href",
      "https://api.modelink.ai/v1/market/models",
    );
    await detail.getByText("精确单价与原币报价", { exact: true }).click();
    await expect(detail.getByText("当前单价：$1.44928", { exact: false })).toBeVisible();
    await expect(detail.getByText("来源原币报价：14 CNY / 1,000,000 token", { exact: true })).toBeVisible();
    await test.info().attach("model-price-reference-zh", {
      body: await detail.screenshot({ animations: "disabled" }),
      contentType: "image/png",
    });
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "English", exact: true }).click();
    await expect(card).toContainText("Relative to reference: 0.72464×");
    await card.getByRole("button", { name: "Model details", exact: true }).click();
    await expect(detail.getByRole("columnheader", { name: "Relative multiplier", exact: true })).toBeVisible();
    await expect(detail).toContainText("Billing stays unchanged.");
    await page.keyboard.press("Escape");
    await assertCharge();
    await page.getByRole("textbox", { name: "Search", exact: true }).fill("reference-unknown-e2e");
    const unknown = page.getByRole("article").filter({ hasText: "reference-unknown-e2e" });
    await expect(unknown).toContainText("No comparable reference");
    await unknown.getByRole("button", { name: "Model details", exact: true }).click();
    await expect(detail.getByRole("status")).toHaveText("No exact model reference is linked.");
    await expect(detail.getByRole("table")).not.toContainText("1×");
    await page.keyboard.press("Escape");
    const updated = await page.request.post(GATEWAY + "/model/update", {
      headers,
      data: { id, litellm_params: { output_cost_per_token: 0.000018 } },
    });
    expect(updated.status(), await updated.text()).toBe(200);
    await page.reload();
    await page.getByRole("textbox", { name: "Search", exact: true }).fill("reference-readable-e2e");
    await expect(card).toContainText("Relative to reference: 3×");
    await expect(card).toContainText("$18");
    await assertCharge(0.000018);
  } finally {
    for (const id of ids)
      expect((await page.request.post(GATEWAY + "/model/delete", { headers, data: { id } })).status()).toBe(200);
    restoreSource();
    const remaining = await page.request.get(GATEWAY + "/model/available", { headers });
    expect(JSON.stringify((await remaining.json()).data)).not.toContain("reference-readable-e2e");
  }
});
