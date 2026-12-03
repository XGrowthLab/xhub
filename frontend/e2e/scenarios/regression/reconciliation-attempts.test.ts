import { expect, test } from "@playwright/test";
import { createSource, openCollection, openFinding, openHistory } from "../../reconciliation-source";
import { once } from "node:events";
import { createServer } from "node:http";
import { GATEWAY, loginAdmin, sessionBearer, stableGoto } from "../../helpers";

/** 真实浏览器验证 A 失败回退 B、缓存零出站、失败确认与重开、上游直连分类及双语原因，保留零金额和冻结证据。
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
      await page.getByText("核对范围与金额详情", { exact: true }).click();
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
    await openHistory(page, "en");
    await openFinding(page, "attempt-upstream-1", "en");
    await expect(page.getByText("Attempt 1", { exact: true })).toBeVisible();
    await expect(page.getByText("Upstream HTTP 400", { exact: true })).toBeVisible();
    expect(observed).toHaveLength(2);
    await page.keyboard.press("Escape");
    // 消费文件不含失败尝试时仍保留 XHub 证据，不用未知或零代替缺少的上游账单。
    await openCollection(page, "en", "file");
    await page.getByLabel("Start date", { exact: true }).fill(day);
    await page.getByLabel("End date", { exact: true }).fill(day);
    await page.getByLabel("Quota per USD (historical file conversion)", { exact: true }).fill("500000");
    await page.getByLabel("Choose billing file", { exact: true }).setInputFiles({
      name: "unrelated-consumption.json",
      mimeType: "application/json",
      buffer: Buffer.from(
        JSON.stringify([
          {
            id: 3,
            request_id: "direct-upstream-only",
            user_id: 7,
            token_id: 3,
            type: 2,
            created_at: Math.floor(Date.now() / 1000),
            model_name: "provider-a",
            quota: 1,
          },
        ]),
      ),
    });
    const unmatchedResponse = page.waitForResponse(
      (r) => r.url().endsWith(`/sources/${sources[0]}/runs`) && r.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Confirm import and reconcile", exact: true }).click();
    const unmatchedResult = await unmatchedResponse;
    expect(unmatchedResult.status(), await unmatchedResult.text()).toBe(200);
    const unmatchedRun = await unmatchedResult.json();
    const failed = unmatchedRun.findings.find((finding: { status: string }) => finding.status === "unmatched_xhub");
    expect(failed.xhub_amount).toBe("0");
    expect(failed.supplier_amount).toBeUndefined();
    expect(failed.difference).toBeUndefined();
    expect(failed.xhub_record.status_code).toBe(400);
    for (const locale of ["en", "zh-CN"] as const) {
      if (locale === "zh-CN") await page.getByRole("button", { name: "中文", exact: true }).click();
      const en = locale === "en";
      const failedDrawer = await openFinding(page, observed[0], locale);
      await expect(
        failedDrawer.getByText(en ? /This request returned HTTP 400/ : /本次请求返回 HTTP 400/),
      ).toBeVisible();
      await failedDrawer.getByText(en ? "Original recorded amounts" : "查看原始记账金额", { exact: true }).click();
      // 概览与展开原值统一去尾零，两处零金额都应可见，不能靠旧六个尾零区分证据区域。
      await expect(failedDrawer.getByText("0 USD", { exact: true }).filter({ visible: true })).toHaveCount(2);
      await expect(
        failedDrawer
          .getByText(en ? "No matching supplier bill" : "未匹配上游账单", { exact: true })
          .filter({ visible: true }),
      ).toHaveCount(2);
      await expect(
        failedDrawer.getByText(en ? "Cannot compare" : "无法比较", { exact: true }).filter({ visible: true }),
      ).toHaveCount(2);
      await expect(failedDrawer.getByText(en ? "Unknown" : "未知", { exact: true })).toHaveCount(0);
      await page.keyboard.press("Escape");
      const failedRow = page
        .getByRole("table", { name: /^(Comparison records|对账记录)$/ })
        .getByRole("row")
        .filter({ has: page.getByRole("button", { name: en ? "View evidence" : "查看证据", exact: true }) });
      await expect(failedRow).toContainText(en ? "No matching supplier bill" : "未匹配上游账单");
      await expect(failedRow.getByText("0", { exact: true })).toBeVisible();
    }
    expect(
      await (await page.request.get(GATEWAY + `/reconciliation/runs/${unmatchedRun.id}`, { headers })).json(),
    ).toEqual(unmatchedRun);
    // 文件完整性未证明，失败先留待核查；只有真实后台接受人工证据后才移动分组，刷新也不能丢失。
    await page.getByLabel("筛选模型、请求、尝试或供应商", { exact: true }).fill("");
    await expect(page.getByText("2 条待核查 · 0 条金额差异", { exact: true })).toBeVisible();
    await openFinding(page, observed[0]);
    await page.getByRole("tab", { name: "处理差异", exact: true }).click();
    const failedReview = page.getByRole("region", { name: "人工差异处理", exact: true });
    await failedReview.getByLabel("处理动作", { exact: true }).selectOption("confirm_failure");
    await failedReview.getByLabel("失败原因", { exact: true }).selectOption("invalid_request");
    await failedReview
      .getByLabel("理由与依据", { exact: true })
      .fill("已核对本地上游：上下文超限返回 400，无用量和扣费。");
    const confirmedResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/runs/${unmatchedRun.id}/resolutions`) && response.request().method() === "POST",
    );
    await failedReview.getByRole("button", { name: "追加处理记录", exact: true }).click();
    const confirmed = await confirmedResponse;
    expect(confirmed.status(), await confirmed.text()).toBe(200);
    expect(await confirmed.json()).toMatchObject({
      action: "confirm_failure",
      category: "request_failed",
      cause: "invalid_request",
      revision: 1,
    });
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("table", { name: "对账记录", exact: true }).getByText("请求失败", { exact: true }),
    ).toHaveCount(1);
    await expect(page.getByText("1 条待核查 · 0 条金额差异", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "English", exact: true }).click();
    await stableGoto(page, "/reconciliation");
    await page.getByLabel("Source", { exact: true }).selectOption(sources[0]);
    await openHistory(page, "en", unmatchedRun.id);
    await page.getByLabel("Review status", { exact: true }).selectOption("failed");
    await expect(
      page.getByRole("table", { name: "Comparison records", exact: true }).getByText("Request failed", { exact: true }),
    ).toHaveCount(1);
    await openFinding(page, observed[0], "en");
    await page.getByRole("tab", { name: "Review finding", exact: true }).click();
    const englishReview = page.getByRole("region", { name: "Manual review", exact: true });
    await expect(englishReview).toContainText("已核对本地上游：上下文超限返回 400，无用量和扣费。");
    await englishReview.getByLabel("Review action", { exact: true }).selectOption("reopen");
    await englishReview
      .getByLabel("Reason and evidence", { exact: true })
      .fill("Recheck the supplier's final charge before closing.");
    await englishReview.getByRole("button", { name: "Append review record", exact: true }).click();
    await expect(englishReview.getByText("Review state: Open · Revision 2", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByText("2 records to review · 0 amount differences", { exact: true })).toBeVisible();
    await page.getByLabel("Review status", { exact: true }).selectOption("failed");
    await expect(page.getByRole("table", { name: "Comparison records", exact: true }).getByRole("row")).toHaveCount(1);
    await openFinding(page, observed[0], "en");
    await page.getByRole("tab", { name: "Review finding", exact: true }).click();
    await englishReview.getByLabel("Review action", { exact: true }).selectOption("confirm_failure");
    await englishReview.getByLabel("Failure cause", { exact: true }).selectOption("invalid_request");
    await englishReview
      .getByLabel("Reason and evidence", { exact: true })
      .fill("Rechecked the local upstream response and zero usage; no charge.");
    await englishReview.getByRole("button", { name: "Append review record", exact: true }).click();
    await expect(englishReview.getByText(/Revision 3/).first()).toBeVisible();
    await page.keyboard.press("Escape");
    // 上游单边账单须明确确认绕过 XHub；与请求失败使用不同分类，原本缺配对的金额不能补零。
    await openFinding(page, "direct-upstream-only", "en");
    await page.getByRole("tab", { name: "Review finding", exact: true }).click();
    await englishReview.getByLabel("Review action", { exact: true }).selectOption("confirm_direct_call");
    await englishReview
      .getByLabel("Reason and evidence", { exact: true })
      .fill("The fixture's independent upstream invocation did not pass through XHub.");
    const directResponse = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/runs/${unmatchedRun.id}/resolutions`) && response.request().method() === "POST",
    );
    await englishReview.getByRole("button", { name: "Append review record", exact: true }).click();
    const direct = await directResponse;
    expect(direct.status(), await direct.text()).toBe(200);
    expect(await direct.json()).toMatchObject({
      action: "confirm_direct_call",
      category: "direct_upstream",
      revision: 1,
    });
    await page.keyboard.press("Escape");
    await expect(page.getByText("0 records to review · 0 amount differences", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Clear filters", exact: true }).click();
    await expect(page.getByRole("button", { name: /^Supplier bill · XHub unmatched\s*1$/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^XHub bill · supplier unmatched\s*1$/ })).toBeVisible();
    await page.getByLabel("Review status", { exact: true }).selectOption("failed");
    await expect(page.getByRole("table", { name: "Comparison records", exact: true }).getByRole("row")).toHaveCount(2);
    await page.getByLabel("Review status", { exact: true }).selectOption("explained");
    await expect(
      page
        .getByRole("table", { name: "Comparison records", exact: true })
        .getByText("Reviewed with evidence", { exact: true }),
    ).toHaveCount(1);
    const reviewSummary = await page.request.get(GATEWAY + `/reconciliation/runs/${unmatchedRun.id}/review-summary`, {
      headers,
    });
    expect(reviewSummary.status(), await reviewSummary.text()).toBe(200);
    expect((await reviewSummary.json()).resolutions[failed.id]).toMatchObject({
      action: "confirm_failure",
      revision: 3,
      cause: "invalid_request",
    });
    expect(
      await (await page.request.get(GATEWAY + `/reconciliation/runs/${unmatchedRun.id}/export`, { headers })).json(),
    ).toEqual(unmatchedRun);
    // 新动作在审计页有可读的双语名称；原始人工说明不随界面语言改写。
    await stableGoto(page, "/audit-logs");
    await page.getByTestId("datatable-filters-trigger").click();
    await page.getByPlaceholder("Enter object ID…").fill(failed.id);
    await page.getByRole("button", { name: "Apply Filters", exact: true }).click();
    await expect(page.getByRole("row").filter({ hasText: "Confirm request failure" })).toHaveCount(2);
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await expect(page.getByRole("row").filter({ hasText: "确认请求失败" })).toHaveCount(2);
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
