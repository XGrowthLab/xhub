import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { GATEWAY, UPSTREAM, loginAdmin, sessionBearer, stableGoto, t } from "../../helpers";
import { legacyModalitySnapshot } from "../../modality-pricing-snapshot.cjs";

const catalogModel = "google/gemini-3.1-flash-lite";
const expectedCost = 0.000013;

/** 校验运行器提供的专属 schema 和本机网关，供变更合成目录前调用；无返回、不访问数据库。
 * 缺少隔离标记或外部地址立即失败，不允许借用演示库或客户服务运行本用例。 */
function requireIsolatedFixture() {
  if (!process.env.E2E_RUN_DIR) throw new Error("Missing isolated E2E run directory");
  const schema = readFileSync(join(process.env.E2E_RUN_DIR, "schema.txt"), "utf8").trim();
  if (!/^e2e_\d+_\d+$/.test(schema)) throw new Error("Expected a dedicated E2E schema");
  for (const url of [GATEWAY, UPSTREAM])
    if (new URL(url).hostname !== "127.0.0.1") throw new Error("Expected an isolated local gateway and supplier");
}

/** 从真实浏览器通过同源网关调用指定场景；参数为会话、公开模型名和英文场景，返回正文、状态和账单关联 ID。
 * 仅供应商由本地 fixture 控制，不拦截 XHub；音频请求即使收到文字用量也不得按纯文本价格入账。 */
async function invokeFromBrowser(
  page: Page,
  bearer: string,
  { model, scenario, stream = false }: { model: string; scenario: string; stream?: boolean },
) {
  const body: Record<string, unknown> = {
    model,
    messages: [{ role: "user", content: `Verify modality pricing: ${scenario}.` }],
  };
  if (stream) {
    body.stream = true;
    body.stream_options = { include_usage: true };
  }
  if (scenario === "requested-audio") body.modalities = ["audio"];
  return page.evaluate(
    async ({ body, bearer }) => {
      // 使用真实浏览器 fetch，验证 Next 代理、网关和供应商完整链路；不替换页面请求或账单响应。
      // eslint-disable-next-line no-restricted-syntax
      const response = await fetch("/gw/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + bearer },
        body: JSON.stringify(body),
      });
      return {
        status: response.status,
        text: await response.text(),
        callID: response.headers.get("x-litellm-call-id"),
        cost: response.headers.get("x-litellm-response-cost"),
      };
    },
    { body, bearer },
  );
}

/** 等待本次调用形成真实持久化账单并返回详情；参数是浏览器、管理员凭据和非空请求 ID。
 * 正常/失败都必须可关联，缺失账单让断言失败；只读取本次专属 schema，运行器最终清理记录。 */
async function readBill(page: Page, headers: Record<string, string>, callID: string | null | undefined) {
  expect(callID, "模型调用必须返回可追溯的账单 ID").toBeTruthy();
  const url = GATEWAY + "/spend/logs/ui/" + callID;
  await expect.poll(async () => (await page.request.get(url, { headers })).status()).toBe(200);
  return (await page.request.get(url, { headers })).json();
}

/** 从我的模型页面核对完整公开价格并切换语言；参数为当前中文页面和部署名，无返回。
 * 只读模型详情，三项 Token 报价与搜索价必须独立保留，关闭弹窗后切语言，最终恢复中文供 Playground 使用。 */
async function inspectPublicPrices(page: Page, model: string) {
  await stableGoto(page, "/mine-models");
  for (const locale of ["zh-CN", "en"] as const) {
    if (locale === "en") await page.getByRole("button", { name: "English", exact: true }).click();
    await page.getByRole("textbox", { name: locale === "en" ? "Search" : "搜索", exact: true }).fill(model);
    const card = page.getByRole("article").filter({ hasText: model });
    await card.getByRole("button", { name: locale === "en" ? "Model details" : "模型详情", exact: true }).click();
    const detail = page.getByRole("dialog");
    const table = detail.getByRole("table", { name: locale === "en" ? "Model pricing" : "模型价格", exact: true });
    await expect(table.getByRole("row")).toHaveCount(5);
    const text = table.getByRole("row").filter({ has: page.getByText("text", { exact: true }) });
    const audio = table
      .getByRole("row")
      .filter({ has: page.getByText(locale === "en" ? "Audio" : "音频", { exact: true }) });
    const output = table
      .getByRole("row")
      .filter({ has: page.getByRole("cell", { name: locale === "en" ? "Output" : "输出", exact: true }) });
    await expect(text).toContainText("$0.25");
    await expect(audio).toContainText("$0.5");
    await expect(output).toContainText("$1.5");
    const search = table
      .getByRole("row")
      .filter({ has: page.getByText(locale === "en" ? "Web search" : "联网搜索", { exact: true }) });
    await expect(search).toContainText("$0.014");
    await expect(table).not.toContainText(locale === "en" ? "Price unavailable" : "价格不可用");
    await test.info().attach("text-audio-prices-" + locale, {
      body: await detail.screenshot({ animations: "disabled" }),
      contentType: "image/png",
    });
    await page.keyboard.press("Escape");
    await expect(detail).toHaveCount(0);
  }
  await page.getByRole("button", { name: "中文", exact: true }).click();
}

/** 在真实 Playground 选择模型及 Chat 端点，提交英文纯文本，返回成功响应对应的账单 ID。
 * 参数是已登录中文页面和模型名；保存当前 stream 偏好后由调用方在 finally 恢复，不修改任何已有会话。 */
async function submitTextInPlayground(page: Page, model: string) {
  await page.evaluate(() => sessionStorage.setItem("streamingEnabled", "false"));
  await stableGoto(page, "/playground");
  await page.getByPlaceholder(t("Select a Model"), { exact: true }).click();
  await page.getByRole("option", { name: model, exact: true }).click();
  await page.getByPlaceholder(t("Select an endpoint"), { exact: true }).click();
  await page
    .getByRole("option")
    .filter({ has: page.getByText("/v1/chat/completions", { exact: true }) })
    .click();
  const prompt = "Verify modality pricing: text.";
  const editor = page.getByPlaceholder(t("Type your message... (Shift+Enter for new line)")).filter({ visible: true });
  await editor.fill(prompt);
  const pending = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.endsWith("/chat/completions") && response.request().method() === "POST",
  );
  await page.getByRole("button", { name: t("Send message") }).click();
  const response = await pending;
  expect(response.status(), await response.text()).toBe(200);
  expect(response.request().postDataJSON().messages).toEqual(
    expect.arrayContaining([{ role: "user", content: prompt }]),
  );
  await expect(page.getByText("modality-pricing-verified", { exact: true }).last()).toBeVisible();
  expect(Number(response.headers()["x-litellm-response-cost"])).toBeCloseTo(expectedCost, 12);
  return response.headers()["x-litellm-call-id"];
}

/** 仅为本轮已收费部署移除数据库冻结快照，随后从价格更新页面重新确认；参数含页面、凭据及唯一部署身份。
 * 同价目录回落仍必须可选，确认后核对真实 PG 和公开 API 四价、已匹配状态；不调用普通模型编辑以免把内存旧价写回。
 * 无返回值、无历史账单写入；调用方随后验证新请求和既有账单，finally 删除本例部署。 */
async function upgradeLegacySnapshot(
  page: Page,
  headers: Record<string, string>,
  identity: { modelID: string; modelName: string },
) {
  const snapshot = legacyModalitySnapshot({
    runDir: process.env.E2E_RUN_DIR,
    database: process.env.E2E_DATABASE || "xhub",
    ...identity,
  });
  snapshot.remove();
  expect(snapshot.read()).toEqual({ rates: null, revision: null });
  /** 读取最新持久部署预览并按本例 ID 精确定位，错误立即失败；不改目录或模型价格。 */
  const preview = async () => {
    const response = await page.request.get(GATEWAY + "/price/deployments", { headers });
    expect(response.status(), await response.text()).toBe(200);
    return (await response.json()).deployments.find((item: { id: string }) => item.id === identity.modelID);
  };
  const before = await preview();
  const expectedPreview = { changed: true, reason: "", manual: false, base_model: catalogModel };
  expect(before).toMatchObject(expectedPreview);
  // 证明是同价但缺少冻结证据，避免仅因报价不同而误通过旧部署升级回归。
  for (const rates of [before.current, before.proposed]) {
    expect(rates).toHaveLength(4);
    expect(rates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ side: "input", variant: "text", usd: 0.00000025 }),
        expect.objectContaining({ side: "input", variant: "a", usd: 0.0000005 }),
        expect.objectContaining({ side: "output", measure: "token", usd: 0.0000015 }),
        expect.objectContaining({ source_key: "web_search_req", usd: 0.014 }),
      ]),
    );
  }
  await stableGoto(page, "/price-data");
  await page.getByRole("tab", { name: "部署价格更新", exact: true }).click();
  const section = page.getByRole("region", { name: "部署价格更新", exact: true });
  const row = section.getByRole("row").filter({ hasText: identity.modelName });
  const checkbox = row.getByRole("checkbox", { name: "选择 " + identity.modelName, exact: true });
  await expect(checkbox).toBeEnabled();
  await checkbox.check();
  await section.getByRole("button", { name: "核对已选价格（1）", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "确认更新 1 个部署", exact: true });
  const applied = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname.endsWith("/price/deployments/apply") && response.request().method() === "POST",
  );
  await dialog.getByRole("button", { name: "确认更新价格", exact: true }).click();
  const response = await applied;
  expect(response.status(), await response.text()).toBe(200);
  await expect(dialog).toHaveCount(0);
  await expect(row).toHaveCount(0);
  const frozen = snapshot.read();
  expect(frozen.revision).toEqual(expect.any(String));
  expect(frozen.revision).not.toBe("");
  const stored = frozen.rates;
  expect(stored).toHaveLength(4);
  expect(stored).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ source_key: "t_input", variant: "text", usd: 0.00000025 }),
      expect.objectContaining({ source_key: "a_input", variant: "a", usd: 0.0000005 }),
      expect.objectContaining({ source_key: "output", usd: 0.0000015 }),
      expect.objectContaining({ source_key: "web_search_req", usd: 0.014 }),
    ]),
  );
  const available = await page.request.get(GATEWAY + "/model/available", { headers });
  expect(available.status()).toBe(200);
  const publicModel = (await available.json()).data.find((item: { id: string }) => item.id === identity.modelName);
  expect(publicModel.rates).toHaveLength(4);
  expect(publicModel.rates).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ side: "input", variant: "text", usd: 0.00000025 }),
      expect.objectContaining({ side: "input", variant: "a", usd: 0.0000005 }),
      expect.objectContaining({ side: "output", measure: "token", usd: 0.0000015 }),
    ]),
  );
  expect(await preview()).toMatchObject({ changed: false, reason: "" });
}

/** 真实 catalog 创建保留 text/audio 分价；我的模型双语可见，Playground 与 SSE 文本请求按用量入账。
 * 缺分桶、音图/缓存/未知输入和音频请求保留 unpriced；真实 400 可见且零扣费。
 * 同价旧部署缺快照时仍能从价格更新页面确认，持久保存完整价目且不追改历史账单。
 * 前置专属 schema、本地 fixture；finally 删除部署、恢复目录与浏览器偏好，运行器回收账单和进程。 */
test("catalog text and audio prices bill confirmed text and retain unpriced boundaries", async ({ page }) => {
  requireIsolatedFixture();
  await loginAdmin(page);
  const bearer = await sessionBearer(page);
  const headers = { Authorization: "Bearer " + bearer };
  const model = "modality-catalog-" + Date.now();
  const previousStreaming = await page.evaluate(() => sessionStorage.getItem("streamingEnabled"));
  let previousFixture: boolean | undefined;
  let modelID = "";
  try {
    const enabled = await page.request.post(UPSTREAM + "/e2e/market-modality", { data: { enabled: true } });
    expect(enabled.status(), await enabled.text()).toBe(200);
    previousFixture = (await enabled.json()).previous;
    expect(typeof previousFixture).toBe("boolean");
    expect((await page.request.post(GATEWAY + "/reload/model_cost_map", { headers })).status()).toBe(200);
    const created = await page.request.post(GATEWAY + "/model/new", {
      headers,
      data: {
        model_name: model,
        litellm_params: {
          model: "e2e-modality-upstream",
          api_base: UPSTREAM,
          api_key: "sk-fake",
          custom_llm_provider: "openai",
        },
        model_info: {
          base_model: catalogModel,
          pricing_source: "catalog",
          transport: "bypass_openai_chat",
          endpoint_types: ["chat"],
        },
      },
    });
    expect(created.status(), await created.text()).toBe(200);
    modelID = (await created.json()).model_info.id;
    const available = await page.request.get(GATEWAY + "/model/available", { headers });
    expect(available.status()).toBe(200);
    const granted = (await available.json()).data.find((row: { id: string }) => row.id === model);
    expect(granted.rates).toHaveLength(4);
    expect(granted.rates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ side: "input", variant: "text", usd: 0.00000025 }),
        expect.objectContaining({ side: "input", variant: "a", usd: 0.0000005 }),
        expect.objectContaining({ side: "output", usd: 0.0000015 }),
      ]),
    );
    await inspectPublicPrices(page, model);
    const textCallID = await submitTextInPlayground(page, model);
    const bill = await readBill(page, headers, textCallID);
    expect(bill).toMatchObject({ status: "success", spend: expectedCost });
    const appliedText = {
      side: "input",
      variant: "text",
      source_key: "t_input",
      quantity: 40,
      usd: 0.00000025,
    };
    const expectedBreakdown = {
      source: "snapshot",
      pricing_status: "priced",
      total_cost: expectedCost,
      applied: expect.arrayContaining([
        expect.objectContaining(appliedText),
        expect.objectContaining({ side: "output", quantity: 2, usd: 0.0000015 }),
      ]),
    };
    expect(bill.metadata.cost_breakdown).toMatchObject(expectedBreakdown);
    await upgradeLegacySnapshot(page, headers, { modelID, modelName: model });
    const confirmed = await invokeFromBrowser(page, bearer, { model, scenario: "text" });
    expect(confirmed.status, confirmed.text).toBe(200);
    expect((await readBill(page, headers, confirmed.callID)).metadata.cost_breakdown).toMatchObject(expectedBreakdown);
    const previousBill = await readBill(page, headers, textCallID);
    expect(previousBill.spend).toBe(bill.spend);
    expect(previousBill.metadata.cost_breakdown).toEqual(bill.metadata.cost_breakdown);
    const stream = await invokeFromBrowser(page, bearer, { model, scenario: "text", stream: true });
    expect(stream.status, stream.text).toBe(200);
    expect(stream.text).toContain("[DONE]");
    expect((await readBill(page, headers, stream.callID)).metadata.cost_breakdown).toMatchObject({
      pricing_status: "priced",
      total_cost: expectedCost,
    });
    let unknownID: string | null = null;
    for (const scenario of [
      "missing-details",
      "audio-usage",
      "image-usage",
      "partial-text",
      "unknown-modality",
      "cached-text",
      "requested-audio",
    ]) {
      const result = await invokeFromBrowser(page, bearer, { model, scenario });
      expect(result.status, scenario + ": " + result.text).toBe(200);
      const unknown = await readBill(page, headers, result.callID);
      expect(unknown, scenario).toMatchObject({ status: "success", spend: 0 });
      expect(unknown.metadata.cost_breakdown, scenario).toMatchObject({
        pricing_status: "unpriced",
        total_cost: 0,
        applied: [],
      });
      unknownID = result.callID;
    }
    await stableGoto(page, "/logs?log_id=" + unknownID);
    await expect(page.getByRole("dialog")).toContainText("费率未知，待核价");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "English", exact: true }).click();
    await stableGoto(page, "/logs?log_id=" + unknownID);
    await expect(page.getByRole("dialog")).toContainText("Pricing unavailable");
    await page.keyboard.press("Escape");
    const failed = await invokeFromBrowser(page, bearer, { model, scenario: "failure" });
    expect(failed.status, failed.text).toBe(400);
    expect(failed.text).toContain("Modality fixture rejected this request.");
    expect(await readBill(page, headers, failed.callID)).toMatchObject({ status: "error", spend: 0 });
    await stableGoto(page, "/logs?log_id=" + failed.callID);
    await expect(page.getByRole("dialog")).toContainText("Modality fixture rejected this request.");
  } finally {
    try {
      if (modelID)
        expect((await page.request.post(GATEWAY + "/model/delete", { headers, data: { id: modelID } })).status()).toBe(
          200,
        );
      const remaining = await page.request.get(GATEWAY + "/model/available", { headers });
      expect(JSON.stringify((await remaining.json()).data)).not.toContain(model);
    } finally {
      if (previousFixture !== undefined) {
        expect(
          (await page.request.post(UPSTREAM + "/e2e/market-modality", { data: { enabled: previousFixture } })).status(),
        ).toBe(200);
        expect((await page.request.post(GATEWAY + "/reload/model_cost_map", { headers })).status()).toBe(200);
      }
      await page.evaluate((value) => {
        if (value === null) sessionStorage.removeItem("streamingEnabled");
        else sessionStorage.setItem("streamingEnabled", value);
      }, previousStreaming);
    }
  }
});
