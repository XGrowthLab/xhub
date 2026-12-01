import { expect, test, type Page } from "@playwright/test";
import { once } from "node:events";
import { createServer } from "node:http";
import { GATEWAY, loginAdmin, sessionBearer, stableGoto } from "../../helpers";

/** 在真实页面创建账单源；参数为页面、来源名称和既有供应商名称，返回保存后的来源 ID。
 * 只写本测试隔离库，调用方负责删除来源；与模型真实调用形成完整 UI/后台/数据面验收。 */
async function createSource(page: Page, name: string, supplier: string, account: string) {
  await page.getByRole("button", { name: "新增数据源", exact: true }).click();
  await page.getByLabel("名称", { exact: true }).fill(name);
  await page.getByLabel("上游账号标识", { exact: true }).fill(account);
  await page.getByLabel("上游 Key 标识（逗号分隔）", { exact: true }).fill("3");
  await page.getByLabel("账期时区", { exact: true }).fill("UTC");
  await page.getByRole("checkbox", { name: supplier, exact: true }).check();
  const response = page.waitForResponse(
    (res) => res.url().endsWith("/reconciliation/sources") && res.request().method() === "POST",
  );
  await page.getByRole("button", { name: "保存数据源", exact: true }).click();
  const saved = await response;
  expect(saved.status(), await saved.text()).toBe(200);
  return (await saved.json()).id as string;
}

/** 验证平台独立入口、多供应商范围、真实推理账单、重复导入、双语错误/结果、人工处理审计和证据导出。
 * 上游只固定模型响应，不 mock XHub API；所有来源/部署/凭据在 finally 删除，批次随隔离 schema 清理。 */
test("platform reconciliation links real bills and keeps suppliers isolated", async ({ page }) => {
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const suffix = String(Date.now());
  const upstream = createServer((request, response) => {
    request.resume();
    response.writeHead(200, {
      "Content-Type": "application/json",
      "X-Oneapi-Request-Id": "supplier-request-20261201-18164533191410008268d9d6BjK9swhB",
    });
    const message = {
      id: "message-fixture",
      type: "message",
      role: "assistant",
      model: "fixture",
      stop_reason: "end_turn",
      content: [{ type: "text", text: "Hello." }],
      usage: { input_tokens: 100, output_tokens: 20 },
    };
    response.end(JSON.stringify(message));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const port = (upstream.address() as { port: number }).port;
  const sources: string[] = [];
  const models: string[] = [];
  const credentials: string[] = [];
  let headers: Record<string, string> = {};
  try {
    await loginAdmin(page);
    headers = { Authorization: "Bearer " + (await sessionBearer(page)) };
    for (const index of [1, 2]) {
      const name = `bill-supplier-${index}-${suffix}`;
      const created = await page.request.post(GATEWAY + "/credentials", {
        headers,
        data: {
          credential_name: name,
          credential_values: {
            api_base: `http://127.0.0.1:${port}/v1`,
            api_key: "fixture",
            custom_llm_provider: "anthropic",
          },
        },
      });
      expect(created.status(), await created.text()).toBe(200);
      credentials.push(name);
      const model = `bill-model-${index}-${suffix}`;
      const deployment = await page.request.post(GATEWAY + "/model/new", {
        headers,
        data: {
          model_name: model,
          litellm_params: {
            model: "fixture",
            litellm_credential_name: name,
            custom_llm_provider: "anthropic",
            input_cost_per_token: 0.000001,
            output_cost_per_token: 0.000002,
          },
          model_info: {
            transport: "bypass_anthropic_messages",
            pricing_source: "manual",
            endpoint_types: ["messages"],
          },
        },
      });
      expect(deployment.status(), await deployment.text()).toBe(200);
      models.push((await deployment.json()).model_info.id);
      const call = await page.request.post(GATEWAY + "/v1/messages", {
        headers,
        data: { model, max_tokens: 20, messages: [{ role: "user", content: "Verify this supplier bill." }] },
      });
      expect(call.status(), await call.text()).toBe(200);
      const callID = call.headers()["x-litellm-call-id"];
      await expect
        .poll(async () => (await page.request.get(GATEWAY + "/spend/logs/ui/" + callID, { headers })).status())
        .toBe(200);
    }
    await stableGoto(page, "/reconciliation");
    await expect(page.getByRole("heading", { name: "对账", exact: true })).toBeVisible();
    sources.push(await createSource(page, "Source A " + suffix, credentials[0], "7"));
    await page.getByLabel("开始日期", { exact: true }).fill(day);
    await page.getByLabel("结束日期", { exact: true }).fill(day);
    await page.getByLabel("每美元 quota 数量（历史文件换算依据）", { exact: true }).fill("500000");
    const records = [
      {
        request_id: "supplier-request-20261201-18164533191410008268d9d6BjK9swhB",
        user_id: 7,
        token_id: 3,
        type: 2,
        created_at: Math.floor(now.getTime() / 1000),
        model_name: "fixture",
        quota: 70,
        prompt_tokens: 100,
        completion_tokens: 20,
        credential: "must-not-export",
      },
    ];
    await page.getByLabel("选择账单文件", { exact: true }).setInputFiles({
      name: "supplier-a.json",
      mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify(records)),
    });
    await expect(page.getByText(/已解析 1 条/)).toBeVisible();
    const runResponse = page.waitForResponse(
      (res) => res.url().endsWith(`/sources/${sources[0]}/runs`) && res.request().method() === "POST",
    );
    await page.getByRole("button", { name: "确认导入并核对", exact: true }).click();
    const response = await runResponse;
    expect(response.status(), await response.text()).toBe(200);
    const run = await response.json();
    expect(run.matched_count).toBe(1);
    expect(run.findings).toHaveLength(1);
    expect(run.findings[0].supplier_amount).toBe("0.00014");
    await expect(page.getByText("供应商记录 1 条，已关联 1 条。")).toBeVisible();
    // 真实长请求编号在窄屏仍有可读列宽；只在明细容器横滚，金额原文与导出不作舍入。
    const originalViewport = page.viewportSize();
    await page.setViewportSize({ width: 860, height: 900 });
    const requestCell = page.getByRole("cell", {
      name: "supplier-request-20261201-18164533191410008268d9d6BjK9swhB",
      exact: true,
    });
    await expect(requestCell).toBeVisible();
    const requestBox = await requestCell.boundingBox();
    expect(requestBox?.width, "长请求编号应保持至少160px可读宽度").toBeGreaterThanOrEqual(160);
    const ledgerTable = page.getByRole("region", { name: "核对结果", exact: true }).getByRole("table");
    const overflow = await ledgerTable.evaluate((table) => ({
      content: table.scrollWidth,
      container: table.parentElement!.clientWidth,
      viewport: window.innerWidth,
      document: document.documentElement.scrollWidth,
    }));
    expect(overflow.content, "明细应在容器内横向滚动").toBeGreaterThan(overflow.container);
    expect(overflow.document, "不能把整个页面撑出视口").toBeLessThanOrEqual(overflow.viewport + 1);
    if (originalViewport) await page.setViewportSize(originalViewport);

    await expect(page.getByText("采集范围尚不完整，不能判断全部一致。")).toBeVisible();
    await expect(page.getByText("文件按账单内容指纹去重；相同内容不能证明只有一个原始计费事件。")).toBeVisible();
    const repeated = page.waitForResponse(
      (res) => res.url().endsWith(`/sources/${sources[0]}/runs`) && res.request().method() === "POST",
    );
    await page.getByRole("button", { name: "确认导入并核对", exact: true }).click();
    expect((await (await repeated).json()).id).toBe(run.id);
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "导出证据", exact: true }).click();
    const stream = await (await download).createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream!) chunks.push(Buffer.from(chunk));
    const exported = Buffer.concat(chunks).toString();
    expect(exported).not.toContain("must-not-export");
    expect(JSON.parse(exported).id).toBe(run.id);
    expect(JSON.parse(exported).totals).toEqual(run.totals);
    expect(JSON.parse(exported).findings[0].supplier_amount).toBe(run.findings[0].supplier_amount);
    expect(JSON.parse(exported).findings[0].xhub_amount).toBe(run.findings[0].xhub_amount);

    // 人工动作只追加解释：核对金额、原始批次和实际余额均保持原样，版本冲突不能覆盖别人意见。
    await page.getByRole("button", { name: "处理差异", exact: true }).click();
    const review = page.getByRole("region", { name: "人工差异处理", exact: true });
    await expect(review.getByText("尚无人工处理记录。")).toBeVisible();
    await review.getByLabel("理由与依据", { exact: true }).fill("上游 quota 舍入，保留原账单");
    const resolutionResponse = page.waitForResponse(
      (res) => res.url().endsWith(`/runs/${run.id}/resolutions`) && res.request().method() === "POST",
    );
    await review.getByRole("button", { name: "追加处理记录", exact: true }).click();
    const resolution = await resolutionResponse;
    expect(resolution.status(), await resolution.text()).toBe(200);
    const accepted = await resolution.json();
    expect(accepted.state).toBe("accepted");
    expect(accepted.actor.id).toBeTruthy();
    expect(accepted.created_at).toBeTruthy();
    await expect(review.getByText("处理状态：已确认合理差异 · 版本 1")).toBeVisible();
    const stale = await page.request.post(GATEWAY + `/reconciliation/runs/${run.id}/resolutions`, {
      headers,
      data: {
        finding_id: run.findings[0].id,
        action: "waiting_supplier",
        reason: "Stale decision must not persist",
        expected_revision: 0,
      },
    });
    expect(stale.status()).toBe(409);
    await review.getByLabel("处理动作", { exact: true }).selectOption("waiting_supplier");
    await review.getByLabel("理由与依据", { exact: true }).fill("等待供应商提供舍入规则");
    await review.getByRole("button", { name: "追加处理记录", exact: true }).click();
    await expect(review.getByText("处理状态：等待供应商 · 版本 2")).toBeVisible();
    await page.getByRole("button", { name: "English", exact: true }).click();
    await expect(
      page.getByText(
        "Files are deduplicated by bill content fingerprints. Identical content does not prove that there was only one original billing event.",
      ),
    ).toBeVisible();
    const englishReview = page.getByRole("region", { name: "Manual review", exact: true });
    await expect(englishReview.getByText("等待供应商提供舍入规则")).toBeVisible();
    await englishReview.getByLabel("Review action", { exact: true }).selectOption("reopen");
    await englishReview.getByLabel("Reason and evidence", { exact: true }).fill("Supplier revised its explanation");
    await englishReview.getByRole("button", { name: "Append review record", exact: true }).click();
    await expect(englishReview.getByText("Review state: Open · Revision 3")).toBeVisible();
    const history = await page.request.get(
      GATEWAY + `/reconciliation/runs/${run.id}/resolutions?finding_id=${run.findings[0].id}&limit=2`,
      { headers },
    );
    const historyBody = await history.json();
    expect(historyBody.data).toHaveLength(2);
    expect(historyBody.latest.revision).toBe(3);
    expect(historyBody.next_before_revision).toBe(2);
    const unchanged = await page.request.get(GATEWAY + `/reconciliation/runs/${run.id}`, { headers });
    expect(await unchanged.json()).toEqual(run);
    await page.getByRole("button", { name: "中文", exact: true }).click();

    sources.push(await createSource(page, "Source B " + suffix, credentials[1], "8"));
    await expect(page.getByText("此数据源尚无对账批次。")).toBeVisible();
    await expect(page.getByRole("table")).toHaveCount(0);
    await page.getByRole("button", { name: "English", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Reconciliation", exact: true })).toBeVisible();
    await page.getByLabel("Source", { exact: true }).selectOption(sources[0]);
    await page.getByRole("button", { name: /· 1$/ }).click();
    await expect(page.getByText("1 supplier records; 1 linked.")).toBeVisible();
    await expect(page.getByText("Imported file coverage has not been verified")).toBeVisible();
    await page
      .getByLabel("Choose billing file", { exact: true })
      .setInputFiles({ name: "invalid.json", mimeType: "application/json", buffer: Buffer.from("not valid JSON") });
    await expect(page.getByRole("alert").filter({ hasText: "Invalid billing file or record count." })).toHaveText(
      "Invalid billing file or record count.",
    );
    const persisted = await page.request.get(GATEWAY + "/reconciliation/runs/" + run.id, { headers });
    expect((await persisted.json()).matched_count).toBe(1);
    const audit = await page.request.get(GATEWAY + "/audit/logs?object_id=" + run.findings[0].id, { headers });
    const auditBody = await audit.json();
    expect(auditBody.total).toBe(3);
    expect(auditBody.audit_logs.every((row: { actor_id: string }) => !!row.actor_id)).toBe(true);
    await stableGoto(page, "/audit-logs");
    await page.getByTestId("datatable-filters-trigger").click();
    await page.getByPlaceholder("Enter object ID…").fill(run.findings[0].id);
    await page.getByRole("button", { name: "Apply Filters", exact: true }).click();
    await expect(page.getByRole("row").filter({ hasText: "Accept explained difference" })).toHaveCount(1);
    await expect(page.getByRole("row").filter({ hasText: "Reopen difference review" })).toHaveCount(1);
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await expect(page.getByRole("row").filter({ hasText: "确认合理差异" })).toHaveCount(1);
    await expect(page.getByRole("row").filter({ hasText: "等待供应商说明" })).toHaveCount(1);
  } finally {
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
      await expect(page.getByText(`尝试 ${index + 1}`, { exact: true })).toBeVisible();
      await expect(page.getByText(`上游 HTTP ${index === 0 ? 400 : 200}`, { exact: true })).toBeVisible();
      await expect(page.getByText(`XHub 请求：${callID}`, { exact: true })).toBeVisible();
      await expect(page.getByRole("row").filter({ hasText: `attempt-upstream-${index + 1}` })).toContainText(
        credentials[index],
      );
      await expect(
        page.getByText("本地响应缓存命中不会请求上游，也不会生成上游尝试。历史证据缺失不能视为零出站。"),
      ).toBeVisible();
    }
    await page.getByRole("button", { name: "English", exact: true }).click();
    await expect(page.getByText("Attempt 2", { exact: true })).toBeVisible();
    await expect(page.getByText("Upstream HTTP 200", { exact: true })).toBeVisible();
    await page.getByLabel("Source", { exact: true }).selectOption(sources[0]);
    await expect(page.getByText("Attempt 2", { exact: true })).toHaveCount(0);
    await page.getByRole("button", { name: /· 1$/ }).click();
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
