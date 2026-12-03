import { openHistory } from "../../reconciliation-source";
import { expect, test } from "@playwright/test";
import { once } from "node:events";
import { createServer } from "node:http";
import { GATEWAY, loginAdmin, sessionBearer, stableGoto } from "../../helpers";

/** 验证51个真实持久批次的浏览器翻页、双语按钮、来源隔离和原始详情完整。
 * 首批次关联一次真实 Messages 推理，随后通过正式导入API创建空历史窗口；finally 删除资源，schema清理全部批次。 */
test("reconciliation history pages preserve full evidence and supplier scope", async ({ page }) => {
  test.setTimeout(120_000);
  const suffix = String(Date.now());
  const supplier = "page-supplier-" + suffix;
  const model = "page-model-" + suffix;
  const upstreamID = "page-upstream-" + suffix;
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const upstream = createServer((request, response) => {
    request.resume();
    response.setHeader("Content-Type", "application/json");
    response.setHeader("X-Oneapi-Request-Id", upstreamID);
    response.end(
      JSON.stringify({
        id: "msg_page",
        type: "message",
        role: "assistant",
        model: "fixture",
        stop_reason: "end_turn",
        content: [{ type: "text", text: "Hello." }],
        usage: { input_tokens: 10, output_tokens: 2 },
      }),
    );
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  const base = "http://127.0.0.1:" + (upstream.address() as { port: number }).port;
  let headers: Record<string, string> = {};
  let deployment = "";
  const sourceIDs: string[] = [];
  try {
    await loginAdmin(page);
    headers = { Authorization: "Bearer " + (await sessionBearer(page)) };
    for (const credential of [supplier, supplier + "-other"])
      expect(
        (
          await page.request.post(GATEWAY + "/credentials", {
            headers,
            data: {
              credential_name: credential,
              credential_values: { api_key: "fixture", api_base: base },
              credential_info: { custom_llm_provider: "anthropic" },
            },
          })
        ).status(),
      ).toBe(200);
    const added = await page.request.post(GATEWAY + "/model/new", {
      headers,
      data: {
        model_name: model,
        litellm_params: {
          model: "fixture",
          api_base: base,
          custom_llm_provider: "anthropic",
          litellm_credential_name: supplier,
          input_cost_per_token: 0.000001,
          output_cost_per_token: 0.000002,
        },
        model_info: { transport: "bypass_anthropic_messages", endpoint_types: ["messages"], pricing_source: "manual" },
      },
    });
    expect(added.status(), await added.text()).toBe(200);
    deployment = (await added.json()).model_info.id;
    const call = await page.request.post(GATEWAY + "/v1/messages", {
      headers,
      data: { model, max_tokens: 2, messages: [{ role: "user", content: "Verify paginated billing history." }] },
    });
    expect(call.status(), await call.text()).toBe(200);
    await expect
      .poll(async () =>
        (
          await page.request.get(GATEWAY + "/spend/logs/ui/" + call.headers()["x-litellm-call-id"], { headers })
        ).status(),
      )
      .toBe(200);
    for (const account of ["7", "8"]) {
      const saved = await page.request.post(GATEWAY + "/reconciliation/sources", {
        headers,
        data: {
          name: "Page " + account + " " + suffix,
          platform: "newapi",
          account_id: account,
          supplier_ids: [account === "7" ? supplier : supplier + "-other"],
          timezone: "UTC",
        },
      });
      expect(saved.status(), await saved.text()).toBe(200);
      sourceIDs.push((await saved.json()).id);
    }
    const oldest = await page.request.post(GATEWAY + "/reconciliation/sources/" + sourceIDs[0] + "/runs", {
      headers,
      data: {
        from: day,
        to: day,
        quota_per_unit: "500000",
        records: [
          {
            request_id: upstreamID,
            user_id: 7,
            type: 2,
            created_at: Math.floor(now.getTime() / 1000),
            model_name: "fixture",
            quota: 7,
          },
        ],
      },
    });
    expect(oldest.status()).toBe(200);
    const full = await oldest.json();
    expect(full.matched_count).toBe(1);
    for (let i = 1; i <= 50; i++) {
      const date = new Date(now.getTime() - i * 86400000).toISOString().slice(0, 10);
      expect(
        (
          await page.request.post(GATEWAY + "/reconciliation/sources/" + sourceIDs[0] + "/runs", {
            headers,
            data: { from: date, to: date, quota_per_unit: "500000", records: [] },
          })
        ).status(),
      ).toBe(200);
    }
    const first = await (
      await page.request.get(GATEWAY + "/reconciliation/runs?source_id=" + sourceIDs[0], { headers })
    ).json();
    expect(first.data).toHaveLength(50);
    expect(first.next_cursor).toBeTruthy();
    expect(first.data.every((row: { findings?: unknown }) => row.findings === undefined)).toBe(true);
    expect(first.data.some((row: { id: string }) => row.id === full.id)).toBe(false);
    await stableGoto(page, "/reconciliation");
    await page.getByLabel("数据源", { exact: true }).selectOption(sourceIDs[0]);
    await openHistory(page, "zh-CN", undefined, false);
    await expect(page.getByRole("button", { name: "加载更多批次", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "English", exact: true }).click();
    await openHistory(page, "en", undefined, false);
    await page.getByRole("button", { name: "Load more runs", exact: true }).click();
    const history = page.getByRole("region", { name: "Reconciliation runs", exact: true });
    await expect(history.getByRole("option")).toHaveCount(51);
    await history.getByRole("combobox").selectOption(full.id);
    await page.getByRole("button", { name: "View selected snapshot", exact: true }).click();
    await page.getByRole("button", { name: "Clear filters", exact: true }).click();
    await expect(page.getByText(upstreamID, { exact: true }).first()).toBeVisible();
    const detail = await (await page.request.get(GATEWAY + "/reconciliation/runs/" + full.id, { headers })).json();
    expect(detail.findings).toEqual(full.findings);
    await page.getByLabel("Source", { exact: true }).selectOption(sourceIDs[1]);
    await openHistory(page, "en", undefined, false);
    await expect(
      page.getByText("No runs for this source yet.", { exact: true }).filter({ visible: true }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Load more runs", exact: true })).toHaveCount(0);
  } finally {
    for (const id of sourceIDs)
      expect((await page.request.delete(GATEWAY + "/reconciliation/sources/" + id, { headers })).status()).toBe(200);
    if (deployment)
      expect((await page.request.post(GATEWAY + "/model/delete", { headers, data: { id: deployment } })).status()).toBe(
        200,
      );
    if (Object.keys(headers).length)
      for (const credential of [supplier, supplier + "-other"])
        expect((await page.request.delete(GATEWAY + "/credentials/" + credential, { headers })).status()).toBe(200);
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
