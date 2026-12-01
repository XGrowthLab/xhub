import { expect, test } from "@playwright/test";
import { once } from "node:events";
import { createServer } from "node:http";
import { GATEWAY, loginAdmin, sessionBearer, stableGoto } from "../../helpers";

/** 验证真实页面配置API来源→排队→后台采集→真实推理费用关联→启停计划→失败退避/取消及语言切换。
 * 本地上游同时提供推理和本人账单契约，XHub API及数据库均不mock；finally删除本测试资源并关闭监听。 */
test("reconciliation jobs persist, collect real bills and recover visibly", async ({ page }) => {
  const suffix = String(Date.now());
  const supplier = "job-supplier-" + suffix;
  const model = "job-model-" + suffix;
  const upstreamID = "job-request-" + suffix;
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  let failing = false;
  let refreshes = 0;
  const record = {
    request_id: upstreamID,
    user_id: 7,
    token_id: 3,
    type: 2,
    created_at: Math.floor(now.getTime() / 1000),
    model_name: "fixture",
    quota: 7,
    prompt_tokens: 10,
    completion_tokens: 2,
  };
  const responseBody = {
    id: "msg_job",
    type: "message",
    role: "assistant",
    model: "fixture",
    stop_reason: "end_turn",
    content: [{ type: "text", text: "Hello." }],
    usage: { input_tokens: 10, output_tokens: 2 },
  };
  const upstream = createServer((request, response) => {
    request.resume();
    const path = new URL(request.url || "/", "http://localhost").pathname;
    if (path === "/api/v1/usage") {
      if (request.headers.authorization !== "Bearer rotated-access") {
        response.writeHead(401);
        response.end();
        return;
      }
      response.end(
        JSON.stringify({ code: 0, data: { items: [{ user_id: 7, request_id: "sub2-fixture" }], total: 1 } }),
      );
      return;
    }
    if (path === "/api/v1/auth/refresh") {
      refreshes++;
      response.end(
        JSON.stringify({
          code: 0,
          data: {
            access_token: "rotated-access",
            refresh_token: "rotated-refresh",
            token_type: "Bearer",
            expires_in: 3600,
          },
        }),
      );
      return;
    }
    if (path === "/api/v1/auth/me") {
      response.end(JSON.stringify({ code: 0, data: { id: 7 } }));
      return;
    }
    if (path === "/api/status") {
      response.writeHead(failing ? 503 : 200);
      response.end(JSON.stringify({ success: true, data: { quota_per_unit: 500000 } }));
      return;
    }
    if (path === "/api/log/self/export") {
      response.end(JSON.stringify(record) + "\n" + JSON.stringify({ success: true, data: { count: 1 } }) + "\n");
      return;
    }
    if (path === "/api/log/self") {
      response.end(JSON.stringify({ success: true, data: { items: [record], total: 1 } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "application/json", "X-Oneapi-Request-Id": upstreamID });
    response.end(JSON.stringify(responseBody));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const base = "http://127.0.0.1:" + (upstream.address() as { port: number }).port;
  let sourceID = "";
  let modelID = "";
  let credentialCreated = false;
  let headers: Record<string, string> = {};
  try {
    await loginAdmin(page);
    headers = { Authorization: "Bearer " + (await sessionBearer(page)) };
    const credential = await page.request.post(GATEWAY + "/credentials", {
      headers,
      data: {
        credential_name: supplier,
        credential_values: { api_base: base + "/v1", api_key: "fixture", custom_llm_provider: "anthropic" },
      },
    });
    expect(credential.status(), await credential.text()).toBe(200);
    credentialCreated = true;
    const deployment = await page.request.post(GATEWAY + "/model/new", {
      headers,
      data: {
        model_name: model,
        litellm_params: {
          model: "fixture",
          litellm_credential_name: supplier,
          custom_llm_provider: "anthropic",
          input_cost_per_token: 0.000001,
          output_cost_per_token: 0.000002,
        },
        model_info: { transport: "bypass_anthropic_messages", pricing_source: "manual", endpoint_types: ["messages"] },
      },
    });
    expect(deployment.status(), await deployment.text()).toBe(200);
    modelID = (await deployment.json()).model_info.id;
    const inference = await page.request.post(GATEWAY + "/v1/messages", {
      headers,
      data: { model, max_tokens: 2, messages: [{ role: "user", content: "Verify queued supplier reconciliation." }] },
    });
    expect(inference.status(), await inference.text()).toBe(200);
    await expect
      .poll(async () =>
        (
          await page.request.get(GATEWAY + "/spend/logs/ui/" + inference.headers()["x-litellm-call-id"], { headers })
        ).status(),
      )
      .toBe(200);
    await stableGoto(page, "/reconciliation");
    await page.getByRole("button", { name: "新增数据源", exact: true }).click();
    await page.getByLabel("名称", { exact: true }).fill("Queue " + suffix);
    await page.getByLabel("账单后台地址", { exact: true }).fill(base);
    await page.getByLabel("上游账号标识", { exact: true }).fill("7");
    await page.getByLabel("上游 Key 标识（逗号分隔）", { exact: true }).fill("3");
    await page.getByLabel("账期时区", { exact: true }).fill("UTC");
    await page.getByLabel(/账单访问凭据/).fill("fixture-pat");
    await page.getByRole("checkbox", { name: supplier, exact: true }).check();
    const saved = page.waitForResponse(
      (res) => res.url().endsWith("/reconciliation/sources") && res.request().method() === "POST",
    );
    await page.getByRole("button", { name: "保存数据源", exact: true }).click();
    sourceID = (await (await saved).json()).id;
    await page.getByLabel("开始日期", { exact: true }).fill(day);
    await page.getByLabel("结束日期", { exact: true }).fill(day);
    const enabled = page.getByRole("checkbox", { name: "启用每日采集", exact: true });
    await expect(enabled).not.toBeChecked();
    await enabled.check();
    await page.getByRole("button", { name: "保存采集计划", exact: true }).click();
    await expect(page.getByText("采集计划已保存。", { exact: true })).toBeVisible();
    await enabled.uncheck();
    await page.getByRole("button", { name: "保存采集计划", exact: true }).click();
    const queued = page.waitForResponse(
      (res) => res.url().endsWith(`/sources/${sourceID}/jobs`) && res.request().method() === "POST",
    );
    await page.getByRole("button", { name: "同步并核对", exact: true }).click();
    const accepted = await queued;
    expect(accepted.status()).toBe(202);
    const jobID = (await accepted.json()).id;
    await expect(page.getByText("供应商记录 1 条，已关联 1 条。", { exact: true })).toBeVisible();
    const job = await (await page.request.get(GATEWAY + "/reconciliation/jobs/" + jobID, { headers })).json();
    expect(job.state).toBe("succeeded");
    expect(job.lease_token).toBeUndefined();
    const run = await (await page.request.get(GATEWAY + "/reconciliation/runs/" + job.run_id, { headers })).json();
    expect(run.collection_complete).toBe(true);
    expect(run.findings[0].supplier_amount).toBe("0.000014");
    await page.reload();
    await page.getByLabel("数据源", { exact: true }).selectOption(sourceID);
    await expect(page.getByText("供应商记录 1 条，已关联 1 条。", { exact: true })).toBeVisible();
    failing = true;
    await page.getByRole("button", { name: "同步并核对", exact: true }).click();
    await expect(page.getByText(/等待重试 · 已尝试 1 次/)).toBeVisible();
    await page.getByRole("button", { name: "English", exact: true }).click();
    await expect(page.getByText(/Waiting to retry · 1 attempts/)).toBeVisible();
    await page.getByRole("button", { name: "Cancel job", exact: true }).click();
    await expect(page.getByText(/Canceled · 1 attempts/)).toBeVisible();
    expect(
      (await (await page.request.get(GATEWAY + `/reconciliation/sources/${sourceID}/schedule`, { headers })).json())
        .enabled,
    ).toBe(false);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await page.getByLabel("Billing platform", { exact: true }).selectOption("sub2api");
    await page.getByLabel(/^Billing credential/).fill("expired-access");
    await page.getByLabel(/^Refresh token/).fill("fixture-refresh");
    await page.getByRole("button", { name: "Save source", exact: true }).click();
    await expect(page.getByText("A refresh token is configured and stored encrypted.", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Verify connection", exact: true }).click();
    await expect(page.getByText("Connection verified with 1 sample records.", { exact: true })).toBeVisible();
    expect(refreshes).toBe(1);
    await page.getByRole("button", { name: "Verify connection", exact: true }).click();
    await expect(page.getByText("Connection verified with 1 sample records.", { exact: true })).toBeVisible();
    expect(refreshes).toBe(1);
    const publicSources = await page.request.get(GATEWAY + "/reconciliation/sources", { headers });
    expect(await publicSources.text()).not.toContain("fixture-refresh");
    expect(await publicSources.text()).not.toContain("rotated-access");
  } finally {
    if (sourceID)
      expect((await page.request.delete(GATEWAY + "/reconciliation/sources/" + sourceID, { headers })).status()).toBe(
        200,
      );
    if (modelID)
      expect((await page.request.post(GATEWAY + "/model/delete", { headers, data: { id: modelID } })).status()).toBe(
        200,
      );
    if (credentialCreated)
      expect(
        (await page.request.delete(GATEWAY + "/credentials/" + encodeURIComponent(supplier), { headers })).status(),
      ).toBe(200);
    upstream.closeAllConnections();
    await new Promise<void>((resolve, reject) => upstream.close((error) => (error ? reject(error) : resolve())));
  }
});
